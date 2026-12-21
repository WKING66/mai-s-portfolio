"""为聊天选择知识检索路径，返回经 Java 复核授权的来源切块。"""

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from time import monotonic
from typing import Literal
from uuid import UUID

from app.gateway.public import Candidate
from app.knowledge.client import Authorization, KnowledgeClient, SourceVersion
from app.knowledge.store import Evidence, KnowledgeStore
from app.provider.model_routing import ModelRouting

logger = logging.getLogger(__name__)
RetrievalStatus = Literal["found", "empty", "unavailable"]
EVIDENCE_LIMIT = 6
EVIDENCE_BUDGET = 5500
COMPETING_SOURCE_LIMIT = 3


async def retrieve_knowledge(
    store: KnowledgeStore, routing: ModelRouting, candidates: list[Candidate],
    question: str, *, before_dispatch: Callable[[], Awaitable[None]] | None = None,
) -> list[Evidence] | None:
    """用 question 获取本地候选，当前空间缺少可用的嵌入路由时返回 None。

    语义检索需要与活动文档兼容的向量空间，沿用存储层的距离阈值，无匹配时返回空列表。
    模型或数据库异常向上抛出。返回的候选须经 Java 授权后才能使用。
    """
    # 1. 读取当前空间指针：无文档返回空列表，指针尚未指向有效向量空间时返回 None 交由上层降级。
    pointer = await store.pointer()
    if not pointer.has_documents:
        return []
    if pointer.space_key is None or pointer.preprocess_version is None:
        return None
    # 2. 只挑选与活跃空间指纹及预处理版本完全一致的嵌入候选，避免跨向量空间误检索。
    version = pointer.preprocess_version
    matched = [candidate for candidate, space in routing.embedding_options(candidates, version)
               if space.space_key == pointer.space_key]
    if not matched:
        return None
    # 3. 生成查询向量并在存储层执行向量+词法混合检索（结果尚未经 Java 授权复核）。
    query = await routing.embed(matched, question, before_dispatch=before_dispatch, preprocess_version=version)
    return await store.retrieve(query=query, question=question)


@dataclass(frozen=True, slots=True)
class VerifiedEvidence:
    """通过 Java 版本及授权复核的切块，附标题及允许公开链接时的 slug。"""

    evidence: Evidence
    title: str
    slug: str | None


@dataclass(frozen=True, slots=True)
class RetrievalResult:
    status: RetrievalStatus
    evidence: tuple[VerifiedEvidence, ...] = ()


async def validate_knowledge(
    client: KnowledgeClient, candidates: list[Evidence],
) -> list[VerifiedEvidence]:
    """按来源保留最高授权代，再根据覆盖面与字符预算组装证据。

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
    return assemble_evidence(verified)


def _continued_text(previous: str, current: str) -> str:
    """去掉连续切块中重复的章节标题与精确相同的正文重叠。"""
    last_prefix, _, last_body = previous.partition("\n\n")
    prefix, _, body = current.partition("\n\n")
    if prefix == last_prefix and prefix.startswith("#") and body and last_body:
        previous, current = last_body, body
    for length in range(min(100, len(previous), len(current)), 11, -1):
        if previous.endswith(current[:length]):
            return current[length:].lstrip()
    return current


def _ordered_evidence(group: list[VerifiedEvidence]) -> list[VerifiedEvidence]:
    result: list[VerifiedEvidence] = []
    previous: Evidence | None = None
    for item in sorted(group, key=lambda item: item.evidence.ordinal):
        evidence = item.evidence
        if previous is not None and previous.ordinal + 1 == evidence.ordinal:
            current = _continued_text(previous.text, evidence.text)
            if current:
                result.append(replace(item, evidence=replace(evidence, text=current)))
        else:
            result.append(item)
        previous = evidence
    return result


def _evidence_cost(group: list[VerifiedEvidence]) -> int:
    # 预留 JSON 字段与脚注；根据去重后的正文预算，超限时跳过整块。
    return sum(
        len(json.dumps(item.evidence.text, ensure_ascii=False))
        + len(json.dumps(item.title, ensure_ascii=False)) + 90
        for item in _ordered_evidence(group)
    )


def assemble_evidence(verified: list[VerifiedEvidence]) -> list[VerifiedEvidence]:
    """优先分配给不同来源；单篇占多数时用剩余预算补齐相关切块。"""
    selected: dict[tuple[int, int], list[VerifiedEvidence]] = {}
    deferred: list[VerifiedEvidence] = []
    remaining = EVIDENCE_BUDGET
    count = 0
    # 两轮贪心装箱：首轮按 COMPETING_SOURCE_LIMIT 限制单源块数以保证覆盖面，次轮用剩余名额与预算从 deferred 补齐。
    for batch, source_limit in ((verified, COMPETING_SOURCE_LIMIT), (deferred, EVIDENCE_LIMIT)):
        for item in batch:
            if count == EVIDENCE_LIMIT:
                break
            key = item.evidence.source.key[:2]
            group = selected.get(key, [])
            if len(group) >= source_limit:
                deferred.append(item)
                continue
            # 按去重合并后的真实增量成本扣减字符预算，超预算则跳过该块继续尝试更短候选。
            expanded = [*group, item]
            cost = _evidence_cost(expanded) - _evidence_cost(group)
            if cost <= remaining:
                selected[key] = expanded
                remaining -= cost
                count += 1

    # 按来源内切块顺序重组并去除相邻块重叠前缀，保持阅读连贯。
    return [item for group in selected.values() for item in _ordered_evidence(group)]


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
    """执行一次站内检索及授权复核，将检索结果显式交给聊天。"""

    store: KnowledgeStore
    client: KnowledgeClient
    candidates: Callable[[], Awaitable[list[Candidate]]]

    async def search(
        self, routing: ModelRouting, question: str, request_id: UUID | None, *,
        before_dispatch: Callable[[], Awaitable[None]] | None = None,
    ) -> RetrievalResult:
        """对 question 获取可进入模型上下文的授权证据，request_id 用于关联阶段日志。

        正常无证据返回 empty，检索或授权失败返回 unavailable，任务取消向上抛出。
        """
        # 1. 第一拍选定检索后，在两秒预算内获取本地候选。
        started = monotonic()
        try:
            async with asyncio.timeout(2):
                retrieved = await retrieve_knowledge(
                    self.store, routing, await self.candidates(), question, before_dispatch=before_dispatch,
                )
        except Exception as error:  # noqa: BLE001 - 检索故障时保留原聊天路径
            log_stage(request_id, "retrieve", started, type(error).__name__)
            return RetrievalResult("unavailable")
        if retrieved is None:
            log_stage(request_id, "retrieve", started, "unavailable")
            return RetrievalResult("unavailable")
        log_stage(request_id, "retrieve", started, "found" if retrieved else "empty")
        if not retrieved:
            return RetrievalResult("empty")
        # 2. Java 复核当前来源可见性和变更序号，通过后才将切块交给聊天侧。
        started = monotonic()
        try:
            verified = await validate_knowledge(self.client, retrieved)
        except Exception as error:  # noqa: BLE001 - 授权异常一律丢弃本轮候选
            log_stage(request_id, "validate", started, type(error).__name__)
            return RetrievalResult("unavailable")
        log_stage(request_id, "validate", started, "verified" if verified else "denied")
        return RetrievalResult("found", tuple(verified)) if verified else RetrievalResult("empty")
