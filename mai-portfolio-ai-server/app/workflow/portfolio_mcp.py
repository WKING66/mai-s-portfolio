import asyncio
import json
import logging
import re

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.types import TextContent

from app.contracts.quote import QuoteSource

logger = logging.getLogger(__name__)
PROJECTS = re.compile(r"作品集|项目|\b(?:portfolio|projects?)\b", re.IGNORECASE)
PROFILE = re.compile(
    r"站长(?:是谁|是做什么|的?资料|的?简介|的?经历)|(?:介绍|了解|关于|联系)站长|个人(?:资料|简介)|技术栈|联系(?:方式|邮箱)"
    r"|\b(?:profile|tech stack|contact|about the (?:owner|author))\b", re.IGNORECASE,
)
MCP_TIMEOUT = 2.0
PROMPT_BYTES = 8000


class PortfolioMcp:
    """在单次问答的有限预算内读取站内公开事实。工具选择由应用决定。"""

    def __init__(self, http: httpx.AsyncClient, java_base_url: str) -> None:
        self.http = http
        self.url = java_base_url.rstrip("/") + "/internal/v1/mcp"

    async def facts(self, question: str, quote: str | None, source: QuoteSource | None) -> list[str]:
        project_question = PROJECTS.search(question) is not None
        profile = source.type == "page" if source else PROFILE.search(question) is not None
        projects = project_question if source is None else (
            source.type == "project" or (
                source.type == "page" and (project_question or PROJECTS.search(quote or "") is not None)
            )
        )
        if not profile and not projects:
            return []
        keyword = source.title.strip() if source and source.type == "project" and source.title else ""
        records: list[dict[str, object]] = []
        try:
            # 握手、查询和空搜索回退共享同一预算，超时后继续正常问答。
            async with (
                asyncio.timeout(MCP_TIMEOUT),
                streamable_http_client(self.url, http_client=self.http) as (incoming, outgoing, _),
                ClientSession(incoming, outgoing) as session,
            ):
                await session.initialize()
                if profile:
                    records.extend(await self._read(session, "get_site_profile"))
                if projects:
                    cards = await self._read(
                        session, "list_public_projects", {"keyword": keyword} if keyword else None,
                    )
                    if not cards and keyword:
                        cards = await self._read(session, "list_public_projects")
                    records.extend(cards)
        except Exception as error:  # noqa: BLE001 - SDK 传输或会话也可能包装为 ExceptionGroup
            logger.info("portfolio_mcp_unavailable type=%s", type(error).__name__)

        facts: list[str] = []
        remaining = PROMPT_BYTES
        for record in records:
            encoded = json.dumps(record, ensure_ascii=False)
            size = len(encoded.encode()) + 1
            if size <= remaining:
                facts.append(encoded)
                remaining -= size
        return facts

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
