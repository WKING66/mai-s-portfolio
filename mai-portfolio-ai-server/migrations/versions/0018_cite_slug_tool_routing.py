"""为已激活的工具路由追加稳定博客引用协议版本。"""

import sqlalchemy as sa
from alembic import op

revision = "0018"
down_revision = "0017"
branch_labels = None
depends_on = None

LEGACY_MARKER = "推荐编号 [k]"
CITATION_GUIDANCE = "博客引用：推荐或依据本轮公开博客时，原样使用目录或检索结果中对应的 [cite:slug] 标记。"


def upgrade() -> None:
    connection = op.get_bind()
    active = connection.execute(sa.text("""
        SELECT config.id, version.content
        FROM prompt_config AS config
        JOIN prompt_version AS version
            ON version.id = config.active_version_id AND version.prompt_config_id = config.id
        WHERE config.prompt_key = 'tool_routing'
        FOR UPDATE OF config
    """)).one_or_none()
    if active is None or ("[cite:slug]" in active.content and LEGACY_MARKER not in active.content):
        return

    # 保留人工编辑的路由策略及其历史版本，追加优先于旧编号文案的引用约定。
    content = active.content.replace(LEGACY_MARKER, "推荐标记 [cite:slug]")
    if CITATION_GUIDANCE not in content:
        content = f"{content.rstrip()}\n{CITATION_GUIDANCE}"
    version_id = connection.execute(sa.text("""
        INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
        SELECT :config_id, max(version_no) + 1, :content, now()
        FROM prompt_version WHERE prompt_config_id = :config_id
        RETURNING id
    """), {"config_id": active.id, "content": content}).scalar_one()
    connection.execute(sa.text("""
        UPDATE prompt_config SET active_version_id = :version_id, updated_at = now()
        WHERE id = :config_id
    """), {"config_id": active.id, "version_id": version_id})


def downgrade() -> None:
    # 降级保留生效指针和所有版本，维护者可以按需回退。
    pass
