import asyncio
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from pydantic import PostgresDsn, SecretStr
from sqlmodel import col, delete, select, update
from sqlmodel.ext.asyncio.session import AsyncSession

from app.config import Settings
from app.gateway.public import ModelConfig, ModelProvider, ModelRoute, RouteType
from app.main import create_app
from app.storage.database import Sessions, create_database

DATABASE = os.getenv("AI_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DATABASE, reason="Requires isolated migrated PostgreSQL.")


@asynccontextmanager
async def catalog_client() -> AsyncIterator[tuple[httpx.AsyncClient, Sessions]]:
    assert DATABASE
    settings = Settings(
        ai_database_url=PostgresDsn(DATABASE), ai_db_schema="site_guide_test",
        ai_server_token=SecretStr("d" * 32),
        config_encryption_key=SecretStr(Fernet.generate_key().decode()),
    )
    engine = create_database(DATABASE, settings.ai_db_schema)
    try:
        app = create_app(settings)
        sessions = Sessions(engine, class_=AsyncSession)
        app.state.sessions = sessions
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test/internal/v1/settings/catalog/",
            headers={"Authorization": f"Bearer {settings.ai_server_token.get_secret_value()}"},
        ) as client:
            yield client, sessions
    finally:
        await engine.dispose()


async def add_provider(client: httpx.AsyncClient) -> int:
    response = await client.post("providers", json={
        "providerCode": f"deletion-{uuid4().hex}", "title": f"Deletion {uuid4().hex}",
        "apiProtocol": 1, "baseUrl": "https://provider.example/v1", "apiKey": "test-placeholder",
    })
    assert response.status_code == 201, response.text
    return response.json()["id"]


def model_body(provider_id: int) -> dict:
    return {
        "modelProviderId": provider_id, "modelKey": "deletion-chat",
        "modelNickname": "Deletion chat", "modelType": 1, "config": {},
    }


async def add_model(client: httpx.AsyncClient, provider_id: int) -> int:
    response = await client.post("models", json=model_body(provider_id))
    assert response.status_code == 201, response.text
    return response.json()["id"]


@pytest.mark.parametrize("route_types", [[], [1], [2], [1, 2]])
def test_catalog_deletion_preserves_references_and_cleans_removed_members(route_types: list[int]) -> None:
    async def check() -> None:
        async with catalog_client() as (client, sessions):
            provider_id = await add_provider(client)
            model_id = await add_model(client, provider_id)
            provider_path, model_path = f"providers/{provider_id}", f"models/{model_id}"
            async with sessions.begin() as session:
                # 直接准备双链历史数据，验证删除检查所有引用，无论模型当前能力。
                for route_type in (1, 2):
                    session.add(ModelRoute(
                        type=route_type, model_config_id=model_id, position=10000,
                        is_removed=route_type not in route_types,
                    ))
            try:
                unauthenticated = await client.delete(model_path, headers={"Authorization": ""})
                assert unauthenticated.status_code == 401
                blocked = await client.delete(provider_path)
                assert blocked.status_code == 409
                assert blocked.json()["code"] == "PROVIDER_HAS_MODELS"
                assert blocked.json()["modelCount"] == 1

                if route_types:
                    blocked = await client.delete(model_path)
                    assert blocked.status_code == 409
                    assert blocked.json()["code"] == "MODEL_IN_ROUTE"
                    assert blocked.json()["routeTypes"] == route_types
                    async with sessions.begin() as session:
                        members = await session.exec(
                            select(ModelRoute).where(col(ModelRoute.model_config_id) == model_id)
                        )
                        assert sorted(member.type for member in members if not member.is_removed) == route_types
            finally:
                # 模拟执行链已移出模型，保留被软移除的成员用于验证删除清理。
                async with sessions.begin() as session:
                    members = await session.exec(
                        select(ModelRoute).where(col(ModelRoute.model_config_id) == model_id)
                    )
                    for member in members:
                        member.is_removed = True
                deleted = await client.delete(model_path)
                removed_provider = await client.delete(provider_path)

            assert deleted.status_code == removed_provider.status_code == 200
            assert deleted.json() == {"id": model_id, "deleted": True}
            assert removed_provider.json() == {"id": provider_id, "deleted": True}
            async with sessions() as session:
                routes = await session.exec(select(ModelRoute).where(col(ModelRoute.model_config_id) == model_id))
                assert routes.all() == []
            for path, code in [(model_path, "MODEL_NOT_FOUND"), (provider_path, "PROVIDER_NOT_FOUND")]:
                missing = await client.delete(path)
                assert missing.status_code == 404
                assert missing.json()["code"] == code

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)


