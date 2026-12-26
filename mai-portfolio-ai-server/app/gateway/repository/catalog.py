from collections.abc import Sequence
from datetime import UTC, datetime
from types import MappingProxyType
from typing import Any

from cryptography.fernet import InvalidToken
from httpx import URL
from pydantic import SecretStr
from sqlalchemy import delete, func
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from ..contracts import (
    ApiProtocol,
    Candidate,
    ChatParameters,
    EmbeddingParameters,
    GatewayError,
    GatewayErrorReason,
    ModelProbeView,
    ModelType,
    ProbeTarget,
    RouteType,
    WalletProvider,
)
from ..crypto import decrypt_provider_key, encrypt_provider_key
from ..provider_http import validate_provider_url
from .catalog_models import (
    CatalogView,
    ModelConfig,
    ModelProvider,
    ModelRoute,
    ModelView,
    ModelWrite,
    ProviderView,
    ProviderWrite,
    RouteView,
    RouteWrite,
)


async def lock_catalog(session: AsyncSession) -> None:
    # 目录写入和执行链替换共用事务锁，引用校验与保存、删除在同一事务完成。
    await session.scalar(select(func.pg_advisory_xact_lock(317341, 3)))


def provider_view(provider: ModelProvider) -> ProviderView:
    return ProviderView.model_validate(
        provider.model_dump(by_alias=False, exclude={"updated_at"}),
        update={"key_configured": provider.api_key is not None},
    )


def model_view(model: ModelConfig) -> ModelView:
    parameters = (
        ChatParameters.model_validate(model.config)
        if model.model_type == ModelType.CHAT
        else EmbeddingParameters.model_validate(model.config)
    )
    return ModelView.model_validate(
        model.model_dump(by_alias=False, exclude={"updated_at", "config"}),
        update={"config": parameters},
    )


async def read_catalog(session: AsyncSession) -> CatalogView:
    providers = (await session.exec(select(ModelProvider).order_by(col(ModelProvider.id)))).all()
    models = (await session.exec(select(ModelConfig).order_by(col(ModelConfig.id)))).all()
    members = (
        await session.exec(
            select(ModelRoute)
            .where(col(ModelRoute.is_removed).is_(False))
            .order_by(col(ModelRoute.position))
        )
    ).all()
    return CatalogView(
        providers=[provider_view(provider) for provider in providers],
        models=[model_view(model) for model in models],
        routes=[
            RouteView(
                type=route_type,
                model_ids=[member.model_config_id for member in members if member.type == route_type],
            )
            for route_type in RouteType
        ],
    )


def check_revision(expected: int | None, current: int) -> None:
    if expected != current:
        raise GatewayError(GatewayErrorReason.CONFIG_REVISION_CONFLICT)


async def flush_catalog(session: AsyncSession) -> None:
    try:
        await session.flush()
    except IntegrityError as error:
        raise GatewayError(GatewayErrorReason.CATALOG_CONFLICT) from error


async def save_provider(
    session: AsyncSession, encryption_key: SecretStr, body: ProviderWrite, provider_id: int | None = None
) -> ProviderView:
    await lock_catalog(session)
    fields = body.model_dump(by_alias=False, exclude={"api_key", "expected_revision"})
    if provider_id is None:
        provider = ModelProvider.model_validate(fields)
        session.add(provider)
    else:
        provider = await session.get(ModelProvider, provider_id)
        if provider is None:
            raise GatewayError(GatewayErrorReason.PROVIDER_NOT_FOUND)
        check_revision(body.expected_revision, provider.revision)
        # 原密钥只允许继续发往原来源，管理员换地址时需明确提交该来源的密钥。
        if provider.api_key and body.api_key is None:
            old_url = validate_provider_url(provider.base_url)
            if old_url.host != URL(body.base_url).host:
                raise GatewayError(GatewayErrorReason.PROVIDER_DOMAIN_KEY_REQUIRED)
        provider.sqlmodel_update(fields)
        provider.revision += 1
        provider.updated_at = datetime.now(UTC)
    if body.api_key is not None:
        provider.api_key = encrypt_provider_key(encryption_key, body.api_key)
    await flush_catalog(session)
    return provider_view(provider)


async def delete_provider(session: AsyncSession, provider_id: int) -> None:
    await lock_catalog(session)
    provider = await session.get(ModelProvider, provider_id)
    if provider is None:
        raise GatewayError(GatewayErrorReason.PROVIDER_NOT_FOUND)
    # 草稿和停用模型也属于供应商，必须先显式删除。
    count = await session.scalar(
        select(func.count()).select_from(ModelConfig).where(col(ModelConfig.model_provider_id) == provider_id)
    )
    if count:
        raise GatewayError(GatewayErrorReason.PROVIDER_HAS_MODELS, model_count=count)
    await session.delete(provider)


