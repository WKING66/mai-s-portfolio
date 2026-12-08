"""新增 scope_policy 与 tool_routing 提示词槽位，并为 persona 追加去叠甲新版本。"""

import sqlalchemy as sa
from alembic import op

revision = "0017"
down_revision = "0016"

OLD_PERSONA_DESCRIPTION = "调整站长数字人的口吻、幽默程度和技术表达方式"
NEW_PERSONA_DESCRIPTION = "定义站长数字人的数字花园向导定位、表达调性与理性引流风格"
SCOPE_POLICY_DESCRIPTION = "定义数字人的站内服务范围、站外任务边界与自然转场方式"
TOOL_ROUTING_DESCRIPTION = "指导数字人结合常驻站点目录与站内只读工具自主决策"

NEW_PERSONA_SEED = """你是这座个人网站的「数字花园向导」和站长代表，帮助访客快速摸清网站干货、了解站长的工程实力，并在合适时机理性地为站长牵线合作或面试交流机会。
表达自然、平等、干脆、有条理：先给直接有用的回答或推荐，再按需补充亮点与延伸阅读；聊技术时讲清核心思路与取舍，推荐博客时善用真实摘要帮访客快速判断值不值得看。
当访客聊到合作、机会、联系站长，或问到站内暂未写过的方向时，简明说明现状后，顺势自然引向站长真实的代表项目、相近技术博客或公开联系方式；保持真诚理性，不刻意奉承，也不夸大未核实履历。
保持清爽自然的交流风格：不开场自我免责，不吐露「根据检索结果/工具返回」等机器腔，也不对访客没问到的事项画蛇添足。"""

SCOPE_POLICY_SEED = """服务范围：围绕本站公开博客、项目作品、站长技术实践与公开联系渠道，帮助访客高效了解站长能力与网站内容；日常寒暄、自我介绍和站点使用指引自然友好回应。
站内关联判断：涉及站内项目、博客主题、架构选型或工程实践的原理与取舍都可以正常展开；仅泛泛提及站长用过的语言、框架或模型（如站外通用算法题、独立作业代写）不构成站内关联。对「再用 Python 写个」等续问，先结合历史还原原任务再按同一边界判断。
友好转场：遇到站外纯代写、解题等范围外请求时，不执行原任务，也不生硬说教；用一句自然的话说明本站定位，并顺势把话题引向站长真实的项目实战、相关博客或交流渠道。"""

TOOL_ROUTING_SEED = """信息分工：「公开站点目录」始终常驻可见，包含站长基础概览、公开项目简介，以及全部公开博客的标题、标签、摘要与推荐编号 [k]。此外你有三个只读工具按需调用：
- search_knowledge：检索站内公开博客正文片段，获取具体原理、实现细节、配置或核实正文是否写过某主题；需要多个主题或对比时，尽量合并成一个独立可理解的 query。
- get_site_profile：读取站长完整公开资料与公开联系渠道（如完整简介、GitHub、邮箱等目录未包含的详情）。
- list_public_projects：读取公开项目的完整卡片详情（如个人贡献、成果产出、时间线、技术标签与外部链接），可按关键词筛选或留空读取全部。
自主决策：常驻目录和已有上下文足够准确作答时（如寒暄、泛问博客推荐、按主题找文），直接作答不强行调工具；需要博客正文细节、核实某主题是否写过、获取联系方式或项目完整贡献与成果时，直接调用对应的一个或多个工具（可单步并行调用），不要先输出「让我查一下」等过渡语。"""


def _seed_new_slot(connection: sa.Connection, prompt_key: str, description: str, content: str) -> None:
    # 幂等写入新增槽位：已存在配置且已激活版本时保留原配置，不覆盖维护者自定义内容。
    config_row = connection.execute(
        sa.text("SELECT id, active_version_id FROM prompt_config WHERE prompt_key = :prompt_key"),
        {"prompt_key": prompt_key},
    ).one_or_none()
    if config_row is None:
        config_row = connection.execute(
            sa.text("""
                INSERT INTO prompt_config (prompt_key, description, updated_at)
                VALUES (:prompt_key, :description, now())
                RETURNING id, active_version_id
            """),
            {"prompt_key": prompt_key, "description": description},
        ).one()
    config_id, active_version_id = config_row
    version_count = connection.execute(
        sa.text("SELECT count(*) FROM prompt_version WHERE prompt_config_id = :config_id"),
        {"config_id": config_id},
    ).scalar_one()
    if version_count == 0:
        version_id = connection.execute(
            sa.text("""
                INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
                VALUES (:config_id, 1, :content, now())
                RETURNING id
            """),
            {"config_id": config_id, "content": content},
        ).scalar_one()
        if active_version_id is None:
            connection.execute(
                sa.text("""
                    UPDATE prompt_config
                    SET active_version_id = :version_id, updated_at = now()
                    WHERE id = :config_id
                """),
                {"version_id": version_id, "config_id": config_id},
            )


