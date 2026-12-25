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
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.config import Settings
from app.gateway.public import ModelRoute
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


def test_provider_deletion_serializes_with_child_creation() -> None:
    async def check() -> None:
        async with catalog_client() as (client, _):
            provider_id = await add_provider(client)
            provider_path = f"providers/{provider_id}"
            deleted, added = await asyncio.gather(
                client.delete(provider_path), client.post("models", json=model_body(provider_id)),
            )
            if added.status_code == 201:
                assert deleted.status_code == 409
                assert deleted.json()["code"] == "PROVIDER_HAS_MODELS"
                assert deleted.json()["modelCount"] == 1
                assert (await client.delete(f"models/{added.json()['id']}")).status_code == 200
                assert (await client.delete(provider_path)).status_code == 200
            else:
                assert deleted.status_code == 200
                assert added.status_code == 404
                assert added.json()["code"] == "PROVIDER_NOT_FOUND"

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)


def test_model_deletion_serializes_with_route_replacement() -> None:
    async def check() -> None:
        async with catalog_client() as (client, _):
            provider_id = await add_provider(client)
            model_id = await add_model(client, provider_id)
            model_path = f"models/{model_id}"
            catalog = await client.get("http://test/internal/v1/settings/catalog")
            assert catalog.status_code == 200
            original = next(route["modelIds"] for route in catalog.json()["routes"] if route["type"] == 1)
            # 临时只选新模型，避免测试库原有候选的密钥影响路由校验。
            deleted, replaced = await asyncio.gather(
                client.delete(model_path),
                client.put("routes/1", json={"expectedModelIds": original, "modelIds": [model_id]}),
            )
            if replaced.status_code == 200:
                restored = await client.put("routes/1", json={"expectedModelIds": [model_id], "modelIds": original})
                assert restored.status_code == 200, restored.text
                assert deleted.status_code == 409
                assert deleted.json()["routeTypes"] == [1]
                assert (await client.delete(model_path)).status_code == 200
            else:
                assert deleted.status_code == 200
                assert replaced.status_code == 422
                assert replaced.json()["code"] == "MODEL_NOT_FOUND"
            assert (await client.delete(f"providers/{provider_id}")).status_code == 200

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)