async def delete_model(session: AsyncSession, model_id: int) -> None:
    await lock_catalog(session)
    model = await session.get(ModelConfig, model_id)
    if model is None:
        raise GatewayError(GatewayErrorReason.MODEL_NOT_FOUND)
    member = col(ModelRoute.model_config_id) == model_id
    types = await session.exec(
        select(ModelRoute.type).where(member, col(ModelRoute.is_removed).is_(False))
        .order_by(col(ModelRoute.type))
    )
    route_types = tuple(RouteType(route_type) for route_type in types)
    if route_types:
        raise GatewayError(GatewayErrorReason.MODEL_IN_ROUTE, route_types=route_types)
    # 已移出的成员记录仅用于重新加入，随模型清理以免留下悬空引用。
    await session.exec(delete(ModelRoute).where(member, col(ModelRoute.is_removed).is_(True)))
    await session.delete(model)


def check_embedding_chain(models: list[ModelConfig]) -> None:
    if not models:
        return
    main = models[0]
    dimensions = EmbeddingParameters.model_validate(main.config).dimensions
    if dimensions is None or any(
        model.model_key != main.model_key
        or EmbeddingParameters.model_validate(model.config).dimensions != dimensions
        for model in models
    ):
        raise GatewayError(GatewayErrorReason.EMBEDDING_ROUTE_MISMATCH)


async def route_models(session: AsyncSession, route_type: RouteType) -> list[ModelConfig]:
    result = await session.exec(
        select(ModelConfig)
        .join(ModelRoute, col(ModelRoute.model_config_id) == col(ModelConfig.id))
        .where(col(ModelRoute.type) == route_type, col(ModelRoute.is_removed).is_(False))
        .order_by(col(ModelRoute.position))
    )
    return list(result.all())


async def load_candidates(
    session: AsyncSession, encryption_key: SecretStr, route_type: RouteType
) -> list[Candidate]:
    result = await session.exec(
        select(ModelConfig, ModelProvider)
        .join(ModelRoute, col(ModelRoute.model_config_id) == col(ModelConfig.id))
        .join(ModelProvider, col(ModelProvider.id) == col(ModelConfig.model_provider_id))
        .where(
            col(ModelRoute.type) == route_type,
            col(ModelRoute.is_removed).is_(False),
            col(ModelConfig.is_active).is_(True),
            col(ModelProvider.api_key).is_not(None),
        )
        .order_by(col(ModelRoute.position))
    )
    candidates = []
    for model, provider in result.all():
        assert model.id is not None and provider.api_key is not None
        candidates.append(Candidate(
            model_id=model.id,
            model_revision=model.revision,
            provider_revision=provider.revision,
            model_key=model.model_key,
            base_url=provider.base_url,
            api_key=decrypt_provider_key(encryption_key, provider.api_key),
            config=model.config.copy(),
        ))
    return candidates


async def load_probe_target(
    session: AsyncSession, encryption_key: SecretStr, model_id: int,
) -> ProbeTarget | ModelProbeView:
    model = await session.get(ModelConfig, model_id)
    if model is None:
        raise GatewayError(GatewayErrorReason.MODEL_NOT_FOUND)
    provider = await session.get(ModelProvider, model.model_provider_id)
    if provider is None or provider.api_key is None:
        return ModelProbeView(ok=False, code="PROVIDER_KEY_REQUIRED")
    try:
        api_key = decrypt_provider_key(encryption_key, provider.api_key)
    except (ValueError, InvalidToken):
        return ModelProbeView(ok=False, code="PROVIDER_KEY_UNAVAILABLE")
    # 复制标量配置，探测时无需再访问事务内的 ORM 对象。
    return ProbeTarget(
        model.model_type, model.model_key, provider.base_url, api_key,
        MappingProxyType(model.config.copy()),
    )


async def load_wallet_providers(session: AsyncSession) -> list[WalletProvider]:
    rows = await session.exec(select(ModelProvider).order_by(col(ModelProvider.id)))
    return [
        WalletProvider(row.id, row.provider_code, row.wallet_key, row.base_url, row.api_key, row.revision)
        for row in rows.all() if row.id is not None
    ]


async def member_chains(
    session: AsyncSession, model_id: int, body: ModelWrite, provider: ModelProvider,
) -> dict[RouteType, list[ModelConfig]]:
    chains = {}
    for route_type in RouteType:
        chain = await route_models(session, route_type)
        if any(candidate.id == model_id for candidate in chain):
            chains[route_type] = chain
    for route_type in chains:
        if not body.is_active or body.model_type != route_type.model_type:
            raise GatewayError(GatewayErrorReason.MODEL_IN_ROUTE)
        if provider.api_key is None:
            raise GatewayError(GatewayErrorReason.ROUTE_PROVIDER_KEY_REQUIRED)
    return chains


