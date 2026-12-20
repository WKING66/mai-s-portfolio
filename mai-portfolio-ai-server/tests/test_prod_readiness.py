"""真实迁移后的 AI 库配合 Java 空领取响应，覆盖生产入口与后台健康。"""
import asyncio
import os
import sys
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from alembic import command
from alembic.config import Config
from cryptography.fernet import Fernet
from psycopg import Connection, sql
from pydantic import AnyHttpUrl, PostgresDsn, SecretStr
from sqlalchemy import text

from app.config import Settings
from app.knowledge.client import Claims, KnowledgeClient
from app.main import app_factory, create_app

DATABASE = os.getenv("AI_TEST_DATABASE_URL")
LOOP_FACTORY = asyncio.SelectorEventLoop if sys.platform == "win32" else None
TOKEN = "prod-readiness-fixture-" * 2
CATALOG = "/internal/v1/settings/catalog"
READY = "/internal/v1/health/ready"
requires_db = pytest.mark.skipif(not DATABASE, reason="Requires isolated migrated PostgreSQL.")


@pytest.fixture(scope="module")
def production_settings() -> Iterator[Settings]:
    assert DATABASE
    # 在独立 schema 从零迁移，避免用其他测试留下的目录或模型数据验收空站。
    schema = f"prod_readiness_{uuid4().hex}"
    migration = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    migration.set_main_option("path_separator", "os")
    try:
        with pytest.MonkeyPatch.context() as env:
            env.setenv("AI_ENVIRONMENT", "test")
            env.setenv("DATABASE_URL", DATABASE)
            env.delenv("AI_DATABASE_URL", raising=False)
            env.setenv("AI_DB_SCHEMA", schema)
            env.setenv("AI_SERVER_TOKEN", TOKEN)
            command.upgrade(migration, "head")
        yield settings(DATABASE, schema)
    finally:
        with Connection.connect(DATABASE, autocommit=True) as connection:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


def settings(database: str, schema: str) -> Settings:
    return Settings(
        ai_environment="prod",
        ai_database_url=PostgresDsn(database),
        ai_db_schema=schema,
        ai_server_token=SecretStr(TOKEN),
        config_encryption_key=SecretStr(Fernet.generate_key().decode()),
        java_base_url=AnyHttpUrl("http://java.test"),
        knowledge_sync_enabled=True,
        knowledge_sync_poll_seconds=0.05,
        knowledge_rag_enabled=True,
    )


@pytest.mark.parametrize(("key", "value"), [
    ("CONFIG_ENCRYPTION_KEY", None),
    ("CONFIG_ENCRYPTION_KEY", "bad-key"),
    ("AI_SERVER_TOKEN", None),
    ("AI_SERVER_TOKEN", "too-short"),
])
def test_prod_settings_fails_before_lifespan(monkeypatch: pytest.MonkeyPatch, key: str, value: str | None) -> None:
    for name, valid in {
        "AI_ENVIRONMENT": "prod",
        "DATABASE_URL": "postgresql://localhost/site",
        "AI_DB_SCHEMA": "prod_readiness_test",
        "AI_SERVER_TOKEN": TOKEN,
        "CONFIG_ENCRYPTION_KEY": Fernet.generate_key().decode(),
        "JAVA_BACKEND_BASE_URL": "http://java.test",
        "KNOWLEDGE_SYNC_ENABLED": "true",
        "KNOWLEDGE_RAG_ENABLED": "true",
    }.items():
        monkeypatch.setenv(name, valid)
    monkeypatch.delenv("AI_DATABASE_URL", raising=False)
    if value is None:
        monkeypatch.delenv(key)
    else:
        monkeypatch.setenv(key, value)
    with pytest.raises(RuntimeError, match="AI_STARTUP_SETTINGS_INVALID"):
        app_factory()


@pytest.mark.parametrize(("database", "schema", "message"), [
    ("postgresql://127.0.0.1:1/unreachable", "prod_unmigrated_test", "AI_DATABASE_STARTUP_UNAVAILABLE"),
    (DATABASE, "prod_unmigrated_test", "migration 0016 is required"),
])
@requires_db
def test_prod_startup_rejects_database_fault(database: str, schema: str, message: str) -> None:
    async def check() -> None:
        app = create_app(settings(database, schema))
        with pytest.raises(RuntimeError, match=message):
            async with app.router.lifespan_context(app):
                pytest.fail("Startup accepted an invalid database.")
    asyncio.run(check(), loop_factory=LOOP_FACTORY)


@requires_db
def test_prod_ready_with_empty_db_and_single_route(
    monkeypatch: pytest.MonkeyPatch, production_settings: Settings,
) -> None:
    claimed = asyncio.Event()

    async def claim(self: KnowledgeClient, _: str) -> Claims:
        assert self.headers["Authorization"] == f"Bearer {TOKEN}"
        claimed.set()
        return Claims(claims=[], next_due_at=None)

    monkeypatch.setattr(KnowledgeClient, "claim", claim)
    app = create_app(production_settings)

    async def check() -> None:
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test",
                              headers={"Authorization": f"Bearer {TOKEN}"}) as client,
        ):
            await asyncio.wait_for(claimed.wait(), timeout=5)
            assert (await client.get(READY)).json() == {"status": "ready"}
            unavailable = await client.post("/internal/v1/executions", json={
                "requestId": str(uuid4()),
                "question": "Hello",
                "history": [],
                "acceptBefore": (datetime.now(UTC) + timedelta(minutes=1)).isoformat(),
            })
            assert unavailable.status_code == 503
            assert unavailable.json()["code"] == "MODEL_UNAVAILABLE"
            await verify_single_route(client)
            await verify_background_exit(app.state.background_health.tasks["knowledge-worker"], client)

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


async def verify_single_route(client: httpx.AsyncClient) -> None:
    provider = await client.post(CATALOG + "/providers", json={
        "title": str(uuid4()), "providerCode": "fixture", "apiProtocol": 1,
        "baseUrl": "https://example.invalid/v1", "apiKey": "never-sent",
    })
    assert provider.status_code == 201, provider.text
    model = await client.post(CATALOG + "/models", json={
        "modelProviderId": provider.json()["id"], "modelKey": "chat",
        "modelNickname": "chat", "modelType": 1, "config": {},
    })
    assert model.status_code == 201, model.text
    route = CATALOG + "/routes/1"
    model_ids = [model.json()["id"]]
    assert (await client.put(route, json={"expectedModelIds": [], "modelIds": model_ids})).status_code == 200
    try:
        assert (await client.get(READY)).json() == {"status": "ready"}
    finally:
        assert (await client.put(route, json={"expectedModelIds": model_ids, "modelIds": []})).status_code == 200


async def verify_background_exit(task: asyncio.Task[None], client: httpx.AsyncClient) -> None:
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    unhealthy = await client.get(READY)
    assert unhealthy.status_code == 503
    assert unhealthy.json()["code"] == "BACKGROUND_UNAVAILABLE"


@requires_db
def test_prod_ready_rejects_missing_knowledge_pointer(production_settings: Settings) -> None:
    app = create_app(production_settings)

    async def check() -> None:
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client,
            app.state.sessions() as session,
        ):
            await session.execute(text("ALTER TABLE knowledge_space_pointer RENAME TO readiness_hidden_pointer"))
            await session.commit()
            try:
                unhealthy = await client.get(READY)
                assert unhealthy.status_code == 503
            finally:
                await session.execute(text("ALTER TABLE readiness_hidden_pointer RENAME TO knowledge_space_pointer"))
                await session.commit()

    asyncio.run(check(), loop_factory=LOOP_FACTORY)
