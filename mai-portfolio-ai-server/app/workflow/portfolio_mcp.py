import asyncio
import json
import logging
from dataclasses import dataclass
from typing import Literal

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.types import TextContent

logger = logging.getLogger(__name__)
MCP_TIMEOUT = 2.0
PROMPT_BYTES = 8000
PortfolioToolStatus = Literal["found", "empty", "unavailable"]


@dataclass(frozen=True, slots=True)
class PortfolioToolResult:
    """单次站内 MCP 只读工具调用结果，已按字节预算序列化裁剪。"""

    status: PortfolioToolStatus
    records: tuple[str, ...] = ()


class PortfolioMcp:
    """在单次问答的有限预算内按需调用站内公开 MCP 只读工具。工具是否调用由模型自主决策。"""

    def __init__(self, http: httpx.AsyncClient, java_base_url: str) -> None:
        self.http = http
        self.url = java_base_url.rstrip("/") + "/internal/v1/mcp"

    async def get_site_profile(self) -> PortfolioToolResult:
        """读取站长完整公开资料与公开联系方式。"""
        return await self._call("get_site_profile")

    async def list_public_projects(self, keyword: str | None = None) -> PortfolioToolResult:
        """按可选关键词读取公开项目卡片详情，空关键词返回全部公开项目。"""
        cleaned = keyword.strip() if keyword else ""
        arguments = {"keyword": cleaned} if cleaned else None
        return await self._call("list_public_projects", arguments)

    async def _call(self, name: str, arguments: dict[str, str] | None = None) -> PortfolioToolResult:
        try:
            # 握手与工具调用共享单次 2 秒预算，超时或异常时降级返回 unavailable，不阻断正常作答。
            async with (
                asyncio.timeout(MCP_TIMEOUT),
                streamable_http_client(self.url, http_client=self.http) as (incoming, outgoing, _),
                ClientSession(incoming, outgoing) as session,
            ):
                await session.initialize()
                records = await self._read(session, name, arguments)
        except Exception as error:  # noqa: BLE001 - SDK 传输或会话也可能包装为 ExceptionGroup
            logger.info("portfolio_mcp_unavailable tool=%s type=%s", name, type(error).__name__)
            return PortfolioToolResult("unavailable")

        encoded = self._trim_records(records)
        return PortfolioToolResult("found", encoded) if encoded else PortfolioToolResult("empty")

    @staticmethod
    def _trim_records(records: list[dict[str, object]]) -> tuple[str, ...]:
        facts: list[str] = []
        remaining = PROMPT_BYTES
        for record in records:
            encoded = json.dumps(record, ensure_ascii=False)
            size = len(encoded.encode("utf-8")) + 1
            if size <= remaining:
                facts.append(encoded)
                remaining -= size
        return tuple(facts)

    @staticmethod
    async def _read(
        session: ClientSession, name: str, arguments: dict[str, str] | None = None,
    ) -> list[dict[str, object]]:
        # Spring AI 2.0.1 要求无参工具也显式接收空对象。
        result = await session.call_tool(name, arguments=arguments or {})
        if result.isError:
            raise ValueError(f"MCP tool failed: {name}")
        # Spring AI 的文本内容携带 JSON 投影。空列表与无文本内容都表示无命中。
        payloads: list[object] = [json.loads(item.text) for item in result.content if isinstance(item, TextContent)]
        return [
            record for payload in payloads for record in (payload if isinstance(payload, list) else [payload])
            if isinstance(record, dict)
        ]
