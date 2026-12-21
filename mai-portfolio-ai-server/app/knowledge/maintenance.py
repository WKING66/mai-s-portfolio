"""串行运行内部知识空间运维请求，增量同步仍由现有工作器负责。"""

import asyncio
from collections.abc import Awaitable, Callable

from app.contracts.wire import ExecutionRejected
from app.gateway.public import Candidate
from app.knowledge.client import KnowledgeClient
from app.knowledge.projection import (
    KnowledgeValidationError,
    projection_chunks,
    projection_hash,
)
from app.knowledge.store import KnowledgeStore
from app.knowledge.worker import prepare_chunks
from app.provider.embedding import (
    LEGACY_PREPROCESS_VERSION,
    STRUCTURED_PREPROCESS_VERSION,
    EmbeddingSpace,
)
from app.provider.model_routing import ModelRouting


class KnowledgeMaintenance:
    """离线写入目标空间、验证切流条件或清理非线上切块。"""

    def __init__(
        self, store: KnowledgeStore, client: KnowledgeClient, routing: ModelRouting,
        candidates: Callable[[], Awaitable[list[Candidate]]], yield_to_chat: Callable[[], Awaitable[None]],
    ) -> None:
        self.store = store
        self.client = client
        self.routing = routing
        self.candidates = candidates
        self.yield_to_chat = yield_to_chat
        self.lock = asyncio.Lock()

    async def rebuild(self, version: str) -> tuple[EmbeddingSpace, int]:
        """用当前配置逐篇构建目标空间，成功写入的同序号文档在重跑时跳过。"""
        if self.lock.locked():
            raise ExecutionRejected(409, "KNOWLEDGE_MAINTENANCE_BUSY", "Knowledge maintenance is already running.")
        async with self.lock:
            options = self.routing.embedding_options(await self.candidates(), version)
            if not options:
                raise ExecutionRejected(503, "EMBEDDING_UNAVAILABLE", "Embedding is unavailable.")
            candidate, space = options[0]
            if (await self.store.pointer()).space_key == space.space_key:
                raise ExecutionRejected(409, "KNOWLEDGE_SPACE_ACTIVE", "Cannot rebuild the active knowledge space.")
            sources = await self.client.rebuild_sources()
            for source in sources:
                payload = await self.client.rebuild_projection(source)
                if projection_hash(payload.projection) != payload.projection_hash:
                    raise KnowledgeValidationError("Knowledge projection hash mismatch.")
                chunks = projection_chunks(source.source_id, payload.projection, space.preprocess_version)
                if await self.store.committed_count(source, space.space_key, chunks) is None:
                    prepared = await prepare_chunks(self.routing, candidate, space, chunks, self.yield_to_chat)
                    await self.store.apply(source, space, prepared, offline=True)
            return space, len(sources)

    async def cutover(self, space_key: bytes) -> EmbeddingSpace:
        """只有当前模型配置派生的空间指纹且覆盖当前来源时才能切流。"""
        if self.lock.locked():
            raise ExecutionRejected(409, "KNOWLEDGE_MAINTENANCE_BUSY", "Knowledge maintenance is already running.")
        async with self.lock:
            candidates = await self.candidates()
            for version in (STRUCTURED_PREPROCESS_VERSION, LEGACY_PREPROCESS_VERSION):
                options = self.routing.embedding_options(candidates, version)
                for _, space in options:
                    if space.space_key == space_key:
                        await self.store.cutover(space, self.client.rebuild_sources)
                        return space
            raise ExecutionRejected(409, "KNOWLEDGE_SPACE_CONFIGURATION", "Target space has no matching embedding model.")

    async def purge(self, space_key: bytes) -> int:
        """清理指定空间；空间为当前活跃空间时以 409 拒绝。"""
        if self.lock.locked():
            raise ExecutionRejected(409, "KNOWLEDGE_MAINTENANCE_BUSY", "Knowledge maintenance is already running.")
        async with self.lock:
            return await self.store.purge(space_key)
