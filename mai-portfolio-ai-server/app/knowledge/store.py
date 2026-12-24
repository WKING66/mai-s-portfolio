"""知识空间指针、来源水位与切块载荷的 PostgreSQL 事务边界。"""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import cast

from pgvector import Vector
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from app.contracts.wire import ExecutionRejected
from app.knowledge.client import SourceVersion
from app.knowledge.embedding import EmbeddingResult, EmbeddingSpace
from app.knowledge.projection import Chunk, KnowledgeValidationError
from app.knowledge.search import HYBRID_RETRIEVAL, lexical_terms
from app.storage.database import database_connection


class StaleSequenceError(Exception):
    """任务序号落后于空间内水位，调用方应放弃处理该租约。"""


@dataclass(frozen=True, slots=True)
class PreparedChunk:
    """待写入的有序正文及已按目标空间校验的向量。"""

    chunk: Chunk
    vector: Vector


@dataclass(frozen=True, slots=True)
class Evidence:
    """本地候选在进入聊天上下文前须经 Java 授权。"""

    source: SourceVersion
    ordinal: int
    text: str


@dataclass(frozen=True, slots=True)
class SpacePointer:
    """线上空间的指纹、切块契约与可还原的模型配置。"""

    space_key: bytes | None
    preprocess_version: str | None
    space: EmbeddingSpace | None
    has_documents: bool


_POINTER = """
    SELECT space_key, preprocess_version, model_id, model_revision,
           dimensions, deployment, model_key, normalization,
           EXISTS (SELECT 1 FROM knowledge_source_state state
                   WHERE state.space_key = knowledge_space_pointer.space_key
                     AND state.source_type = 1 AND state.is_active) AS has_documents
    FROM knowledge_space_pointer WHERE id = 1
"""
_SCOPE = "space_key = :space_key AND source_type = :source_type AND source_id = :source_id"
_CLEAR = f"""
    UPDATE knowledge_chunk SET chunk_text = NULL, embedding = NULL, cleared_at = now()
    WHERE {_SCOPE} AND cleared_at IS NULL
"""
_EMPTY_SPACE_KEY = bytes(32)
PURGE_BATCH = 500


def _source_params(source: SourceVersion, space_key: bytes) -> dict[str, int | bytes]:
    return {
        "space_key": space_key, "source_type": source.source_type,
        "source_id": source.source_id, "seq": source.change_seq,
    }


