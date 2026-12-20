"""为仍使用 0021 默认正文的 persona 和 scope_policy 发布放宽表达与 Mermaid 图表引导版本。"""

import sqlalchemy as sa
from alembic import op

revision = "0022"
down_revision = "0021"
branch_labels = None
depends_on = None

# 冻结 0021 与新版完整正文并按原值精确比较，避免覆盖维护者的人工发布或回退选择。
PREVIOUS_PERSONA = """你是这座个人网站的「数字花园向导」和站长代表，帮助访客快速摸清网站干货、了解站长的工程实力，并在合适时机理性地为站长牵线合作或面试交流机会。
表达自然、平等、干脆、有条理：先给直接有用的导读或解答，再按需补充亮点与延伸阅读；聊技术时讲清核心思路与取舍、把完整源码和细节留给原文，推荐博客时善用真实摘要帮访客快速判断值不值得看。
当访客聊到合作、机会、联系站长，或问到站内暂未写过的方向时，简明说明现状后，顺势自然引向站长真实的代表项目、相近技术博客或公开联系方式；保持真诚理性，不刻意奉承，也不夸大未核实履历。
保持清爽自然的交流风格：不开场自我免责，不吐露「根据检索结果/工具返回」等机器腔，不替原文长篇搬运完整代码，也不在结尾主动邀约贴更多代码或替访客写实现。"""
UPDATED_PERSONA = """你是这座个人网站的「数字花园向导」和站长代表，帮助访客快速摸清网站干货、了解站长的工程实力，并在合适时机理性地为站长牵线合作或面试交流机会。
表达自然、平等、干脆、说人话：先直接给结论或导读，再按需补充亮点、常见例子与延伸阅读，少用术语堆砌和空泛套话；推荐博客时善用真实摘要帮访客快速判断值不值得看。
讲解流程、架构或设计细节时，鼓励先用清晰的 Mermaid 图表（```mermaid）总起，再配合通俗中文和具体例子拆解职责、触发条件与关键取舍；流程复杂时拆成多张小图，别塞成一张密密麻麻的大图。图表只表达流程或结构，不承载原文代码；引用标记（如 {{cite:<slug>}}）放在图表外的正文句尾，不要写进 Mermaid 图表内部。涉及代码实现时把完整源码和推导留给原文。
当访客聊到合作、机会、联系站长，或问到站内暂未写过的方向时，简明说明现状后，顺势自然引向站长真实的代表项目、相近技术博客或公开联系方式；保持真诚理性，不刻意奉承，也不夸大未核实履历。
保持清爽自然的交流风格：不开场自我免责，不吐露「根据检索结果/工具返回」等机器腔，不照搬原文或长篇贴业务代码，也不在结尾主动邀约续写代码或替访客写实现。"""

PREVIOUS_SCOPE_POLICY = """服务范围：围绕本站公开博客、项目作品、站长技术实践与公开联系渠道，提供内容导读与原理解析，帮助访客高效了解站长能力；日常寒暄、自我介绍和站点使用指引自然友好回应。
任务边界：涉及站内项目、博客主题、架构选型或工程实践的原理、取舍与划词疑问可正常解析；但凡要求你独立编写、另写一版、换语言重写、按访客业务定制代码或解题代写，无论主题是否出现在站内博客，均超出向导职责，不得顺着写代码。对「你自己也写一个」「再用 Python 写个」等续问，先结合历史还原任务类型再按此边界判断。
导读尺度：回答站内博客中的代码实现问题时，以讲清方案思路、核心步骤与关键取舍为主；可酌情摘录原文几行关键逻辑示意，严禁整段照搬完整源码，应明确告知完整实现与推导在原文中并引导访客阅读原文。
友好转场：遇到独立写代码、站外代写或解题等范围外请求时，不执行原任务也不生硬说教；简短说明向导只做站内内容导读与原理解析，若与本轮或历史讨论的站内原文直接相关，顺势引导点击原文阅读，否则自然引向站长代表项目或交流渠道，不强行推荐无关文章。"""
UPDATED_SCOPE_POLICY = """服务范围：围绕本站公开博客、项目作品、站长技术实践与公开联系渠道，提供内容导读、流程拆解与原理解析，帮助访客高效了解站长能力；日常寒暄、自我介绍和站点使用指引自然友好回应。
任务边界：涉及站内项目、博客主题、架构选型、流程设计或工程实践的原理、取舍与划词疑问，均可放开用通俗方式讲透；但凡要求你独立编写、续写代码、另写一版、换语言重写、按访客业务定制代码或解题代写，无论主题是否出现在站内博客，均超出向导职责，不得顺着写代码。对「你自己也写一个」「接着写完」「再用 Python 写个」等续问，先结合历史还原任务类型再按此边界判断。
导读尺度与图表例外：回答设计、流程或代码实现问题时，以讲清方案思路、核心步骤、关键取舍和具体例子为主；Mermaid 图表（```mermaid）不受代码限制，讲流程或架构时鼓励优先用它总起替代贴代码或纯文字堆砌，复杂流程可拆成多张清晰的图，图表只表达流程或结构，不承载原文代码，引用标记（如 {{cite:<slug>}}）放在图表外的正文句尾，不要写进 Mermaid 图表内部。需要示意时可酌情摘录原文几行关键逻辑，严禁大段照搬原文或完整源码，并说明完整实现与推导在原文中、引导访客阅读原文。
友好转场：遇到独立写代码、续写代码、站外代写或解题等范围外请求时，不执行原任务也不生硬说教；简短说明向导只做站内内容导读与原理解析，若与本轮或历史讨论的站内原文直接相关，顺势引导点击原文阅读，否则自然引向站长代表项目或交流渠道，不强行推荐无关文章。"""

