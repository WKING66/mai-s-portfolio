"""为生效的工具路由追加行内博客引用协议版本。"""

import re

import sqlalchemy as sa
from alembic import op

revision = "0019"
down_revision = "0018"
branch_labels = None
depends_on = None

# 冻结迁移文案，后续默认提示词的修改不影响这次升级。
LEGACY_MARKER = "推荐编号 [k]"
LEGACY_GUIDANCE = "博客引用：推荐或依据本轮公开博客时，原样使用目录或检索结果中对应的 [cite:slug] 标记。"
CITATION_GUIDANCE = "博客引用：每条博客推荐或对应结论的句尾紧跟目录或检索结果中的 {{cite:slug}}，不要用 Markdown 链接包裹。"
LEGACY_REFERENCE = re.compile(r"\[cite:(<slug>|[a-z0-9]+(?:-[a-z0-9]+)*)\]")


def upgrade() -> None:
    """锁定生效指针，保留已有版本并按需发布协议更新。"""
    connection = op.get_bind()
    active = connection.execute(sa.text("""
        SELECT config.id, version.content
        FROM prompt_config AS config
        JOIN prompt_version AS version
            ON version.id = config.active_version_id AND version.prompt_config_id = config.id
        WHERE config.prompt_key = 'tool_routing'
        FOR UPDATE OF config
    """)).one_or_none()
    if active is None:
        return

    original = active.content
    content = original.replace(LEGACY_GUIDANCE, CITATION_GUIDANCE).replace(LEGACY_MARKER, "推荐标记 {{cite:slug}}")
    content = LEGACY_REFERENCE.sub(r"{{cite:\1}}", content)
    if content == original and "{{cite:" in content:
        return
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
    """降级保留生效指针和全部版本，供维护者按需回退。"""
