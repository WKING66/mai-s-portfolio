"""读取现有检索空间和已应用文档，不触发嵌入或改变线上配置。"""

from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, Self

from app.contracts.wire import WireModel
from app.knowledge.client import KnowledgeClient, SourceVersion
from app.knowledge.rag import authorized_versions
from app.knowledge.store import KnowledgeStore
from app.provider.embedding import EmbeddingSpace, InvalidEmbedding
from app.provider.model_routing import Candidate, ModelRouting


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


@dataclass(frozen=True, slots=True)
class KnowledgeOverviewReader:
    """按现有 RAG 选择规则读取有效空间，并复核该空间的当前文档版本。"""

    store: KnowledgeStore
    routing: ModelRouting
    candidates: Callable[[], Awaitable[list[Candidate]]]
    rag_client: KnowledgeClient | None

    async def read(self) -> SpaceOverview:
        """返回向量水位快照与授权计数，存储或授权服务异常向上抛出。"""
        pointer, indexed = await self.store.indexed_snapshot()
        stored = Counter(key for key, _ in {(key, version.source_id) for key, version in indexed})
        result = SpaceOverview(
            rag_enabled=self.rag_client is not None, status="DISABLED",
            stored_spaces=[StoredSpace(fingerprint=key.hex(), documents=count)
                           for key, count in sorted(stored.items())],
        )
        if pointer.space is not None:
            result.active_space = SpaceConfiguration.from_space(pointer.space)
        candidates = await self.candidates()
        if not candidates:
            if self.rag_client is not None:
                result.status = "NO_CONFIGURATION"
            return result

        try:
            configured = (
                self.routing.embedding_space(candidates[0], pointer.preprocess_version)
                if pointer.preprocess_version is not None else self.routing.embedding_space(candidates[0])
            )
        except InvalidEmbedding:
            configured = None
        if configured is not None:
            result.configured_space = SpaceConfiguration.from_space(configured)
        if self.rag_client is None:
            return result
        try:
            options = (
                self.routing.embedding_options(candidates, pointer.preprocess_version)
                if pointer.preprocess_version is not None else self.routing.embedding_options(candidates)
            )
        except InvalidEmbedding:
            result.status = "INVALID_CONFIGURATION"
            return result
        if not options:
            result.status = "MODEL_UNAVAILABLE"
            return result
        active = next((space for _, space in options if space.space_key == pointer.space_key), None)
        if configured is None:
            result.status = "INVALID_CONFIGURATION"
        elif pointer.space_key is not None and configured.space_key != pointer.space_key:
            result.status = "CONFIGURATION_CHANGED"
        elif not pointer.has_documents:
            result.status = "EMPTY"
        else:
            result.status = "AVAILABLE"
        if active is not None:
            result.active_space = SpaceConfiguration.from_space(active)
            versions: list[SourceVersion] = [version for key, version in indexed if key == active.space_key]
            if versions:
                authorized = await authorized_versions(self.rag_client, versions)
                result.retrievable_documents = len({source_id for _, source_id, _ in authorized})
        return result
