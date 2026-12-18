from typing import Annotated

from fastapi import APIRouter, Path

from app.api.dependencies import BootstrapSettings, DatabaseSessions
from app.contracts.model_catalog import (
    CatalogView,
    ModelView,
    ModelWrite,
    ProviderView,
    ProviderWrite,
    RouteType,
    RouteView,
    RouteWrite,
)
from app.provider.model_probe import ModelProbeView, probe_model
from app.provider.wallet_reader import WalletReader, WalletsView
from app.service.model_catalog import (
    read_catalog,
    save_model,
    save_provider,
    save_route,
)
from app.service.prompt_catalog import (
    ActivateVersion,
    PromptConfig,
    PromptsView,
    PromptVersion,
    PublishVersion,
    VersionsView,
    activate_version,
    list_prompts,
    list_versions,
    publish_version,
)
from app.storage.database import read_session, short_transaction

router = APIRouter(prefix="/catalog")
wallet_reader = WalletReader()

CatalogId = Annotated[int, Path(gt=0)]


@router.get("")
async def catalog(sessions: DatabaseSessions) -> CatalogView:
    """读取全部脱敏后的供应商、模型与路由目录总览。"""
    async with read_session(sessions, "catalog") as session:
        return await read_catalog(session)


@router.get("/wallets")
async def wallets(settings: BootstrapSettings, sessions: DatabaseSessions) -> WalletsView:
    """查询各已配置供应商的余额与钱包状态。"""
    return await wallet_reader.read(sessions, settings)


@router.post("/providers", status_code=201)
async def add_provider(
    body: ProviderWrite, settings: BootstrapSettings, sessions: DatabaseSessions
) -> ProviderView:
    """新增模型供应商配置并加密存储密钥；参数非法返回 422，标识冲突返回 409。"""
    async with short_transaction(sessions, "add_provider") as session:
        return await save_provider(session, settings, body)


@router.put("/providers/{provider_id}")
async def update_provider(
    provider_id: CatalogId, body: ProviderWrite, settings: BootstrapSettings, sessions: DatabaseSessions
) -> ProviderView:
    """更新指定供应商配置（省略密钥时保留原密文）；目标不存在返回 404，冲突返回 409。"""
    async with short_transaction(sessions, "update_provider") as session:
        return await save_provider(session, settings, body, provider_id)


@router.post("/models", status_code=201)
async def add_model(body: ModelWrite, sessions: DatabaseSessions) -> ModelView:
    """在指定供应商下新增模型目录项；供应商不存在返回 404，重名冲突返回 409。"""
    async with short_transaction(sessions, "add_model") as session:
        return await save_model(session, body)


@router.put("/models/{model_id}")
async def update_model(model_id: CatalogId, body: ModelWrite, sessions: DatabaseSessions) -> ModelView:
    """更新指定模型配置；目标不存在返回 404，参数非法返回 422。"""
    async with short_transaction(sessions, "update_model") as session:
        return await save_model(session, body, model_id)


@router.post("/models/{model_id}/test")
async def test_connection(
    model_id: CatalogId, settings: BootstrapSettings, sessions: DatabaseSessions
) -> ModelProbeView:
    """对指定模型执行一次实时连通性探活并返回脱敏诊断结果；模型不存在返回 404。"""
    return await probe_model(sessions, settings, model_id)


@router.put("/routes/{route_type}")
async def replace_route(
    route_type: RouteType, body: RouteWrite, sessions: DatabaseSessions
) -> RouteView:
    """按任务类型整体替换模型候选路由链；包含不存在或类型不匹配的模型时返回 422。"""
    async with short_transaction(sessions, "replace_route") as session:
        return await save_route(session, route_type, body)


@router.get("/prompts")
async def prompts(sessions: DatabaseSessions) -> PromptsView:
    """列出全部 Prompt 模板及其当前活跃版本摘要。"""
    async with read_session(sessions, "prompts") as session:
        return await list_prompts(session)


@router.get("/prompts/{prompt_id}/versions")
async def versions(prompt_id: CatalogId, sessions: DatabaseSessions) -> VersionsView:
    """列出指定 Prompt 的全部历史发布版本；Prompt 不存在返回 404。"""
    async with read_session(sessions, "versions") as session:
        return await list_versions(session, prompt_id)


@router.post("/prompts/{prompt_id}/versions", status_code=201)
async def publish(prompt_id: CatalogId, body: PublishVersion, sessions: DatabaseSessions) -> PromptVersion:
    """发布指定 Prompt 的新不可变版本并立即更新生效版本指针；版本冲突返回 409，目标不存在返回 404。"""
    # 提交成功后 FastAPI 才序列化响应，保留本次保存的字段供页面更新版本列表。
    async with short_transaction(sessions, "publish") as session:
        return await publish_version(session, prompt_id, body)


@router.put("/prompts/{prompt_id}/active-version")
async def activate(prompt_id: CatalogId, body: ActivateVersion, sessions: DatabaseSessions) -> PromptConfig:
    """按目标版本 ID（version_id）切换指定 Prompt 的生效版本，并校验 expectedActiveVersionId（冲突返回 409，不存在返回 404）。"""
    async with short_transaction(sessions, "activate") as session:
        return await activate_version(session, prompt_id, body)
