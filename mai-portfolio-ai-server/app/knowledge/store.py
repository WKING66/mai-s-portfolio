"""在 PostgreSQL 中保存知识版本与向量，提供幂等写入和候选检索。"""

from dataclasses import dataclass
from typing import cast as type_cast

from pgvector import Vector
from sqlalchemy import (
    BigInteger,
    Float,
    Integer,
    LargeBinary,
    SmallInteger,
    Text,
    and_,
    any_,
    cast,
    column,
    func,
    literal,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import ARRAY, insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine
from sqlalchemy.sql.elements import ColumnElement

from app.knowledge.client import DOCUMENT_SOURCE_TYPE, Claim, SourceVersion
from app.knowledge.models import KnowledgeChunk, KnowledgeSourceState
from app.knowledge.projection import (
    Chunk,
    ContentHashCollision,
    KnowledgeValidationError,
)
from app.provider.embedding import EmbeddingResult, EmbeddingSpace


class StaleSequenceError(Exception):
    """任务序号落后于本地水位，调用方应放弃处理该租约。"""


@dataclass(frozen=True, slots=True)
class PreparedChunk:
    """待写入的有序切块及已按目标空间校验的向量。"""

    chunk: Chunk
    vector: Vector


@dataclass(frozen=True, slots=True)
class Evidence:
    """本地检索命中的切块，进入聊天上下文前须经 Java 授权复核。"""

    source: SourceVersion
    ordinal: int
    text: str


def _source_match(
    model: type[KnowledgeSourceState] | type[KnowledgeChunk], source: SourceVersion,
) -> tuple[ColumnElement[bool], ColumnElement[bool]]:
    return model.source_type == source.source_type, model.source_id == source.source_id


class KnowledgeStore:
    """负责 AI 数据库中的来源水位、切块载荷与事务边界。"""

    def __init__(self, engine: AsyncEngine) -> None:
        """使用已配置 AI schema 搜索路径且已执行迁移 0013 的异步引擎。"""
        self.engine = engine

    async def committed_count(self, claim: Claim, chunks: list[Chunk]) -> int | None:
        """校验已排序的 BUILD 切块清单，供回执重试在向量路由前复用结果。

        返回已提交切块数，尚无该版本时返回 None。旧序号抛出 StaleSequenceError，
        同序号的状态或载荷冲突抛出 KnowledgeValidationError，数据库错误向上抛出。
        """
        async with self.engine.connect() as connection:
            return await self._committed_build_count(connection, claim, chunks)

    async def _committed_build_count(
        self, connection: AsyncConnection, claim: Claim, chunks: list[Chunk],
    ) -> int | None:
        # 同一条查询读取来源水位和切块，避免并发更新让两次读取看到不同版本。
        statement = (
            select(
                KnowledgeSourceState.change_seq, KnowledgeSourceState.is_active,
                KnowledgeSourceState.space_key, KnowledgeSourceState.chunk_count,
                KnowledgeChunk.ordinal, KnowledgeChunk.content_hash, KnowledgeChunk.chunk_text,
                KnowledgeChunk.space_key.label("chunk_space_key"),
            )
            .select_from(KnowledgeSourceState)
            .outerjoin(KnowledgeChunk, and_(
                KnowledgeChunk.source_type == KnowledgeSourceState.source_type,
                KnowledgeChunk.source_id == KnowledgeSourceState.source_id,
                KnowledgeChunk.change_seq == KnowledgeSourceState.change_seq,
                KnowledgeChunk.change_seq == claim.change_seq,
                KnowledgeChunk.cleared_at.is_(None),
            ))
            .where(*_source_match(KnowledgeSourceState, claim))
            .order_by(KnowledgeChunk.ordinal)
        )
        rows = (await connection.execute(statement)).all()
        if not rows or rows[0].change_seq < claim.change_seq:
            return None
        current = rows[0]
        if current.change_seq > claim.change_seq:
            raise StaleSequenceError("Stale knowledge sequence behind current state.")
        if current.is_active is not True or current.space_key is None or current.chunk_count != len(chunks):
            raise KnowledgeValidationError("Conflicting knowledge state for the same sequence.")

        # 同一序号的重试以已提交的向量空间为准，路由切换不影响回执。
        applied = [
            (row.ordinal, row.content_hash, row.chunk_text, row.chunk_space_key)
            for row in rows if row.ordinal is not None
        ]
        expected = [
            (chunk.ordinal, chunk.content_hash, chunk.text, current.space_key) for chunk in chunks
        ]
        if applied != expected:
            raise KnowledgeValidationError("Conflicting knowledge payload for the same sequence.")
        return current.chunk_count

    async def reusable(
        self, claim: Claim, space: EmbeddingSpace, chunks: dict[bytes, Chunk],
    ) -> dict[bytes, Vector]:
        """按来源、向量空间和切块摘要找出可复用的最新向量。

        chunks 以正文摘要为键。返回命中的摘要到已校验向量的映射。
        摘要相同但正文不同会抛出 ContentHashCollision，向量校验及查询错误向上抛出。
        """
        statement = (
            select(KnowledgeChunk.content_hash, KnowledgeChunk.chunk_text, KnowledgeChunk.embedding)
            .where(
                *_source_match(KnowledgeChunk, claim),
                KnowledgeChunk.space_key == space.space_key,
                KnowledgeChunk.cleared_at.is_(None),
                KnowledgeChunk.content_hash == any_(literal(list(chunks), ARRAY(LargeBinary))),
            )
            .order_by(KnowledgeChunk.change_seq.desc())
        )
        async with self.engine.connect() as connection:
            rows = (await connection.execute(statement)).all()
        found: dict[bytes, Vector] = {}
        for content_hash, chunk_text, vector in rows:
            # 表约束保证未清理切块的正文和向量非空。
            # 即使已找到最新向量，仍核对较旧保留版本中具有相同摘要的正文。
            if type_cast(str, chunk_text).encode("utf-8") != chunks[content_hash].text.encode("utf-8"):
                raise ContentHashCollision("Knowledge content hash collision.")
            if content_hash not in found:
                found[content_hash] = space.vector(type_cast(list[float], vector))
        return found

    async def _clear(
        self, connection: AsyncConnection, source: SourceVersion, *conditions: ColumnElement[bool],
    ) -> None:
        """在来源行锁内清空指定代际的载荷，保留切块标识和摘要。"""
        live = (*_source_match(KnowledgeChunk, source), KnowledgeChunk.cleared_at.is_(None))
        await connection.execute(
            update(KnowledgeChunk)
            .where(*live, *conditions)
            .values(chunk_text=None, embedding=None, cleared_at=func.now())
        )

    async def _insert_chunks(
        self, connection: AsyncConnection, claim: Claim, space_key: bytes | None,
        chunks: list[PreparedChunk],
    ) -> int | None:
        """批量写入一代切块并返回数据库实际写入行数。"""
        # 以四个数组批量展开，绑定参数总数不随切块数增长。
        batch = func.unnest(
            literal([item.chunk.ordinal for item in chunks], ARRAY(Integer)),
            literal([item.chunk.content_hash for item in chunks], ARRAY(LargeBinary)),
            literal([item.chunk.text for item in chunks], ARRAY(Text)),
            literal([item.vector.to_text() for item in chunks], ARRAY(Text)),
        ).table_valued(
            column("ordinal", Integer), column("content_hash", LargeBinary),
            column("chunk_text", Text), column("embedding", Text),
        ).render_derived(name="batch")
        written = (
            insert(KnowledgeChunk)
            .from_select(
                [
                    KnowledgeChunk.source_type, KnowledgeChunk.source_id, KnowledgeChunk.change_seq,
                    KnowledgeChunk.ordinal, KnowledgeChunk.content_hash, KnowledgeChunk.space_key,
                    KnowledgeChunk.chunk_text, KnowledgeChunk.embedding,
                ],
                select(
                    literal(claim.source_type, SmallInteger),
                    literal(claim.source_id, BigInteger), literal(claim.change_seq, BigInteger),
                    batch.c.ordinal, batch.c.content_hash, literal(space_key, LargeBinary),
                    batch.c.chunk_text,
                    cast(batch.c.embedding, KnowledgeChunk.embedding.type),
                ),
            )
            .returning(KnowledgeChunk.id)
            .cte("written")
        )
        return await connection.scalar(select(func.count()).select_from(written))

    async def apply(
        self, claim: Claim, space: EmbeddingSpace | None = None,
        chunks: list[PreparedChunk] | None = None,
    ) -> int:
        """原子应用租约动作，返回写入或已经提交的切块数。

        BUILD 须传入目标向量空间与从 0 连续编号的已校验切块，停用动作不带载荷。
        旧序号抛出 StaleSequenceError，清单或重放冲突抛出 KnowledgeValidationError，
        数据库错误向上抛出，失败时回滚来源水位与切块修改。
        """
        active = claim.action == 1
        chunks = chunks or []
        count = len(chunks)
        if active and (space is None or not count or any(
            item.chunk.ordinal != ordinal for ordinal, item in enumerate(chunks)
        )):
            raise KnowledgeValidationError("Invalid knowledge chunk manifest.")

        # 1. 通过唯一键与序号 CAS 获取来源写锁。相同或更旧序号只核对已提交结果。
        space_key = space.space_key if space is not None else None
        insertion = insert(KnowledgeSourceState).values(
            source_type=claim.source_type, source_id=claim.source_id, change_seq=claim.change_seq,
            is_active=active, space_key=space_key, chunk_count=count,
        )
        excluded = insertion.excluded
        advance = insertion.on_conflict_do_update(
            index_elements=[KnowledgeSourceState.source_type, KnowledgeSourceState.source_id],
            set_={
                "change_seq": excluded.change_seq, "is_active": excluded.is_active,
                "space_key": excluded.space_key, "chunk_count": excluded.chunk_count,
                "applied_at": func.now(),
            },
            where=KnowledgeSourceState.change_seq < excluded.change_seq,
        ).returning(KnowledgeSourceState.change_seq)

        async with self.engine.begin() as connection:
            if (await connection.scalar(advance)) is None:
                return await self._already_applied(connection, claim, space_key, chunks)

            # 2. 写入新一代并核对行数，避免状态水位指向不完整的切块。
            if active and await self._insert_chunks(connection, claim, space_key, chunks) != count:
                raise KnowledgeValidationError("Knowledge chunk write count mismatch.")

            # 3. 构建保留已授权代直到收到回执；撤回保留最新载荷，彻底清除不保留载荷。
            if claim.action == 2:
                newest = select(func.max(KnowledgeChunk.change_seq)).where(
                    *_source_match(KnowledgeChunk, claim), KnowledgeChunk.cleared_at.is_(None),
                ).scalar_subquery()
                await self._clear(connection, claim, KnowledgeChunk.change_seq < newest)
            elif claim.action == 3:
                await self._clear(connection, claim)
        return count

    async def release(self, confirmed: SourceVersion) -> None:
        """收到 BUILD 的完成确认后，清理严格早于确认序号的载荷。"""
        async with self.engine.begin() as connection:
            active = await connection.scalar(
                select(KnowledgeSourceState.is_active)
                .where(*_source_match(KnowledgeSourceState, confirmed))
                .with_for_update()
            )
            # 撤回已按自己的保留规则处理载荷，迟到的构建回执不再修改该来源。
            if active:
                await self._clear(connection, confirmed, KnowledgeChunk.change_seq < confirmed.change_seq)

    async def _already_applied(
        self, connection: AsyncConnection, claim: Claim, space_key: bytes | None,
        chunks: list[PreparedChunk],
    ) -> int:
        if claim.action == 1:
            # CAS 未写入时已持有来源行锁，校验在准备向量期间提交的版本。
            count = await self._committed_build_count(connection, claim, [item.chunk for item in chunks])
            if count is None:
                raise KnowledgeValidationError("Missing committed knowledge state after sequence conflict.")
            return count

        current = (await connection.execute(
            select(
                KnowledgeSourceState.change_seq, KnowledgeSourceState.is_active,
                KnowledgeSourceState.space_key, KnowledgeSourceState.chunk_count,
            )
            .where(*_source_match(KnowledgeSourceState, claim))
            .with_for_update()
        )).one()
        if current.change_seq > claim.change_seq:
            raise StaleSequenceError("Stale knowledge sequence behind current state.")
        if tuple(current)[1:] != (False, space_key, len(chunks)):
            raise KnowledgeValidationError("Conflicting knowledge state for the same sequence.")

        # 同序号的停用回执还须核对保留代数，避免接受仍有多余载荷的版本。
        generations = (await connection.execute(
            select(KnowledgeChunk.change_seq)
            .where(*_source_match(KnowledgeChunk, claim), KnowledgeChunk.cleared_at.is_(None))
            .distinct()
        )).scalars().all()
        if len(generations) > (1 if claim.action == 2 else 0):
            raise KnowledgeValidationError("Conflicting knowledge payload for the same sequence.")
        return len(chunks)

    async def indexed_versions(self) -> list[tuple[bytes, SourceVersion]]:
        """返回活动文档的空间和当前水位，供管理端核对可检索篇数。"""
        statement = select(
            KnowledgeSourceState.space_key, KnowledgeSourceState.source_id, KnowledgeSourceState.change_seq,
        ).where(KnowledgeSourceState.is_active, KnowledgeSourceState.source_type == DOCUMENT_SOURCE_TYPE)
        async with self.engine.connect() as connection:
            rows = (await connection.execute(statement)).all()
        return [
            (type_cast(bytes, space), SourceVersion(
                source_type=DOCUMENT_SOURCE_TYPE, source_id=source_id, change_seq=change_seq,
            ))
            for space, source_id, change_seq in rows
        ]

    async def live_spaces(self) -> set[bytes]:
        """返回活动文档去重后的向量空间摘要，供语义检索选路，读取失败向上抛出。"""
        async with self.engine.connect() as connection:
            spaces = (await connection.execute(
                select(KnowledgeSourceState.space_key)
                .where(KnowledgeSourceState.is_active, KnowledgeSourceState.source_type == DOCUMENT_SOURCE_TYPE)
                .distinct()
            )).scalars()
            # 表约束保证活动来源具有向量空间。
            return {type_cast(bytes, space_key) for space_key in spaces}

    async def retrieve(
        self, *, query: EmbeddingResult, max_distance: float = 0.65,
    ) -> list[Evidence]:
        """按余弦距离返回同空间内满足 max_distance 的候选。

        默认要求余弦相似度至少为 0.35。读取或向量运算错误向上抛出。
        调用方在复核授权并按来源选定版本后再截取前 K 条。
        """
        # 1. 读取活动来源在当前空间仍有载荷的代际，候选不得超过本地水位。
        # MATERIALIZED 确保优化器不会在维度过滤前计算余弦距离。
        matching = (
            select(
                KnowledgeChunk.source_type, KnowledgeChunk.source_id, KnowledgeChunk.change_seq,
                KnowledgeChunk.ordinal, KnowledgeChunk.chunk_text, KnowledgeChunk.embedding,
            )
            .select_from(KnowledgeSourceState)
            .join(KnowledgeChunk, and_(
                KnowledgeChunk.source_type == KnowledgeSourceState.source_type,
                KnowledgeChunk.source_id == KnowledgeSourceState.source_id,
                KnowledgeChunk.change_seq <= KnowledgeSourceState.change_seq,
                KnowledgeChunk.space_key == KnowledgeSourceState.space_key,
            ))
            .where(
                KnowledgeSourceState.is_active,
                KnowledgeSourceState.source_type == DOCUMENT_SOURCE_TYPE,
                KnowledgeChunk.cleared_at.is_(None),
                KnowledgeSourceState.space_key == query.space_key,
                func.public.vector_dims(KnowledgeChunk.embedding) == query.dimensions,
            )
            .cte("live")
            .prefix_with("MATERIALIZED", dialect="postgresql")
        )
        # 2. 过滤低相似度切块，再按余弦距离、来源和切块顺序稳定排序。
        distance = matching.c.embedding.op("OPERATOR(public.<=>)", return_type=Float)(
            cast(literal(query.vector, KnowledgeChunk.embedding.type), KnowledgeChunk.embedding.type)
        )
        statement = (
            select(
                matching.c.source_type, matching.c.source_id, matching.c.change_seq,
                matching.c.ordinal, matching.c.chunk_text,
            )
            .where(distance <= max_distance)
            .order_by(distance, matching.c.source_type, matching.c.source_id, matching.c.ordinal, matching.c.change_seq)
        )
        async with self.engine.connect() as connection:
            rows = (await connection.execute(statement)).all()
        return [
            Evidence(SourceVersion(source_type=s, source_id=i, change_seq=v), ordinal, type_cast(str, content))
            for s, i, v, ordinal, content in rows
        ]
