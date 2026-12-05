"""保存执行短期恢复所需的文档来源。"""

from alembic import op

revision = "0015"
down_revision = "0014"


def upgrade() -> None:
    op.execute("ALTER TABLE model_execution ADD COLUMN sources text[] NOT NULL DEFAULT '{}'::text[]")
    op.execute("""
        COMMENT ON COLUMN model_execution.sources
        IS '本轮经授权的公开文档 Slug，按检索顺序去重，随临时回答正文过期清理'
    """)
    # 继续只索引待清理记录，包含只剩来源的终态。
    op.execute("DROP INDEX model_execution_pending_cleanup_idx")
    op.execute("""
        CREATE INDEX model_execution_pending_cleanup_idx ON model_execution (finished_at, id)
        WHERE finished_at IS NOT NULL AND (text <> '' OR cardinality(sources) > 0)
    """)


def downgrade() -> None:
    # 旧版本可直接使用新增列后的表。保留已记录的来源和迁移水位便于重新部署。
    raise RuntimeError("Roll back the application without downgrading 0015.")
