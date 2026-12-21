"""读取现有检索空间和已应用文档，不触发嵌入或改变线上配置。"""

from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, Self

from app.contracts.wire import WireModel
from app.gateway.public import Candidate
from app.knowledge.client import KnowledgeClient, SourceVersion
from app.knowledge.rag import authorized_versions
from app.knowledge.store import KnowledgeStore, SpacePointer
from app.provider.embedding import (
    STRUCTURED_PREPROCESS_VERSION,
    EmbeddingSpace,
    InvalidEmbedding,
)
from app.provider.model_routing import ModelRouting


class SpaceConfiguration(WireModel):
    fingerprint: str
    model_id: int
    model_revision: int
    model_key: str
    dimensions: int
    preprocess_version: str

    @classmethod
    def from_space(cls, space: EmbeddingSpace) -> Self:
        return cls(
            fingerprint=space.space_key.hex(), model_id=space.model_id,
            model_revision=space.model_revision, model_key=space.model_key,
            dimensions=space.dimensions, preprocess_version=space.preprocess_version,
        )


class StoredSpace(WireModel):
    fingerprint: str
    documents: int


class SpaceOverview(WireModel):
    rag_enabled: bool
    status: Literal[
        "DISABLED", "NO_CONFIGURATION", "INVALID_CONFIGURATION", "MODEL_UNAVAILABLE",
        "EMPTY", "AVAILABLE", "CONFIGURATION_CHANGED",
    ]
    configured_space: SpaceConfiguration | None = None
    active_space: SpaceConfiguration | None = None
    stored_spaces: list[StoredSpace]
    retrievable_documents: int = 0


def _set_space_status(
    result: SpaceOverview, pointer: SpacePointer, configured: EmbeddingSpace | None,
) -> None:
    if configured is None:
        result.status = "INVALID_CONFIGURATION"
    elif pointer.space_key is not None and configured.space_key != pointer.space_key:
        result.status = "CONFIGURATION_CHANGED"
    elif not pointer.has_documents:
        result.status = "EMPTY"
    else:
        result.status = "AVAILABLE"


async def _count_retrievable(client: KnowledgeClient, versions: list[SourceVersion]) -> int:
    if not versions:
        return 0
    authorized = await authorized_versions(client, versions)
    return len({source_id for _, source_id, _ in authorized})


@dataclass(frozen=True, slots=True)
class KnowledgeOverviewReader:
    """按现有 RAG 选择规则读取有效空间，并复核该空间的当前文档版本。"""

    store: KnowledgeStore
    routing: ModelRouting
    candidates: Callable[[], Awaitable[list[Candidate]]]
    rag_client: KnowledgeClient | None

    def _configure_overview(
        self, result: SpaceOverview, candidate: Candidate, version: str,
    ) -> EmbeddingSpace | None:
        try:
            configured = self.routing.embedding_space(candidate, version)
        except InvalidEmbedding:
            return None
        if configured is not None:
            result.configured_space = SpaceConfiguration.from_space(configured)
        return configured

    async def read(self) -> SpaceOverview:
        """返回向量水位快照与授权计数，存储或授权服务异常向上抛出。"""
        # 1. 在同一只读快照中读取空间指针与已入库文档，按空间指纹汇总文档计数。
        pointer, indexed = await self.store.indexed_snapshot()
        stored = Counter(key for key, _ in {(key, version.source_id) for key, version in indexed})
        result = SpaceOverview(
            rag_enabled=self.rag_client is not None, status="DISABLED",
            stored_spaces=[StoredSpace(fingerprint=key.hex(), documents=count)
                           for key, count in sorted(stored.items())],
        )
        if pointer.space is not None:
            result.active_space = SpaceConfiguration.from_space(pointer.space)
        # 2. 检查嵌入模型候选配置；未配置候选时在启用 RAG 场景下标为 NO_CONFIGURATION。
        candidates = await self.candidates()
        if not candidates:
            if self.rag_client is not None:
                result.status = "NO_CONFIGURATION"
            return result

        # 3. 校验首选嵌入空间与全部可用路由选项，区分参数配置非法与模型全冷却不可用。
        version = pointer.preprocess_version or STRUCTURED_PREPROCESS_VERSION
        configured = self._configure_overview(result, candidates[0], version)
        if self.rag_client is None:
            return result
        try:
            options = self.routing.embedding_options(candidates, version)
        except InvalidEmbedding:
            result.status = "INVALID_CONFIGURATION"
            return result
        if not options:
            result.status = "MODEL_UNAVAILABLE"
            return result
        # 4. 对比活跃指针与首选配置决定总状态；若当前活跃空间仍有可用模型，则回查 Java 统计可检索文档数。
        active = next((space for _, space in options if space.space_key == pointer.space_key), None)
        _set_space_status(result, pointer, configured)
        if active is not None:
            result.active_space = SpaceConfiguration.from_space(active)
            versions: list[SourceVersion] = [version for key, version in indexed if key == active.space_key]
            result.retrievable_documents = await _count_retrievable(self.rag_client, versions)
        return result