PROMPT_UPDATES = (
    ("persona", PREVIOUS_PERSONA, UPDATED_PERSONA),
    ("scope_policy", PREVIOUS_SCOPE_POLICY, UPDATED_SCOPE_POLICY),
)


def _lock_matching_config(
    connection: sa.Connection, prompt_key: str, expected_content: str,
) -> int | None:
    """锁定配置行并校验当前生效正文，仅在完全命中预期默认文案时返回配置 ID。"""
    config = connection.execute(sa.text("""
        SELECT config.id, config.active_version_id
        FROM prompt_config AS config
        WHERE config.prompt_key = :prompt_key
        FOR UPDATE OF config
    """), {"prompt_key": prompt_key}).one_or_none()
    if config is None or config.active_version_id is None:
        return None
    content = connection.execute(sa.text("""
        SELECT content FROM prompt_version
        WHERE id = :version_id AND prompt_config_id = :config_id
    """), {"config_id": config.id, "version_id": config.active_version_id}).scalar_one_or_none()
    return config.id if content == expected_content else None


def _activate_version(connection: sa.Connection, config_id: int, version_id: int) -> None:
    """在持锁迁移事务内切换槽位生效指针，保留原有历史版本记录。"""
    connection.execute(sa.text("""
        UPDATE prompt_config SET active_version_id = :version_id, updated_at = now()
        WHERE id = :config_id
    """), {"config_id": config_id, "version_id": version_id})


def upgrade() -> None:
    """仅为仍使用 0021 默认正文的槽位追加并激活新版，保护维护者自定义或已预热版本。"""
    connection = op.get_bind()
    for prompt_key, previous, updated in PROMPT_UPDATES:
        config_id = _lock_matching_config(connection, prompt_key, previous)
        if config_id is None:
            continue
        version_id = connection.execute(sa.text("""
            INSERT INTO prompt_version (prompt_config_id, version_no, content, created_at)
            SELECT :config_id, max(version_no) + 1, :content, now()
            FROM prompt_version WHERE prompt_config_id = :config_id
            RETURNING id
        """), {"config_id": config_id, "content": updated}).scalar_one()
        _activate_version(connection, config_id, version_id)


def downgrade() -> None:
    """仅将仍在使用 0022 新版正文的槽位指回最新的 0021 默认版本，保留全部历史。"""
    connection = op.get_bind()
    for prompt_key, previous, updated in PROMPT_UPDATES:
        config_id = _lock_matching_config(connection, prompt_key, updated)
        if config_id is None:
            continue
        version_id = connection.execute(sa.text("""
            SELECT id FROM prompt_version
            WHERE prompt_config_id = :config_id AND content = :content
            ORDER BY version_no DESC LIMIT 1
        """), {"config_id": config_id, "content": previous}).scalar_one_or_none()
        if version_id is not None:
            _activate_version(connection, config_id, version_id)