async def remove_fixture_provider(
    session: AsyncSession, provider_id: int, original_members: list[int] | None = None,
) -> None:
    models = select(ModelConfig.id).where(col(ModelConfig.model_provider_id) == provider_id)
    fixture_routes = await session.exec(delete(ModelRoute).where(col(ModelRoute.model_config_id).in_(models)))
    if fixture_routes.rowcount and original_members:
        # 替换只软移除原成员，顺位仍在。先删除临时成员释放顺位，再还原原记录。
        await session.exec(update(ModelRoute).where(col(ModelRoute.id).in_(original_members)).values(is_removed=False))
    # 直接按供应商清理，覆盖请求提交成功但用例未收到回执的情况。
    await session.exec(delete(ModelConfig).where(col(ModelConfig.model_provider_id) == provider_id))
    await session.exec(delete(ModelProvider).where(col(ModelProvider.id) == provider_id))


def test_provider_deletion_serializes_with_child_creation() -> None:
    async def check() -> None:
        async with catalog_client() as (client, sessions):
            provider_id = await add_provider(client)
            try:
                # 任一请求异常时也等任务结束，避免清理后仍有后台写入。
                async with asyncio.TaskGroup() as tasks:
                    deletion = tasks.create_task(client.delete(f"providers/{provider_id}"))
                    creation = tasks.create_task(client.post("models", json=model_body(provider_id)))
                deleted, added = deletion.result(), creation.result()
                if added.status_code == 201:
                    assert deleted.status_code == 409
                    assert deleted.json()["code"] == "PROVIDER_HAS_MODELS"
                    assert deleted.json()["modelCount"] == 1
                else:
                    assert deleted.status_code == 200
                    assert added.status_code == 404
                    assert added.json()["code"] == "PROVIDER_NOT_FOUND"
            finally:
                async with sessions.begin() as session:
                    await remove_fixture_provider(session, provider_id)

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)


def test_model_deletion_serializes_with_route_replacement() -> None:
    async def check() -> None:
        async with catalog_client() as (client, sessions):
            provider_id = await add_provider(client)
            original_members: list[int] = []
            try:
                model_id = await add_model(client, provider_id)
                async with sessions() as session:
                    result = await session.exec(
                        select(ModelRoute)
                        .where(col(ModelRoute.type) == RouteType.CHAT_REPLY, col(ModelRoute.is_removed).is_(False))
                        .order_by(col(ModelRoute.position))
                    )
                    members = result.all()
                    original_members = [member.id for member in members if member.id is not None]
                    original_models = [member.model_config_id for member in members]

                # 原候选可能缺密钥，只把临时模型提交给路由校验。
                async with asyncio.TaskGroup() as tasks:
                    deletion = tasks.create_task(client.delete(f"models/{model_id}"))
                    replacement = tasks.create_task(client.put(
                        "routes/1", json={"expectedModelIds": original_models, "modelIds": [model_id]},
                    ))
                deleted, replaced = deletion.result(), replacement.result()
                if replaced.status_code == 200:
                    assert deleted.status_code == 409
                    assert deleted.json()["code"] == "MODEL_IN_ROUTE"
                    assert deleted.json()["routeTypes"] == [1]
                else:
                    assert deleted.status_code == 200
                    assert replaced.status_code == 422
                    assert replaced.json()["code"] == "MODEL_NOT_FOUND"
            finally:
                async with sessions.begin() as session:
                    await remove_fixture_provider(session, provider_id, original_members)

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)