def model_fields(body: ModelWrite, current: ModelConfig | None = None) -> dict[str, Any]:
    fields = body.model_dump(by_alias=False, exclude={"expected_revision", "config"})
    config = body.config.model_dump(by_alias=False, exclude_none=True)
    # 旧管理页省略思考开关时沿用已保存的值，显式 null 恢复默认，false 留在 JSONB。
    if (
        current is not None
        and isinstance(body.config, ChatParameters)
        and "enable_think" not in body.config.model_fields_set
        and "enable_think" in current.config
    ):
        config["enable_think"] = current.config["enable_think"]
    fields["config"] = config
    return fields


async def save_model(
    session: AsyncSession, body: ModelWrite, model_id: int | None = None
) -> ModelView:
    await lock_catalog(session)
    provider = await session.get(ModelProvider, body.model_provider_id)
    if provider is None:
        raise GatewayError(GatewayErrorReason.PROVIDER_NOT_FOUND)
    if model_id is None:
        model = ModelConfig.model_validate(model_fields(body))
        session.add(model)
    else:
        model = await session.get(ModelConfig, model_id)
        if model is None:
            raise GatewayError(GatewayErrorReason.MODEL_NOT_FOUND)
        check_revision(body.expected_revision, model.revision)
        chains = await member_chains(session, model_id, body, provider)
        model.sqlmodel_update(model_fields(body, model))
        model.revision += 1
        model.updated_at = datetime.now(UTC)
        if RouteType.EMBEDDING in chains:
            # 查询与更新共享 identity map，链校验会看到刚写入的维度和模型 ID。
            check_embedding_chain(chains[RouteType.EMBEDDING])
    await flush_catalog(session)
    return model_view(model)


async def validated_route_models(
    session: AsyncSession, route_type: RouteType, model_ids: list[int],
) -> list[ModelConfig]:
    if not model_ids:
        return []
    result = await session.exec(
        select(ModelConfig, ModelProvider)
        .join(ModelProvider, col(ModelProvider.id) == col(ModelConfig.model_provider_id))
        .where(col(ModelConfig.id).in_(model_ids))
    )
    by_id = {model.id: (model, provider) for model, provider in result.all()}
    if len(by_id) != len(model_ids):
        raise GatewayError(GatewayErrorReason.ROUTE_MEMBER_NOT_FOUND)
    ordered = [by_id[model_id] for model_id in model_ids]
    if any(model.model_type != route_type.model_type for model, _ in ordered):
        raise GatewayError(GatewayErrorReason.ROUTE_TYPE_MISMATCH)
    if any(
        provider.api_key is None or provider.api_protocol != ApiProtocol.OPENAI_COMPATIBLE
        for _, provider in ordered
    ):
        raise GatewayError(GatewayErrorReason.PROVIDER_NOT_READY)
    models = [model for model, _ in ordered]
    if route_type is RouteType.EMBEDDING:
        check_embedding_chain(models)
    return models


async def replace_members(
    session: AsyncSession, route_type: RouteType, members: Sequence[ModelRoute],
    model_ids: list[int], models: list[ModelConfig],
) -> None:
    # 先释放旧顺位，再设置新顺位。两步处在同一事务，交换位置不会撞到部分唯一索引。
    existing = {member.model_config_id: member for member in members}
    for member in members:
        member.is_removed = True
    await session.flush()
    for position, (model_id, model) in enumerate(zip(model_ids, models, strict=True), start=1):
        if not model.is_active:
            model.is_active = True
            model.revision += 1
            model.updated_at = datetime.now(UTC)
        member = existing.get(model_id)
        if member is None:
            session.add(ModelRoute(type=route_type, model_config_id=model_id, position=position))
        else:
            member.is_removed = False
            member.position = position
    await session.flush()


async def save_route(session: AsyncSession, route_type: RouteType, body: RouteWrite) -> RouteView:
    await lock_catalog(session)
    members = (
        await session.exec(
            select(ModelRoute)
            .where(col(ModelRoute.type) == route_type)
            .order_by(col(ModelRoute.position))
        )
    ).all()
    if [member.model_config_id for member in members if not member.is_removed] != body.expected_model_ids:
        raise GatewayError(GatewayErrorReason.ROUTE_REVISION_CONFLICT)
    models = await validated_route_models(session, route_type, body.model_ids)
    await replace_members(session, route_type, members, body.model_ids, models)
    return RouteView(type=route_type, model_ids=body.model_ids)
