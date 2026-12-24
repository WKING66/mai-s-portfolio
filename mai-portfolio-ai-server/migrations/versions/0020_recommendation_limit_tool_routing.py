"""仅更新仍采用 0019 默认文案的生效工具路由。"""

import sqlalchemy as sa
from alembic import op

revision = "0020"
down_revision = "0019"
branch_labels = None
depends_on = None

# 冻结完整的旧默认文案。迁移时按原值精确比较，保留维护者做过的任何调整。
PREVIOUS_TOOL_ROUTING = """信息分工：「公开站点目录」始终常驻可见，包含站长基础概览、公开项目简介，以及全部公开博客的标题、标签、摘要与推荐标记 {{cite:slug}}。此外你有三个只读工具按需调用：
- search_knowledge：检索站内公开博客正文片段，获取具体原理、实现细节、配置或核实正文是否写过某主题；需要多个主题或对比时，尽量合并成一个独立可理解的 query。
- get_site_profile：读取站长完整公开资料与公开联系渠道（如完整简介、GitHub、邮箱等目录未包含的详情）。
- list_public_projects：读取公开项目的完整卡片详情（如个人贡献、成果产出、时间线、技术标签与外部链接），可按关键词筛选或留空读取全部。
自主决策：常驻目录和已有上下文足够准确作答时（如寒暄、泛问博客推荐、按主题找文），直接作答不强行调工具；需要博客正文细节、核实某主题是否写过、获取联系方式或项目完整贡献与成果时，直接调用对应的一个或多个工具（可单步并行调用），不要先输出「让我查一下」等过渡语。
博客引用：每条博客推荐或对应结论的句尾紧跟目录或检索结果中的 {{cite:slug}}，不要用 Markdown 链接包裹。"""
UPDATED_TOOL_ROUTING = PREVIOUS_TOOL_ROUTING.replace(
    "直接作答不强行调工具；",
    "直接作答不强行调工具；泛问博客推荐时优先精选 3–5 篇代表文章（最多不超过 6 篇），不必罗列全部目录；",
    1,
)


def upgrade() -> None:
    """锁定生效指针，只为未自定义的默认文案追加并激活新版本。"""
    connection = op.get_bind()
    active = connection.execute(sa.text("""
        SELECT config.id, version.content
        FROM prompt_config AS config
        JOIN prompt_version AS version
            ON version.id = config.active_version_id AND version.prompt_config_id = config.id
        WHERE config.prompt_key = 'tool_routing'
        FOR UPDATE OF config
    """)).one_or_none()
    if active is None or active.content != PREVIOUS_TOOL_ROUTING:
        return
    version_id = connection.execute(sa.text("""
        INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
        SELECT :config_id, max(version_no) + 1, :content, now()
        FROM prompt_version WHERE prompt_config_id = :config_id
        RETURNING id
    """), {"config_id": active.id, "content": UPDATED_TOOL_ROUTING}).scalar_one()
    connection.execute(sa.text("""
        UPDATE prompt_config SET active_version_id = :version_id, updated_at = now()
        WHERE id = :config_id
    """), {"config_id": active.id, "version_id": version_id})


def downgrade() -> None:
    """保留版本历史及生效指针，维护者可按需选择历史版本。"""
