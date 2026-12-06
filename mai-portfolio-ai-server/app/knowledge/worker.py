"""轮询 Java 知识任务，在租约内同步本地向量并报告结果。"""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from itertools import batched
from typing import Literal
from uuid import uuid4

import httpx
from pgvector import Vector
from pydantic import ValidationError

from app.contracts.wire import ExecutionRejected
from app.knowledge.client import Claim, KnowledgeClient
from app.knowledge.projection import (
    Chunk,
    ContentHashCollision,
    KnowledgeValidationError,
    projection_chunks,
    projection_hash,
)
from app.knowledge.store import KnowledgeStore, PreparedChunk, StaleSequenceError
from app.provider.embedding import EmbeddingSpace, InvalidEmbedding
from app.provider.model_routing import Candidate, ModelRouting

logger = logging.getLogger(__name__)
CLAIM_BACKOFF_LIMIT = 30.0
RENEW_INTERVAL = 40.0
RENEW_RETRY_INTERVAL = 5.0
RENEW_SAFETY_MARGIN = 15.0
# DashScope text-embedding-v4 的 OpenAI 兼容接口每批最多接收 10 条文本。
BATCH_SIZE = 10
YIELD_INTERVAL = 0.25


class LeaseLost(Exception):
    """Java 已拒绝当前租约，工作器必须停止写入或回执。"""


class LeaseRenewFailed(Exception):
    """续租被拒绝，或剩余租期已不足以安全重试。"""


