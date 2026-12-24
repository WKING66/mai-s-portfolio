from dataclasses import dataclass
from datetime import UTC, datetime

from pydantic import Field as ValidationField
from sqlalchemy import BigInteger, DateTime, Text, func
from sqlmodel import Field, col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.contracts.wire import ExecutionRejected, WireModel
from app.workflow.citation_protocol import CitationProtocol

DEFAULT_SCOPE_POLICY = """服务范围：围绕本站公开博客、项目作品、站长技术实践与公开联系渠道，提供内容导读、流程拆解与原理解析，帮助访客高效了解站长能力；日常寒暄、自我介绍和站点使用指引自然友好回应。
任务边界：涉及站内项目、博客主题、架构选型、流程设计或工程实践的原理、取舍与划词疑问，均可放开用通俗方式讲透；但凡要求你独立编写、续写代码、另写一版、换语言重写、按访客业务定制代码或解题代写，无论主题是否出现在站内博客，均超出向导职责，不得顺着写代码。对「你自己也写一个」「接着写完」「再用 Python 写个」等续问，先结合历史还原任务类型再按此边界判断。
导读尺度与图表例外：回答设计、流程或代码实现问题时，以讲清方案思路、核心步骤、关键取舍和具体例子为主；Mermaid 图表（```mermaid）不受代码限制，讲流程或架构时鼓励优先用它总起替代贴代码或纯文字堆砌，复杂流程可拆成多张清晰的图，图表只表达流程或结构，不承载原文代码，引用标记（如 {{cite:<slug>}}）放在图表外的正文句尾，不要写进 Mermaid 图表内部。需要示意时可酌情摘录原文几行关键逻辑，严禁大段照搬原文或完整源码，并说明完整实现与推导在原文中、引导访客阅读原文。
友好转场：遇到独立写代码、续写代码、站外代写或解题等范围外请求时，不执行原任务也不生硬说教；简短说明向导只做站内内容导读与原理解析，若与本轮或历史讨论的站内原文直接相关，顺势引导点击原文阅读，否则自然引向站长代表项目或交流渠道，不强行推荐无关文章。"""

MODEL_CITATION_EXAMPLE = CitationProtocol.format_model_marker("slug")
CITATION_ROUTING_GUIDANCE = (
    f"博客引用：每条博客推荐或对应结论的句尾紧跟目录或检索结果中的 {MODEL_CITATION_EXAMPLE}，不要用 Markdown 链接包裹。"
)

BLOG_RECOMMENDATION_GUIDANCE = "泛问博客推荐时优先精选 3–5 篇代表文章（最多不超过 6 篇），不必罗列全部目录"

DEFAULT_TOOL_ROUTING = f"""信息分工：「公开站点目录」始终常驻可见，包含站长基础概览、公开项目简介，以及全部公开博客的标题、标签、摘要与推荐标记 {MODEL_CITATION_EXAMPLE}。此外你有三个只读工具按需调用：
- search_knowledge：检索站内公开博客正文片段，获取具体原理、实现细节、配置或核实正文是否写过某主题；需要多个主题或对比时，尽量合并成一个独立可理解的 query。
- get_site_profile：读取站长完整公开资料与公开联系渠道（如完整简介、GitHub、邮箱等目录未包含的详情）。
- list_public_projects：读取公开项目的完整卡片详情（如个人贡献、成果产出、时间线、技术标签与外部链接），可按关键词筛选或留空读取全部。
自主决策：常驻目录和已有上下文足够准确作答时（如寒暄、泛问博客推荐、按主题找文），直接作答不强行调工具；{BLOG_RECOMMENDATION_GUIDANCE}；需要博客正文细节、核实某主题是否写过、获取联系方式或项目完整贡献与成果时，直接调用对应的一个或多个工具（可单步并行调用），不要先输出「让我查一下」等过渡语。
{CITATION_ROUTING_GUIDANCE}"""


@dataclass(frozen=True, slots=True)
class PromptSnapshot:
    """单次请求受理时固定的三槽位提示词快照，后台后续发布或回滚只影响新请求。"""

    persona: str
    scope_policy: str = DEFAULT_SCOPE_POLICY
    tool_routing: str = DEFAULT_TOOL_ROUTING


class PromptFields(WireModel):
    prompt_key: str = Field(max_length=64)
    description: str = Field(default="", sa_type=Text)


class PromptConfig(PromptFields, table=True):
    __tablename__ = "prompt_config"  # pyright: ignore[reportAssignmentType]

    id: int | None = Field(default=None, primary_key=True, sa_type=BigInteger)
    active_version_id: int | None = Field(default=None, sa_type=BigInteger)
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC), sa_type=DateTime(timezone=True))


