import asyncio
import json

import httpx
from mcp.server.fastmcp import FastMCP
from starlette.datastructures import Headers
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from app.contracts.quote import QuoteSource
from app.workflow.portfolio_mcp import PortfolioMcp


def test_read_only_tools_use_streamable_http_and_fall_back_to_the_public_list() -> None:
    async def check() -> None:
        server = FastMCP(
            "portfolio-fixture", stateless_http=True, json_response=True,
            streamable_http_path="/internal/v1/mcp",
        )
        calls: list[str | None] = []

        @server.tool()
        def get_site_profile() -> dict[str, str]:
            return {"displayName": "公开昵称"}

        @server.tool()
        def list_public_projects(keyword: str | None = None) -> list[dict[str, str]]:
            calls.append(keyword)
            return [] if keyword else [{"slug": "project-only", "title": "公开项目"}]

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
            assert await portfolio.facts("你好", None, None) == []
            source = QuoteSource(type="project", title="未命中", slug="not-a-blog")
            project_facts = await portfolio.facts("这是什么？", "一段摘录", source)
            assert calls == ["未命中", None]
            assert [json.loads(item) for item in project_facts] == [{"slug": "project-only", "title": "公开项目"}]
            page_facts = await portfolio.facts("有哪些项目？", "了解本站", QuoteSource(type="page"))
            assert [json.loads(item) for item in page_facts] == [
                {"displayName": "公开昵称"}, {"slug": "project-only", "title": "公开项目"},
            ]
            assert [json.loads(item) for item in await portfolio.facts("站长的联系方式", None, None)] == [
                {"displayName": "公开昵称"},
            ]
            assistant = QuoteSource(type="assistant")
            follow_up = await portfolio.facts("有哪些项目？", "对话里的摘录", assistant)
            assert [json.loads(item) for item in follow_up] == [{"slug": "project-only", "title": "公开项目"}]
            follow_up = await portfolio.facts("站长的联系方式", "项目摘录", source)
            assert [json.loads(item) for item in follow_up] == [
                {"displayName": "公开昵称"}, {"slug": "project-only", "title": "公开项目"},
            ]
            http.headers.pop("authorization")
            assert await portfolio.facts("请介绍作品集", None, None) == []

    asyncio.run(check())