class KnowledgeWorker:
    """编排知识任务、续租和回执，在聊天负载较高时让出嵌入资源。"""

    def __init__(
        self, client: KnowledgeClient, store: KnowledgeStore, routing: ModelRouting,
        candidates: Callable[[], Awaitable[list[Candidate]]],
        active_chats: Callable[[], int], *, threshold: int, poll_seconds: float,
    ) -> None:
        """配置单个工作器的依赖与轮询策略。

        candidates 异步给出当前模型候选，active_chats 返回活跃聊天数。
        threshold 为让出资源的活跃数阈值，poll_seconds 为默认轮询间隔秒数。
        """
        self.client = client
        self.store = store
        self.routing = routing
        self.candidates = candidates
        self.active_chats = active_chats
        self.threshold = threshold
        self.poll_seconds = poll_seconds
        self.worker_id = f"ai-{uuid4().hex}"

    async def run(self) -> None:
        """持续领取并处理单条任务，空轮询时参考 Java 返回的下次到期时间。

        Java 拒绝服务令牌时停止轮询，其他轮询异常等待后重试。任务取消向调用方传播。
        """
        while True:
            delay = self.poll_seconds
            try:
                batch = await self.client.claim(self.worker_id)
                if batch.claims:
                    await self.handle(batch.claims[0])
                    continue
                if batch.next_due_at is not None:
                    remaining = (batch.next_due_at - datetime.now(UTC)).total_seconds()
                    if remaining > 0:
                        # 新任务可能更早入队，限制等待时长，同时兼容较长的配置间隔。
                        delay = min(remaining, max(self.poll_seconds, CLAIM_BACKOFF_LIMIT))
            except httpx.HTTPStatusError as error:
                status = error.response.status_code
                if status in (401, 403):
                    logger.error("knowledge_sync_auth_failed status=%s", status)
                    return
                logger.warning("knowledge_sync_poll_failed status=%s", status)
            except Exception as error:  # noqa: BLE001 - 单次轮询异常可重试
                logger.warning("knowledge_sync_poll_failed type=%s", type(error).__name__)
            await asyncio.sleep(delay)

    async def handle(self, claim: Claim) -> None:
        """处理一条已领取的租约，完成本地入库后回执，返回 None。

        租约丢失或序号过期时直接放弃，其他处理异常按类别上报。
        回执的非 409 异常和任务取消向上抛出。
        """
        try:
            # 1. 构建与续租并行，等待聊天资源或调用向量服务期间也需维持租约。
            build = asyncio.create_task(self.apply(claim))
            heartbeat = asyncio.create_task(self.renew(claim))
            try:
                done, _ = await asyncio.wait((build, heartbeat), return_when=asyncio.FIRST_COMPLETED)
                # 两个任务同时结束时先处理续租结果，避免用已失效的租约回执。
                if heartbeat in done:
                    heartbeat.result()
                count = build.result()
            finally:
                for task in (build, heartbeat):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(build, heartbeat, return_exceptions=True)
        except LeaseLost:
            logger.warning("knowledge_sync_lease_lost queue_id=%s", claim.queue_id)
            return
        except StaleSequenceError:
            logger.warning(
                "knowledge_sync_stale_sequence queue_id=%s change_seq=%s",
                claim.queue_id, claim.change_seq,
            )
            return
        except Exception as error:  # noqa: BLE001 - 以固定枚举上报任务失败
            if isinstance(error, (KnowledgeValidationError, InvalidEmbedding, UnicodeError)):
                kind = 3
            elif isinstance(error, LeaseRenewFailed):
                kind = 4
            elif isinstance(error, ExecutionRejected):
                kind = 2
            else:
                kind = 1
            logger.warning(
                "knowledge_sync_failed queue_id=%s error_kind=%s type=%s",
                claim.queue_id, kind, type(error).__name__,
            )
            await self._report(claim, "fail", errorKind=kind, permanent=kind == 3)
            return
        # 2. 本地事务结束后向 Java 回执。回执失败时，重领任务可复用已提交版本。
        if await self._report(claim, "complete", chunkCount=count) and claim.action == 1:
            await self.store.release(claim)

    async def _report(
        self, claim: Claim, operation: Literal["complete", "fail"], **fields: int | bool,
    ) -> bool:
        """只有 Java 返回有效业务回执才确认任务，租约过期时返回 False。"""
        try:
            await self.client.update(claim, operation, **fields)
        except httpx.HTTPStatusError as error:
            if error.response.status_code == 409:
                logger.warning(
                    "knowledge_sync_lease_lost queue_id=%s operation=%s",
                    claim.queue_id, operation,
                )
                return False
            raise
        return True

    async def renew(self, claim: Claim) -> None:
        """用原租约令牌维持心跳，并以 Java 返回的截止时间安排重试。

        正常运行直至被取消。Java 返回 409 时抛出 LeaseLost，拒绝续租或触及安全窗口时
        抛出 LeaseRenewFailed，调用方据此终止同一租约的构建。
        """
        lease_until = claim.lease_until
        delay = RENEW_INTERVAL
        while True:
            await asyncio.sleep(delay)
            if (lease_until - datetime.now(UTC)).total_seconds() <= RENEW_SAFETY_MARGIN:
                raise LeaseRenewFailed
            try:
                lease_until = await self.client.renew(claim)
            except httpx.HTTPStatusError as error:
                status = error.response.status_code
                if status == 409:
                    raise LeaseLost from None
                if status != 429 and status < 500:
                    raise LeaseRenewFailed from None
                delay = self._next_renew_retry(lease_until)
                logger.warning("knowledge_sync_renew_retry queue_id=%s status=%s", claim.queue_id, status)
            except (httpx.HTTPError, TimeoutError, ValidationError) as error:
                # 传输或响应校验故障可短暂重试，重试仍以最近一次确认的租期为限。
                delay = self._next_renew_retry(lease_until)
                logger.warning(
                    "knowledge_sync_renew_retry queue_id=%s type=%s",
                    claim.queue_id, type(error).__name__,
                )
            else:
                delay = RENEW_INTERVAL

    @staticmethod
    def _next_renew_retry(lease_until: datetime) -> float:
        retry_delay = min(RENEW_RETRY_INTERVAL, RENEW_INTERVAL)
        remaining = (lease_until - datetime.now(UTC)).total_seconds()
        if remaining - retry_delay <= RENEW_SAFETY_MARGIN:
            raise LeaseRenewFailed
        return retry_delay

    async def yield_to_chat(self) -> None:
        """在活跃聊天数达到阈值时等待，降到阈值以下后返回 None。

        计数读取错误和任务取消向上抛出。
        """
        while self.active_chats() >= self.threshold:
            await asyncio.sleep(YIELD_INTERVAL)

    async def apply(self, claim: Claim) -> int:
        """应用已领取的同步动作，返回当前任务写入或已提交的切块数。

        BUILD 须有可验证的投影及可用向量空间，已提交的同序号任务可直接复用。
        投影、向量、路由、数据库或序号错误交由 handle 分类处理。
        """
        # 1. 停用动作可直接入库。BUILD 先校验投影摘要并按切块正文去重。
        if claim.action != 1:
            return await self.store.apply(claim)
        projection = claim.projection
        if projection is None or projection_hash(projection) != claim.projection_hash:
            raise KnowledgeValidationError("Knowledge projection hash mismatch.")
        chunks = projection_chunks(claim.source_id, projection)
        unique: dict[bytes, Chunk] = {}
        for chunk in chunks:
            previous = unique.setdefault(chunk.content_hash, chunk)
            if previous.text.encode("utf-8") != chunk.text.encode("utf-8"):
                raise ContentHashCollision("Knowledge content hash collision.")

        # 2. 先核对已经提交的版本，避免回执重试因路由变化或向量服务不可用而失败。
        committed = await self.store.committed_count(claim, chunks)
        if committed is not None:
            return committed

        # 3. 每个候选独立构建整篇文档的向量，服务拒绝时丢弃该空间的部分结果。
        await self.yield_to_chat()
        options = self.routing.embedding_options(await self.candidates())
        last_error = ExecutionRejected(503, "EMBEDDING_UNAVAILABLE", "Embedding is unavailable.")
        for candidate, space in options:
            try:
                vectors = await self._embed_chunks(claim, unique, candidate, space)
            except ExecutionRejected as error:
                last_error = error
                continue
            # 4. 恢复原始切块顺序后原子提交，同一正文在不同位置可共用向量。
            await self.yield_to_chat()
            return await self.store.apply(
                claim, space, [PreparedChunk(chunk, vectors[chunk.content_hash]) for chunk in chunks],
            )
        raise last_error

    async def _embed_chunks(
        self, claim: Claim, unique: dict[bytes, Chunk], candidate: Candidate, space: EmbeddingSpace,
    ) -> dict[bytes, Vector]:
        """在指定候选的向量空间内逐批复用已有向量并补齐缺失项。"""
        vectors: dict[bytes, Vector] = {}
        for hashes in batched(unique, BATCH_SIZE):
            await self.yield_to_chat()
            batch = {digest: unique[digest] for digest in hashes}
            vectors.update(await self.store.reusable(claim, space, batch))
            missing = [digest for digest in hashes if digest not in vectors]
            if missing:
                results = await self.routing.embed_batch([candidate], [unique[key].text for key in missing])
                for digest, result in zip(missing, results, strict=True):
                    if result.space != space:
                        raise InvalidEmbedding("Embedding space changed during knowledge build.")
                    vectors[digest] = result.vector
        return vectors
