import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Path
from pydantic import BaseModel

from app.api.dependencies import BootstrapSettings, DatabaseSessions
from app.api.routes import prompts
from app.gateway.public import (
    WALLET_READ_TIMEOUT,
    CatalogView,
    ModelProbeView,
    ModelView,
    ModelWrite,
    ProviderView,
    ProviderWrite,
    RouteType,
    RouteView,
    RouteWrite,
    WalletReader,
    WalletsView,
    delete_model,
    delete_provider,
    load_probe_target,
    load_wallet_providers,
    probe_provider,
    read_catalog,
    save_model,
    save_provider,
    save_route,
)
from app.storage.database import read_session, short_transaction

router = APIRouter(prefix="/catalog")
wallet_reader = WalletReader()

CatalogId = Annotated[int, Path(gt=0)]


class CatalogDeletion(BaseModel):
    id: int
    deleted: Literal[True] = True


@router.get("")
async def catalog(sessions: DatabaseSessions) -> CatalogView:
    """读取全部脱敏后的供应商、模型与路由目录总览。"""
    async with read_session(sessions, "catalog") as session:
        return await read_catalog(session)


@router.get("/wallets")
async def wallets(settings: BootstrapSettings, sessions: DatabaseSessions) -> WalletsView:
    """查询各已配置供应商的余额与钱包状态。"""
    deadline = asyncio.get_running_loop().time() + WALLET_READ_TIMEOUT
    generation = wallet_reader.begin_snapshot()
    async with read_session(sessions, "wallet_config", seconds=WALLET_READ_TIMEOUT) as session:
        providers = await load_wallet_providers(session)
    # DB 归还连接后才开始供应商请求，两阶段共享总预算以便 Spring 及时收到响应。
    return await wallet_reader.read_providers(
        providers, settings.config_encryption_key, deadline=deadline, snapshot_generation=generation,
    )


@router.post("/providers", status_code=201)
async def add_provider(
    body: ProviderWrite, settings: BootstrapSettings, sessions: DatabaseSessions
) -> ProviderView:
    """新增模型供应商配置并加密存储密钥；参数非法返回 422，标识冲突返回 409。"""
    async with short_transaction(sessions, "add_provider") as session:
        return await save_provider(session, settings.config_encryption_key, body)


@router.put("/providers/{provider_id}")
async def update_provider(
    provider_id: CatalogId, body: ProviderWrite, settings: BootstrapSettings, sessions: DatabaseSessions
) -> ProviderView:
    """更新指定供应商配置（省略密钥时保留原密文）；目标不存在返回 404，冲突返回 409。"""
    async with short_transaction(sessions, "update_provider") as session:
        return await save_provider(session, settings.config_encryption_key, body, provider_id)


@router.delete("/providers/{provider_id}")
async def remove_provider(provider_id: CatalogId, sessions: DatabaseSessions) -> CatalogDeletion:
    """删除空供应商；仍有模型配置返回 409，不存在返回 404。"""
    async with short_transaction(sessions, "delete_provider") as session:
        await delete_provider(session, provider_id)
    wallet_reader.invalidate_provider(provider_id)
    return CatalogDeletion(id=provider_id)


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


@router.delete("/models/{model_id}")
async def remove_model(model_id: CatalogId, sessions: DatabaseSessions) -> CatalogDeletion:
    """删除未被执行链引用的模型；仍被引用返回 409，不存在返回 404。"""
    async with short_transaction(sessions, "delete_model") as session:
        await delete_model(session, model_id)
    return CatalogDeletion(id=model_id)


@router.post("/models/{model_id}/test")
async def test_connection(
    model_id: CatalogId, settings: BootstrapSettings, sessions: DatabaseSessions
) -> ModelProbeView:
    """对指定模型执行一次实时连通性探活并返回脱敏诊断结果；模型不存在返回 404。"""
    async with read_session(sessions, "probe_config") as session:
        target = await load_probe_target(session, settings.config_encryption_key, model_id)
    if isinstance(target, ModelProbeView):
        return target
    # 探测只持有快照，供应商慢响应期间无需占用数据库池。
    return await probe_provider(target)


@router.put("/routes/{route_type}")
async def replace_route(
    route_type: RouteType, body: RouteWrite, sessions: DatabaseSessions
) -> RouteView:
    """按任务类型整体替换模型候选路由链；包含不存在或类型不匹配的模型时返回 422。"""
    async with short_transaction(sessions, "replace_route") as session:
        return await save_route(session, route_type, body)


# Prompt 管理沿用目录前缀和上层站间鉴权，后台调用路径保持一致。
router.include_router(prompts.router)
