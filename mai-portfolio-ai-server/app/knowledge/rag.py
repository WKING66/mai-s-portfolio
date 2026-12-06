"""为聊天选择知识检索路径，返回经 Java 复核授权的来源切块。"""

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from time import monotonic
from typing import Literal
from uuid import UUID

from app.knowledge.client import Authorization, KnowledgeClient, SourceVersion
from app.knowledge.store import Evidence, KnowledgeStore
from app.provider.model_routing import Candidate, ModelRouting

logger = logging.getLogger(__name__)
QuestionRoute = Literal["direct", "semantic"]
EVIDENCE_LIMIT = 6


def route_question(question: str) -> QuestionRoute:
    """根据问题文本选择直接回答或文档语义检索。"""
    normalized = re.sub(r"[\s?!？！。,.，]+", " ", question.casefold()).strip()
    if normalized in {
        "你好", "您好", "嗨", "谢谢", "在吗", "你是谁", "你是什么模型", "介绍一下你自己",
        "hi", "hello", "hey", "thanks", "who are you", "what model are you",
    }:
        return "direct"
    return "semantic"


async def retrieve_knowledge(
    store: KnowledgeStore, routing: ModelRouting, candidates: list[Candidate],
    route: QuestionRoute, question: str, *, before_dispatch: Callable[[], Awaitable[None]] | None = None,
) -> list[Evidence]:
    """按 route 从 store 获取本地候选，语义检索使用 question 与模型候选。

    语义检索需要与活动文档兼容的向量空间，沿用存储层的距离阈值，无匹配时返回空列表。
    模型或数据库异常向上抛出。返回的候选须经 Java 授权后才能使用。
    """
    if route == "direct" or not candidates:
        return []
    # 只调用能与当前活动切块比较距离的模型，避免跨向量空间检索。
    live = await store.live_spaces()
    matched = [
        candidate for candidate, space in routing.embedding_options(candidates) if space.space_key in live
    ] if live else []
    if not matched:
        return []
    return await store.retrieve(query=await routing.embed(matched, question.strip(), before_dispatch=before_dispatch))


@dataclass(frozen=True, slots=True)
class VerifiedEvidence:
    """通过 Java 版本及授权复核的切块，附标题及允许公开链接时的 slug。"""

    evidence: Evidence
    title: str
    slug: str | None


async def validate_knowledge(
    client: KnowledgeClient, candidates: list[Evidence],
) -> list[VerifiedEvidence]:
    """按来源保留最高授权代，再按原距离顺序取前六个切块。

    缺失、重复、拒绝、版本过期或缺标题的结果均被丢弃。
    客户端异常向上抛出，由调用方丢弃本轮所有候选。
    """
    if not candidates:
        return []
    authorized = await authorized_versions(client, [item.source for item in candidates])
    newest: dict[tuple[int, int], int] = {}
    for source_type, source_id, sequence in authorized:
        key = (source_type, source_id)
        newest[key] = max(sequence, newest.get(key, sequence))
    verified = []
    for item in candidates:
        source = item.source
        auth = authorized.get(source.key)
        if auth is not None and auth.title is not None and source.change_seq == newest[source.key[:2]]:
            # L2 文档可供回答参考，但只有 Java 确认为 L1 的文档可展示链接。
            verified.append(VerifiedEvidence(item, auth.title, auth.slug if auth.visibility_level == 1 else None))
            if len(verified) == EVIDENCE_LIMIT:
                break
    return verified


async def authorized_versions(
    client: KnowledgeClient, versions: list[SourceVersion],
) -> dict[tuple[int, int, int], Authorization]:
    """只接收本次请求的、唯一且当前仍获准进入 RAG 的文档版本。"""
    requested = {version.key for version in versions}
    authorized: dict[tuple[int, int, int], Authorization] = {}
    seen: set[tuple[int, int, int]] = set()
    for item in await client.validate(versions):
        # 同一版本的重复响应视为歧义，即使其中一条明确许可也丢弃。
        if item.key in seen:
            authorized.pop(item.key, None)
        elif (
            item.key in requested
            and item.authorized
            and item.title
            # 常规修订期间新版本尚未入库，旧生效版本仍可引用；更老的僵尸代际仍被拒绝。
            and item.change_seq in (item.current_change_seq, item.ready_change_seq)
        ):
            authorized[item.key] = item
        seen.add(item.key)
    return authorized


def log_stage(request_id: UUID | None, stage: str, started: float, outcome: str) -> None:
    """用单调时钟起点记录请求的阶段、耗时和结果分类，无返回值。"""
    logger.info(
        "knowledge_stage requestId=%s stage=%s elapsedMs=%.1f outcome=%s",
        request_id, stage, (monotonic() - started) * 1000, outcome,
    )


@dataclass(frozen=True, slots=True)
class KnowledgeRag:
    """编排聊天知识检索和授权复核，故障时让聊天继续走原回答路径。"""

    store: KnowledgeStore
    client: KnowledgeClient
    candidates: Callable[[], Awaitable[list[Candidate]]]

    async def evidence(
        self, routing: ModelRouting, question: str, request_id: UUID | None, *,
        before_dispatch: Callable[[], Awaitable[None]] | None = None,
    ) -> list[VerifiedEvidence]:
        """对 question 获取可进入模型上下文的授权证据，request_id 用于关联阶段日志。

        检索超时、检索或授权失败时返回空列表，任务取消向上抛出。
        """
        # 1. 先选路，再在两秒预算内获取本地候选。仅语义检索需要读取模型配置。
        route = route_question(question)
        started = monotonic()
        try:
            async with asyncio.timeout(2):
                candidates = await self.candidates() if route == "semantic" else []
                retrieved = await retrieve_knowledge(
                    self.store, routing, candidates, route, question, before_dispatch=before_dispatch,
                )
        except Exception as error:  # noqa: BLE001 - 检索故障时保留原聊天路径
            log_stage(request_id, "retrieve", started, type(error).__name__)
            return []
        log_stage(request_id, "retrieve", started, "found" if retrieved else "empty")
        if not retrieved:
            return []
        # 2. Java 复核当前来源可见性和变更序号，通过后才将切块交给聊天侧。
        started = monotonic()
        try:
            verified = await validate_knowledge(self.client, retrieved)
        except Exception as error:  # noqa: BLE001 - 授权异常一律丢弃本轮候选
            log_stage(request_id, "validate", started, type(error).__name__)
            return []
        log_stage(request_id, "validate", started, "verified" if verified else "denied")
        return verified