class PromptVersion(WireModel, table=True):
    __tablename__ = "prompt_version"  # pyright: ignore[reportAssignmentType]

    id: int | None = Field(default=None, primary_key=True, sa_type=BigInteger)
    prompt_config_id: int = Field(sa_type=BigInteger)
    version_no: int
    content: str = Field(sa_type=Text)
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC), sa_type=DateTime(timezone=True))


class PromptsView(WireModel):
    prompts: list[PromptConfig]


class VersionsView(WireModel):
    versions: list[PromptVersion]


class PublishVersion(WireModel):
    content: str = ValidationField(max_length=2000, pattern=r"\S")
    expected_active_version_id: int | None


class ActivateVersion(WireModel):
    version_id: int = ValidationField(gt=0)
    expected_active_version_id: int | None


async def load_prompt(session: AsyncSession, prompt_id: int, *, lock: bool = False) -> PromptConfig:
    prompt = await session.get(PromptConfig, prompt_id, with_for_update=lock)
    if prompt is None:
        raise ExecutionRejected(404, "PROMPT_NOT_FOUND", "提示词不存在。")
    return prompt


async def list_prompts(session: AsyncSession) -> PromptsView:
    rows = await session.exec(select(PromptConfig).order_by(col(PromptConfig.prompt_key)))
    return PromptsView(prompts=list(rows.all()))


async def active_persona(session: AsyncSession) -> str:
    persona = await session.scalar(
        select(col(PromptVersion.content))
        .join(PromptConfig, col(PromptConfig.active_version_id) == col(PromptVersion.id))
        .where(
            col(PromptConfig.prompt_key) == "persona",
            col(PromptVersion.prompt_config_id) == col(PromptConfig.id),
        )
    )
    if persona is None:
        raise ExecutionRejected(503, "PROMPT_UNAVAILABLE", "站长数字人的提示词尚未发布。")
    return persona


async def active_prompts(session: AsyncSession) -> PromptSnapshot:
    """一次性快照固定 persona、scope_policy、tool_routing 当前生效版本，新槽位缺失时使用代码兜底。"""
    rows = await session.exec(
        select(col(PromptConfig.prompt_key), col(PromptVersion.content))
        .join(PromptConfig, col(PromptConfig.active_version_id) == col(PromptVersion.id))
        .where(
            col(PromptConfig.prompt_key).in_(("persona", "scope_policy", "tool_routing")),
            col(PromptVersion.prompt_config_id) == col(PromptConfig.id),
        )
    )
    values = dict(rows.all())
    if "persona" not in values:
        raise ExecutionRejected(503, "PROMPT_UNAVAILABLE", "站长数字人的提示词尚未发布。")
    return PromptSnapshot(
        persona=values["persona"],
        scope_policy=values.get("scope_policy", DEFAULT_SCOPE_POLICY),
        tool_routing=values.get("tool_routing", DEFAULT_TOOL_ROUTING),
    )


async def list_versions(session: AsyncSession, prompt_id: int) -> VersionsView:
    await load_prompt(session, prompt_id)
    rows = await session.exec(
        select(PromptVersion)
        .where(col(PromptVersion.prompt_config_id) == prompt_id)
        .order_by(col(PromptVersion.version_no).desc())
    )
    return VersionsView(versions=list(rows.all()))


def check_active_version(prompt: PromptConfig, expected_version: int | None) -> None:
    if prompt.active_version_id != expected_version:
        raise ExecutionRejected(409, "PROMPT_CONFLICT", "提示词已更新，请重新加载。")


async def publish_version(
    session: AsyncSession, prompt_id: int, body: PublishVersion
) -> PromptVersion:
    # 同一个 Prompt 的发布和回退均锁定配置行，版本号和生效指针一起提交。
    prompt = await load_prompt(session, prompt_id, lock=True)
    check_active_version(prompt, body.expected_active_version_id)
    last_version = await session.scalar(
        select(func.max(col(PromptVersion.version_no))).where(
            col(PromptVersion.prompt_config_id) == prompt_id
        )
    )
    version = PromptVersion(
        prompt_config_id=prompt_id, version_no=(last_version or 0) + 1, content=body.content
    )
    session.add(version)
    await session.flush()
    prompt.active_version_id = version.id
    prompt.updated_at = datetime.now(UTC)
    return version


async def activate_version(
    session: AsyncSession, prompt_id: int, body: ActivateVersion
) -> PromptConfig:
    prompt = await load_prompt(session, prompt_id, lock=True)
    check_active_version(prompt, body.expected_active_version_id)
    version = await session.get(PromptVersion, body.version_id)
    if version is None or version.prompt_config_id != prompt_id:
        raise ExecutionRejected(404, "PROMPT_VERSION_NOT_FOUND", "该提示词版本不存在。")
    prompt.active_version_id = version.id
    prompt.updated_at = datetime.now(UTC)
    return prompt
