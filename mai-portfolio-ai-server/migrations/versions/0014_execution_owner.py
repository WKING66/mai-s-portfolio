"""为活动执行引入单一进程所有权与数据库租约。"""

from alembic import op

revision = "0014"
down_revision = "0013"


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '3s'")
    op.execute("""
        ALTER TABLE model_execution
            ADD COLUMN worker_id uuid,
            ADD COLUMN lease_expires_at timestamptz
    """)
    # 旧版本不能提供所有权。保留已保存的正文和已知用量，只收尾未结束的记录。
    op.execute("""
        UPDATE model_execution
        SET status = 4, error = 'WORKER_LOST', finish_reason = 10, finished_at = now(),
            usage_status = CASE WHEN usage_status = 0 THEN 3 ELSE usage_status END
        WHERE status IN (0, 1) AND worker_id IS NULL
    """)
    op.execute("""
        ALTER TABLE model_execution ADD CONSTRAINT ck_execution_owner CHECK (
            (status IN (0, 1) AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)
            OR (status IN (2, 3, 4) AND worker_id IS NULL AND lease_expires_at IS NULL)
        )
    """)
    op.execute("""
        CREATE INDEX model_execution_active_lease_idx ON model_execution (lease_expires_at, id)
        WHERE status IN (0, 1)
    """)
    op.execute("COMMENT ON COLUMN model_execution.worker_id IS '受理本轮执行的进程实例标识'")
    op.execute("COMMENT ON COLUMN model_execution.lease_expires_at IS '活动执行的数据库时钟租约截止时间'")


def downgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '3s'")
    # 回退前先停止执行进程，避免回退中的旧写入器接手仍有租约的执行。
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM model_execution WHERE status IN (0, 1)) THEN
                RAISE EXCEPTION '仍有活动执行，请等待执行收尾后再回退迁移';
            END IF;
        END $$
    """)
    op.execute("DROP INDEX model_execution_active_lease_idx")
    op.execute("""
        ALTER TABLE model_execution DROP CONSTRAINT ck_execution_owner,
            DROP COLUMN worker_id, DROP COLUMN lease_expires_at
    """)
