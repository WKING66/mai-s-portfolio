"""映射迁移 0013 创建的知识来源状态表与切块表。"""

from datetime import datetime

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Identity,
    Index,
    Integer,
    LargeBinary,
    SmallInteger,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class _KnowledgeBase(DeclarativeBase):
    """知识库持久化模型的声明式基类，生产表结构由 Alembic 管理。"""


class _PublicVector(Vector):
    """在仅含 AI schema 的搜索路径中定位 public 下的 pgvector 类型。"""

    cache_ok = True

    def get_col_spec(self, **kw: object) -> str:
        """保留 pgvector 的维度声明，并生成带 schema 的类型名。"""
        return f"public.{super().get_col_spec(**kw)}"


class KnowledgeSourceState(_KnowledgeBase):
    """记录每个知识来源的最新已应用序号和当前可读切块清单。"""

    __tablename__ = "knowledge_source_state"
    __table_args__ = (
        UniqueConstraint("source_type", "source_id"),
        CheckConstraint("source_type IN (1, 2)"),
        CheckConstraint("source_id > 0"),
        CheckConstraint("change_seq > 0"),
        CheckConstraint("octet_length(space_key) = 32"),
        CheckConstraint("chunk_count >= 0"),
        CheckConstraint(
            "(is_active AND space_key IS NOT NULL AND chunk_count > 0) OR "
            "(NOT is_active AND space_key IS NULL AND chunk_count = 0)"
        ),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(always=True), primary_key=True, doc="状态行主键。")
    source_type: Mapped[int] = mapped_column(SmallInteger, doc="来源类别，1 为文档，2 保留兼容历史数据。")
    source_id: Mapped[int] = mapped_column(BigInteger, doc="Java 侧来源标识。")
    change_seq: Mapped[int] = mapped_column(BigInteger, doc="最新已应用的来源变更序号。")
    is_active: Mapped[bool] = mapped_column(Boolean, doc="本地切块是否可进入检索候选。")
    space_key: Mapped[bytes | None] = mapped_column(LargeBinary, doc="当前向量空间摘要，停用时为空。")
    chunk_count: Mapped[int] = mapped_column(Integer, doc="当前可读切块数，停用时为 0。")
    applied_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), doc="同步首次写入或推进来源序号的时间。",
    )


class KnowledgeChunk(_KnowledgeBase):
    """记录某一来源版本的切块及其向量，清理后仍保留切块标识。"""

    __tablename__ = "knowledge_chunk"

    id: Mapped[int] = mapped_column(BigInteger, Identity(always=True), primary_key=True, doc="切块行主键。")
    source_type: Mapped[int] = mapped_column(SmallInteger, doc="来源类别，1 为文档，2 保留兼容历史数据。")
    source_id: Mapped[int] = mapped_column(BigInteger, doc="Java 侧来源标识。")
    change_seq: Mapped[int] = mapped_column(BigInteger, doc="生成该切块的来源变更序号。")
    ordinal: Mapped[int] = mapped_column(Integer, doc="切块在同一来源版本内从 0 开始的顺序。")
    content_hash: Mapped[bytes] = mapped_column(LargeBinary, doc="切块正文的 SHA-256 摘要。")
    space_key: Mapped[bytes] = mapped_column(LargeBinary, doc="生成向量所用空间的 SHA-256 摘要。")
    chunk_text: Mapped[str | None] = mapped_column(Text, doc="供检索和复用校验的正文，清理后置空。")
    embedding: Mapped[list[float] | None] = mapped_column(
        _PublicVector(), doc="由向量空间决定维度的切块向量，清理后置空。",
    )
    cleared_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), doc="正文与向量被清理的时间，仍保留载荷时为空。",
    )

    __table_args__ = (
        UniqueConstraint("source_type", "source_id", "change_seq", "ordinal"),
        CheckConstraint("source_type IN (1, 2)"),
        CheckConstraint("source_id > 0"),
        CheckConstraint("change_seq > 0"),
        CheckConstraint("ordinal >= 0"),
        CheckConstraint("octet_length(content_hash) = 32"),
        CheckConstraint("octet_length(space_key) = 32"),
        CheckConstraint(
            "(cleared_at IS NULL AND chunk_text IS NOT NULL AND length(chunk_text) > 0 "
            "AND embedding IS NOT NULL AND public.vector_norm(embedding) > 0) OR "
            "(cleared_at IS NOT NULL AND chunk_text IS NULL AND embedding IS NULL)"
        ),
        Index(
            "knowledge_chunk_reuse_idx", "source_type", "source_id", "space_key", "content_hash",
            postgresql_where=cleared_at.is_(None),
        ),
    )