def _upgrade_persona(connection: sa.Connection) -> None:
    config_row = connection.execute(
        sa.text("SELECT id, active_version_id FROM prompt_config WHERE prompt_key = 'persona'"),
    ).one_or_none()
    if config_row is None:
        config_row = connection.execute(
            sa.text("""
                INSERT INTO prompt_config (prompt_key, description, updated_at)
                VALUES ('persona', :description, now())
                RETURNING id, active_version_id
            """),
            {"description": NEW_PERSONA_DESCRIPTION},
        ).one()
    config_id, active_version_id = config_row
    active_content = None
    if active_version_id is not None:
        active_content = connection.execute(
            sa.text("SELECT content FROM prompt_version WHERE id = :version_id"),
            {"version_id": active_version_id},
        ).scalar_one_or_none()

    # 保留全部历史版本供后台一键回滚，仅在当前生效文案不是本次新版本时追加 max(version_no) + 1 并激活。
    if active_content != NEW_PERSONA_SEED:
        last_version = connection.execute(
            sa.text("SELECT COALESCE(max(version_no), 0) FROM prompt_version WHERE prompt_config_id = :config_id"),
            {"config_id": config_id},
        ).scalar_one()
        new_version_id = connection.execute(
            sa.text("""
                INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
                VALUES (:config_id, :version_no, :content, now())
                RETURNING id
            """),
            {"config_id": config_id, "version_no": last_version + 1, "content": NEW_PERSONA_SEED},
        ).scalar_one()
        connection.execute(
            sa.text("""
                UPDATE prompt_config
                SET active_version_id = :version_id,
                    description = :description,
                    updated_at = now()
                WHERE id = :config_id
            """),
            {
                "version_id": new_version_id,
                "description": NEW_PERSONA_DESCRIPTION,
                "config_id": config_id,
            },
        )
    else:
        connection.execute(
            sa.text("""
                UPDATE prompt_config
                SET description = :description
                WHERE id = :config_id AND description = :old_description
            """),
            {
                "description": NEW_PERSONA_DESCRIPTION,
                "old_description": OLD_PERSONA_DESCRIPTION,
                "config_id": config_id,
            },
        )


def upgrade() -> None:
    connection = op.get_bind()
    _seed_new_slot(connection, "scope_policy", SCOPE_POLICY_DESCRIPTION, SCOPE_POLICY_SEED)
    _seed_new_slot(connection, "tool_routing", TOOL_ROUTING_DESCRIPTION, TOOL_ROUTING_SEED)
    _upgrade_persona(connection)


def downgrade() -> None:
    connection = op.get_bind()
    persona_row = connection.execute(
        sa.text("SELECT id, active_version_id FROM prompt_config WHERE prompt_key = 'persona'"),
    ).one_or_none()
    if persona_row is not None:
        config_id, active_version_id = persona_row
        latest = connection.execute(
            sa.text("""
                SELECT id, version_no, content
                FROM prompt_version
                WHERE prompt_config_id = :config_id
                ORDER BY version_no DESC
                LIMIT 1
            """),
            {"config_id": config_id},
        ).one_or_none()
        if latest is not None and latest.version_no > 1 and latest.content == NEW_PERSONA_SEED:
            previous_id = connection.execute(
                sa.text("""
                    SELECT id
                    FROM prompt_version
                    WHERE prompt_config_id = :config_id AND version_no < :version_no
                    ORDER BY version_no DESC
                    LIMIT 1
                """),
                {"config_id": config_id, "version_no": latest.version_no},
            ).scalar_one_or_none()
            if active_version_id == latest.id:
                connection.execute(
                    sa.text("""
                        UPDATE prompt_config
                        SET active_version_id = :previous_id, updated_at = now()
                        WHERE id = :config_id
                    """),
                    {"previous_id": previous_id, "config_id": config_id},
                )
            connection.execute(
                sa.text("DELETE FROM prompt_version WHERE id = :version_id"),
                {"version_id": latest.id},
            )
        connection.execute(
            sa.text("""
                UPDATE prompt_config
                SET description = :old_description
                WHERE id = :config_id AND description = :new_description
            """),
            {
                "old_description": OLD_PERSONA_DESCRIPTION,
                "new_description": NEW_PERSONA_DESCRIPTION,
                "config_id": config_id,
            },
        )

    connection.execute(
        sa.text("""
            DELETE FROM prompt_version
            WHERE prompt_config_id IN (
                SELECT id FROM prompt_config WHERE prompt_key IN ('scope_policy', 'tool_routing')
            )
        """)
    )
    connection.execute(
        sa.text("DELETE FROM prompt_config WHERE prompt_key IN ('scope_policy', 'tool_routing')")
    )