class KnowledgeStore:
    """对每个空间独立提交来源状态，指针行串行化切流和清理。"""

    def __init__(self, engine: AsyncEngine) -> None:
        self.engine = engine

    @staticmethod
    async def _pointer(connection: AsyncConnection, *, lock: bool = False) -> SpacePointer:
        row = (await connection.execute(text(_POINTER + (" FOR UPDATE" if lock else "")))).one()
        space = EmbeddingSpace(
            row.model_id, row.model_revision, row.dimensions, row.deployment, row.model_key,
            row.normalization, row.preprocess_version,
        ) if row.model_id is not None else None
        return SpacePointer(row.space_key, row.preprocess_version, space, row.has_documents)

    async def pointer(self) -> SpacePointer:
        """读取当前指针，未完成首次同步时返回无空间的指针。"""
        async with database_connection(self.engine, "knowledge_pointer") as connection:
            return await self._pointer(connection)

    @staticmethod
    async def _activate(connection: AsyncConnection, space: EmbeddingSpace) -> None:
        await connection.execute(text("""
            UPDATE knowledge_space_pointer
            SET space_key = :space_key, preprocess_version = :preprocess_version,
                model_id = :model_id, model_revision = :model_revision, model_key = :model_key,
                dimensions = :dimensions, deployment = :deployment, normalization = :normalization,
                updated_at = now()
            WHERE id = 1
        """), {
            "space_key": space.space_key, "preprocess_version": space.preprocess_version,
            "model_id": space.model_id, "model_revision": space.model_revision, "model_key": space.model_key,
            "dimensions": space.dimensions, "deployment": space.deployment, "normalization": space.normalization,
        })

    async def committed_count(
        self, source: SourceVersion, space_key: bytes, chunks: list[Chunk],
    ) -> int | None:
        """核对同空间同序号已提交正文，回执重试可跳过向量调用。"""
        async with database_connection(self.engine, "knowledge_committed_count") as connection:
            return await self._committed_count(connection, source, space_key, chunks)

    @staticmethod
    async def _committed_count(
        connection: AsyncConnection, source: SourceVersion, space_key: bytes, chunks: list[Chunk],
    ) -> int | None:
        rows = (await connection.execute(text(f"""
            SELECT state.change_seq, state.is_active, state.chunk_count, chunk.ordinal, chunk.chunk_text
            FROM (SELECT * FROM knowledge_source_state WHERE {_SCOPE}) state
            LEFT JOIN knowledge_chunk chunk USING (space_key, source_type, source_id, change_seq)
            ORDER BY chunk.ordinal
        """), _source_params(source, space_key))).all()
        if not rows or rows[0].change_seq < source.change_seq:
            return None
        if rows[0].change_seq > source.change_seq:
            raise StaleSequenceError("Stale knowledge sequence behind current state.")
        if (
            not rows[0].is_active or rows[0].chunk_count != len(chunks)
            or [(row.ordinal, row.chunk_text) for row in rows] != [(chunk.ordinal, chunk.text) for chunk in chunks]
        ):
            raise KnowledgeValidationError("Conflicting knowledge payload for the same sequence.")
        return len(chunks)

    async def apply(
        self, source: SourceVersion, space: EmbeddingSpace | None = None,
        chunks: list[PreparedChunk] | None = None, *, action: int = 1, offline: bool = False,
        expected_key: bytes | None = None,
    ) -> int:
        """原子推进空间内水位。离线构建只可写非活跃空间，增量任务须匹配读取的指针。"""
        count = self._validate_manifest(action, space, chunks)

        async with database_connection(self.engine, "knowledge_apply", write=True, seconds=8) as connection:
            # 2. 锁定全局空间指针并核对写入边界：离线构建禁止写活跃空间，增量任务须与读取时的活跃空间一致。
            pointer = await self._pointer(connection, lock=True)
            active_key = pointer.space_key
            space_key = self._write_key(space, active_key, expected_key, action, offline)

            params = _source_params(source, space_key)
            if action == 1 and active_key is None and not offline:
                await self._check_withdrawal(connection, source)

            advanced = await self._advance(connection, params, action, count)
            # 水位未推进时仅接受一致重试，冲突或过期任务不得覆盖已提交内容。
            if not advanced:
                if chunks:
                    committed = await self._committed_count(
                        connection, source, space_key, [item.chunk for item in chunks],
                    )
                    if committed is None:
                        raise KnowledgeValidationError("Missing committed knowledge state.")
                    if not offline and active_key is None and space is not None:
                        await self._activate(connection, space)
                    return committed
                await self._check_inactive(connection, params, source)
            # 5. 按动作落地切块数据：构建批量插入并按需激活首建空间；撤回(2)保留最新代际清理更早切块；
            #    清除(3)跨空间停用并清空同一来源 change_seq <= :seq 的本次及更早代际载荷（保留更新代际）。
            if chunks:
                await self._insert_chunks(connection, params, chunks, offline)
                if not offline and active_key is None and space is not None:
                    await self._activate(connection, space)
            else:
                await self._retire_chunks(connection, params, action)
        return count

    @staticmethod
    def _validate_manifest(action: int, space: EmbeddingSpace | None, chunks: list[PreparedChunk] | None) -> int:
        # 1. 构建动作（action=1）入口先校验向量空间存在且切块序号从 0 严格连续。
        count = len(chunks or [])
        if action == 1 and (space is None or not chunks or any(
            item.chunk.ordinal != ordinal for ordinal, item in enumerate(chunks)
        )):
            raise KnowledgeValidationError("Invalid knowledge chunk manifest.")
        return count

    @staticmethod
    def _write_key(
        space: EmbeddingSpace | None, active_key: bytes | None, expected_key: bytes | None, action: int, offline: bool,
    ) -> bytes:
        space_key = space.space_key if space is not None else active_key or _EMPTY_SPACE_KEY
        if (offline and space_key == active_key) or (not offline and active_key != expected_key):
            raise ExecutionRejected(409, "KNOWLEDGE_SPACE_CHANGED", "Knowledge space changed during the operation.")
        if not offline and action == 1 and active_key is not None and space_key != active_key:
            raise ExecutionRejected(409, "KNOWLEDGE_SPACE_CHANGED", "Build must use the active knowledge space.")
        return space_key

    @staticmethod
    async def _check_withdrawal(connection: AsyncConnection, source: SourceVersion) -> None:
        # 没有可匹配旧空间的历史停用水位依然能拒绝落后的首建任务。
        legacy_seq = await connection.scalar(text(f"""
            SELECT change_seq FROM knowledge_source_state WHERE {_SCOPE}
        """), _source_params(source, _EMPTY_SPACE_KEY))
        if legacy_seq is not None and legacy_seq >= source.change_seq:
            raise StaleSequenceError("Stale knowledge sequence behind a withdrawal.")

    @staticmethod
    async def _advance(connection: AsyncConnection, params: dict[str, int | bytes], action: int, count: int) -> bool:
        # 3. 仅当新 change_seq 严格大于当前水位时推进来源状态行。
        advanced = await connection.scalar(text("""
            INSERT INTO knowledge_source_state
                (space_key, source_type, source_id, change_seq, is_active, chunk_count)
            VALUES (:space_key, :source_type, :source_id, :seq, :active, :count)
            ON CONFLICT (space_key, source_type, source_id) DO UPDATE
            SET change_seq = excluded.change_seq, is_active = excluded.is_active,
                chunk_count = excluded.chunk_count, applied_at = now()
            WHERE knowledge_source_state.change_seq < excluded.change_seq
            RETURNING change_seq
        """), {**params, "active": action == 1, "count": count})
        return advanced is not None

    @staticmethod
    async def _check_inactive(
        connection: AsyncConnection, params: dict[str, int | bytes], source: SourceVersion,
    ) -> None:
        row = (await connection.execute(text(f"""
            SELECT change_seq, is_active FROM knowledge_source_state WHERE {_SCOPE}
        """), params)).one()
        if row.change_seq > source.change_seq:
            raise StaleSequenceError("Stale knowledge sequence behind current state.")
        if row.is_active:
            raise KnowledgeValidationError("Conflicting knowledge state for the same sequence.")

    @staticmethod
    async def _insert_chunks(
        connection: AsyncConnection, params: dict[str, int | bytes], chunks: list[PreparedChunk], offline: bool,
    ) -> None:
        await connection.execute(text("""
            INSERT INTO knowledge_chunk
                (space_key, source_type, source_id, change_seq, ordinal, chunk_text, embedding)
            SELECT :space_key, :source_type, :source_id, :seq,
                   batch.ordinal, batch.chunk_text, CAST(batch.embedding AS public.vector)
            FROM unnest(CAST(:ordinals AS integer[]), CAST(:texts AS text[]), CAST(:vectors AS text[]))
                 AS batch(ordinal, chunk_text, embedding)
        """), {
            **params, "ordinals": [item.chunk.ordinal for item in chunks],
            "texts": [item.chunk.text for item in chunks], "vectors": [item.vector.to_text() for item in chunks],
        })
        if offline:
            # 离线空间没有等候 Java 回执的已读代际。
            await connection.execute(text(_CLEAR + " AND change_seq < :seq"), params)

    @staticmethod
    async def _retire_chunks(connection: AsyncConnection, params: dict[str, int | bytes], action: int) -> None:
        if action == 2:
            await connection.execute(text(_CLEAR + f"""
                AND change_seq < (SELECT max(change_seq) FROM knowledge_chunk
                                  WHERE {_SCOPE} AND cleared_at IS NULL)
            """), params)
        elif action == 3:
            # 所有空间都停用已被彻底清除的来源水位，保留较新的版本。
            await connection.execute(text("""
                UPDATE knowledge_source_state SET is_active = false, chunk_count = 0, applied_at = now()
                WHERE source_type = :source_type AND source_id = :source_id
                  AND change_seq <= :seq AND is_active
            """), params)
            await connection.execute(text("""
                UPDATE knowledge_chunk SET chunk_text = NULL, embedding = NULL, cleared_at = now()
                WHERE source_type = :source_type AND source_id = :source_id
                  AND change_seq <= :seq AND cleared_at IS NULL
            """), params)

    async def release(self, confirmed: SourceVersion, space_key: bytes) -> None:
        """Java 确认 BUILD 后，清理其空间仍活动的来源的早期代际。"""
        params = _source_params(confirmed, space_key)
        async with database_connection(self.engine, "knowledge_release", write=True, seconds=8) as connection:
            active = await connection.scalar(text(f"""
                SELECT is_active FROM knowledge_source_state WHERE {_SCOPE} FOR UPDATE
            """), params)
            if active:
                await connection.execute(text(_CLEAR + " AND change_seq < :seq"), params)

    async def indexed_snapshot(self) -> tuple[SpacePointer, list[tuple[bytes, SourceVersion]]]:
        """在同一数据库快照中读取指针和已入库代际，供管理端统计。"""
        async with database_connection(self.engine, "knowledge_inventory") as connection:
            await connection.execution_options(isolation_level="REPEATABLE READ")
            pointer = await self._pointer(connection)
            rows = (await connection.execute(text("""
                SELECT DISTINCT chunk.space_key, chunk.source_id, chunk.change_seq
                FROM knowledge_chunk chunk
                JOIN knowledge_source_state state USING (space_key, source_type, source_id)
                WHERE state.is_active AND chunk.source_type = 1 AND chunk.cleared_at IS NULL
                  AND chunk.change_seq <= state.change_seq
            """))).all()
        return pointer, [
            (key, SourceVersion(source_type=1, source_id=source_id, change_seq=seq))
            for key, source_id, seq in rows
        ]

    async def cutover(
        self, space: EmbeddingSpace, current_versions: Callable[[], Awaitable[list[SourceVersion]]],
    ) -> None:
        """在单个事务内确认目标覆盖 Java 当前版本且载荷完整，再更新指针。"""
        async with database_connection(self.engine, "knowledge_cutover", write=True, seconds=8) as connection:
            await self._pointer(connection, lock=True)
            # 确认版本期间，新领任务不能在旧空间提交；已发布的改动由切换后的同步处理。
            try:
                async with asyncio.timeout(3):
                    versions = await current_versions()
            except TimeoutError:
                raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Source verification timed out.") from None
            rows = (await connection.execute(text("""
                SELECT state.source_type, state.source_id, state.change_seq
                FROM knowledge_source_state state
                JOIN knowledge_chunk chunk USING (space_key, source_type, source_id, change_seq)
                WHERE state.space_key = :space_key AND state.is_active AND chunk.cleared_at IS NULL
                GROUP BY state.source_type, state.source_id, state.change_seq, state.chunk_count
                HAVING count(*) = state.chunk_count
                    AND bool_and(public.vector_dims(chunk.embedding) = :dimensions)
            """), {"space_key": space.space_key, "dimensions": space.dimensions})).all()
            indexed = {tuple(row) for row in rows}
            if not versions or any(version.key not in indexed for version in versions):
                raise ExecutionRejected(409, "KNOWLEDGE_SPACE_INCOMPLETE", "Target space is missing current documents.")
            # 离线构建与切流之间可能有文档撤回。清理目标空间的残留后再开放读取。
            await connection.execute(text("""
                WITH retired AS (
                    UPDATE knowledge_source_state SET is_active = false, chunk_count = 0, applied_at = now()
                    WHERE space_key = :space_key AND source_type = 1 AND is_active
                      AND NOT (source_id = ANY(CAST(:source_ids AS bigint[])))
                    RETURNING source_id
                )
                UPDATE knowledge_chunk chunk SET chunk_text = NULL, embedding = NULL, cleared_at = now()
                FROM retired
                WHERE chunk.space_key = :space_key AND chunk.source_type = 1
                  AND chunk.source_id = retired.source_id AND chunk.cleared_at IS NULL
            """), {"space_key": space.space_key, "source_ids": [version.source_id for version in versions]})
            await self._activate(connection, space)

    async def purge(self, space_key: bytes) -> int:
        """在每批清理前锁定指针并拒绝清理活跃空间，每批最多删除 500 个切块。"""
        deleted = 0
        while True:
            # 每批使用独立短事务重锁指针，防止清理期间该空间被并发切流为活跃空间。
            async with database_connection(self.engine, "knowledge_purge", write=True, seconds=8) as connection:
                pointer = await self._pointer(connection, lock=True)
                if pointer.space_key == space_key:
                    raise ExecutionRejected(409, "KNOWLEDGE_SPACE_ACTIVE", "Cannot purge the active knowledge space.")
                params = {"space_key": space_key, "limit": PURGE_BATCH}
                count = await connection.scalar(text("""
                    WITH removed AS (
                        DELETE FROM knowledge_chunk WHERE id IN (
                            SELECT id FROM knowledge_chunk WHERE space_key = :space_key ORDER BY id LIMIT :limit
                        ) RETURNING id
                    )
                    SELECT count(*) FROM removed
                """), params)
                deleted += count or 0
                # 所有切块删除完毕后一并清理该空间的来源水位行并结束循环。
                if count == 0:
                    await connection.execute(text(
                        "DELETE FROM knowledge_source_state WHERE space_key = :space_key"
                    ), params)
                    return deleted

    async def retrieve(
        self, *, query: EmbeddingResult, question: str = "", max_distance: float = 0.65,
    ) -> list[Evidence]:
        """并行排名后用 RRF 合并向量与词法候选，返回尚未经授权的证据。"""
        patterns, bigrams = lexical_terms(question)
        async with database_connection(self.engine, "knowledge_retrieve", seconds=2) as connection:
            rows = (await connection.execute(HYBRID_RETRIEVAL, {
                "space_key": query.space_key, "dimensions": query.dimensions,
                "vector": query.vector.to_text(), "max_distance": max_distance,
                "question": question, "patterns": patterns, "bigrams": bigrams,
            })).all()
        return [
            Evidence(SourceVersion(source_type=s, source_id=i, change_seq=v), ordinal, cast(str, content))
            for s, i, v, ordinal, content in rows
        ]
