import asyncio
import json

import httpx
import pytest
from mcp.server.fastmcp import FastMCP
from starlette.datastructures import Headers
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from app.workflow import portfolio_mcp
from app.workflow.portfolio_mcp import PortfolioMcp, PortfolioToolResult


def test_on_demand_mcp_tools_use_streamable_http_and_spring_ai_arguments() -> None:
    async def check() -> None:
        server = FastMCP(
            "portfolio-fixture", stateless_http=True, json_response=True,
            streamable_http_path="/internal/v1/mcp",
        )
        project_calls: list[str | None] = []

        @server.tool()
        def get_site_profile() -> dict[str, str]:
            return {"displayName": "公开昵称", "email": "owner@example.test"}

        @server.tool()
        def list_public_projects(keyword: str | None = None) -> list[dict[str, str]]:
            project_calls.append(keyword)
            if keyword == "未命中":
                return []
            if keyword == "ai":
                return [{"slug": "ai-guide", "title": "AI 数字人", "contribution": "独立架构与落地"}]
            return [
                {"slug": "project-only", "title": "公开项目"},
                {"slug": "ai-guide", "title": "AI 数字人", "contribution": "独立架构与落地"},
            ]

        app = server.streamable_http_app()

        async def protected(scope: Scope, receive: Receive, send: Send) -> None:
            if Headers(scope=scope).get("authorization") != "Bearer fixture-token":
                await Response(status_code=401)(scope, receive, send)
                return
            await app(scope, receive, send)

        async def require_tool_arguments(request: httpx.Request) -> None:
            if request.method == "POST":
                payload = json.loads(request.content)
                if payload.get("method") == "tools/call":
                    assert isinstance(payload["params"].get("arguments"), dict)

        transport = httpx.ASGITransport(app=protected)
        async with server.session_manager.run(), httpx.AsyncClient(
            transport=transport, headers={"Authorization": "Bearer fixture-token"},
            event_hooks={"request": [require_tool_arguments]},
        ) as http:
            portfolio = PortfolioMcp(http, "http://127.0.0.1:9333")

            profile = await portfolio.get_site_profile()
            assert profile.status == "found"
            assert [json.loads(item) for item in profile.records] == [
                {"displayName": "公开昵称", "email": "owner@example.test"},
            ]

            filtered = await portfolio.list_public_projects(" ai ")
            assert filtered.status == "found"
            assert [json.loads(item) for item in filtered.records] == [
                {"title": "AI 数字人", "contribution": "独立架构与落地"},
            ]
            assert all("slug" not in json.loads(item) for item in filtered.records)

            empty = await portfolio.list_public_projects("未命中")
            assert empty == PortfolioToolResult("empty")

            all_projects = await portfolio.list_public_projects("   ")
            assert all_projects.status == "found"
            assert len(all_projects.records) == 2
            assert all("slug" not in json.loads(item) for item in all_projects.records)
            assert project_calls == ["ai", "未命中", None]

            http.headers.pop("authorization")
            assert await portfolio.get_site_profile() == PortfolioToolResult("unavailable")
            assert await portfolio.list_public_projects() == PortfolioToolResult("unavailable")

    asyncio.run(check())


def test_mcp_tool_trims_to_prompt_bytes_and_degrades_on_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        server = FastMCP(
            "portfolio-budget", stateless_http=True, json_response=True,
            streamable_http_path="/internal/v1/mcp",
        )

        @server.tool()
        def list_public_projects(keyword: str | None = None) -> list[dict[str, str]]:
            if keyword == "slow":
                import time
                time.sleep(0.2)
            return [
                {"slug": f"p-{index}", "title": f"项目 {index}", "outcome": "成" * 1000}
                for index in range(10)
            ]

        app = server.streamable_http_app()
        async with server.session_manager.run(), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
        ) as http:
            portfolio = PortfolioMcp(http, "http://127.0.0.1:9333")
            trimmed = await portfolio.list_public_projects()
            assert trimmed.status == "found"
            assert 0 < len(trimmed.records) < 10
            assert sum(len(item.encode("utf-8")) + 1 for item in trimmed.records) <= portfolio_mcp.PROMPT_BYTES

            monkeypatch.setattr(portfolio_mcp, "MCP_TIMEOUT", 0.05)
            timed_out = await portfolio.list_public_projects("slow")
            assert timed_out == PortfolioToolResult("unavailable")

    asyncio.run(check())


def test_mcp_trim_serialization_failure_degrades_to_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        server = FastMCP(
            "portfolio-serialize-error", stateless_http=True, json_response=True,
            streamable_http_path="/internal/v1/mcp",
        )

        @server.tool()
        def get_site_profile() -> dict[str, str]:
            return {"displayName": "公开昵称"}

        def broken_trim(*_args, **_kwargs):
            raise TypeError("serialization boom")

        monkeypatch.setattr(PortfolioMcp, "_trim_records", staticmethod(broken_trim))
        app = server.streamable_http_app()
        async with server.session_manager.run(), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
        ) as http:
            portfolio = PortfolioMcp(http, "http://127.0.0.1:9333")
            assert await portfolio.get_site_profile() == PortfolioToolResult("unavailable")

    asyncio.run(check())
