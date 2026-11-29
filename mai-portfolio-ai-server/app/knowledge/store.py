"""在 PostgreSQL 中保存知识版本与向量，提供幂等写入、候选检索和来源对账。"""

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
    false,
    func,
    literal,
    null,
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


@dataclass(frozen=True, slots=True)
class Reconciliation:
    """记录本地与 Java 的来源水位、状态是否匹配及本次是否隔离了损坏载荷。"""

    local_seq: int | None
    java_seq: int
    matches: bool
    quarantined: bool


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

    async def _clear(self, connection: AsyncConnection, source: SourceVersion, retain: int) -> None:
        """持有来源状态行锁时，保留最新 retain 代载荷并清空其余载荷。"""
        live = (*_source_match(KnowledgeChunk, source), KnowledgeChunk.cleared_at.is_(None))
        retained = (
            select(KnowledgeChunk.change_seq)
            .where(*live)
            .distinct()
            .order_by(KnowledgeChunk.change_seq.desc())
            .limit(retain)
        )
        # 保留切块标识和摘要，清掉正文与向量，已清理版本不参与保留配额。
        await connection.execute(
            update(KnowledgeChunk)
            .where(*live, KnowledgeChunk.change_seq.not_in(retained))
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

            # 3. 按动作保留 2、1 或 0 代载荷，随水位一同提交。
            await self._clear(connection, claim, {1: 2, 2: 1, 3: 0}[claim.action])
        return count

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

    async def retrieve(self, *, query: EmbeddingResult, limit: int = 6) -> list[Evidence]:
        """按查询向量的余弦距离返回最多 limit 个文档切块候选。

        limit 须为非负整数，读取或向量运算错误向上抛出，调用方负责复核授权。
        """
        # 1. 仅检索活动文档水位指向的版本，并筛出与查询向量同空间、同维度的切块。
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
                KnowledgeChunk.change_seq == KnowledgeSourceState.change_seq,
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
        # 2. 按余弦距离排序，并用来源和切块顺序稳定等距离结果。
        distance = matching.c.embedding.op("OPERATOR(public.<=>)", return_type=Float)(
            cast(literal(query.vector, KnowledgeChunk.embedding.type), KnowledgeChunk.embedding.type)
        )
        statement = (
            select(
                matching.c.source_type, matching.c.source_id, matching.c.change_seq,
                matching.c.ordinal, matching.c.chunk_text,
            )
            .order_by(distance, matching.c.source_type, matching.c.source_id, matching.c.ordinal)
            .limit(limit)
        )
        async with self.engine.connect() as connection:
            rows = (await connection.execute(statement)).all()
        return [
            Evidence(SourceVersion(source_type=s, source_id=i, change_seq=v), ordinal, type_cast(str, content))
            for s, i, v, ordinal, content in rows
        ]

    async def reconcile_source(self, authoritative: SourceVersion, active: bool) -> Reconciliation:
        """依据 Java 的权威版本和活动状态对账，必要时原子隔离损坏载荷。

        返回本地水位、Java 水位、匹配结果和隔离标记。来源不存在时本地水位为 None，
        单纯水位或活动状态不匹配时只返回差异，数据库错误向上抛出并回滚事务。
        """
        state_source = _source_match(KnowledgeSourceState, authoritative)
        chunk_source = _source_match(KnowledgeChunk, authoritative)
        async with self.engine.begin() as connection:
            # 1. 孤块先按其最高序号补停用状态，再锁定来源行，与同步使用同一锁顺序。
            orphan = (
                select(
                    literal(authoritative.source_type, SmallInteger), literal(authoritative.source_id, BigInteger),
                    func.max(KnowledgeChunk.change_seq), false(), null(), literal(0),
                )
                .where(*chunk_source)
                .having(func.count() > 0)
            )
            inserted = await connection.scalar(
                insert(KnowledgeSourceState)
                .from_select([
                    KnowledgeSourceState.source_type, KnowledgeSourceState.source_id,
                    KnowledgeSourceState.change_seq, KnowledgeSourceState.is_active,
                    KnowledgeSourceState.space_key, KnowledgeSourceState.chunk_count,
                ], orphan)
                .on_conflict_do_nothing(
                    index_elements=[KnowledgeSourceState.source_type, KnowledgeSourceState.source_id]
                )
                .returning(KnowledgeSourceState.change_seq)
            )
            current = (await connection.execute(
                select(
                    KnowledgeSourceState.change_seq, KnowledgeSourceState.is_active,
                    KnowledgeSourceState.chunk_count, KnowledgeSourceState.space_key,
                )
                .where(*state_source)
                .with_for_update()
            )).one_or_none()
            if current is None:
                return Reconciliation(None, authoritative.change_seq, False, False)

            # 2. 核对当前代的顺序、数量和空间，并检查是否有超出水位的载荷。
            rows = (await connection.execute(
                select(KnowledgeChunk.change_seq, KnowledgeChunk.ordinal, KnowledgeChunk.space_key)
                .where(*chunk_source, KnowledgeChunk.cleared_at.is_(None))
                .order_by(KnowledgeChunk.ordinal)
            )).all()
            live = [(row.ordinal, row.space_key) for row in rows if row.change_seq == current.change_seq]
            corrupt = (
                inserted is not None
                or any(row.change_seq > current.change_seq for row in rows)
                or live != [(ordinal, current.space_key) for ordinal in range(current.chunk_count)]
            )
            if corrupt:
                # 3. 保留已见的最高水位并清空载荷，防止旧任务重放重新暴露内容。
                watermark = max([current.change_seq, *(row.change_seq for row in rows)])
                await connection.execute(
                    update(KnowledgeSourceState)
                    .where(*state_source)
                    .values(change_seq=watermark, is_active=False, space_key=None, chunk_count=0)
                )
                await self._clear(connection, authoritative, 0)
                return Reconciliation(watermark, authoritative.change_seq, False, True)
            matches = current.change_seq == authoritative.change_seq and current.is_active == active
            return Reconciliation(current.change_seq, authoritative.change_seq, matches, False)
