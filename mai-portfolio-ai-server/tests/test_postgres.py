import asyncio
import json
import os
import sys
from base64 import urlsafe_b64encode
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import httpx
import pytest
from chat_provider import chat_sse, search_frames
from cryptography.fernet import Fernet
from fastapi import FastAPI
from langchain_core.messages import BaseMessage
from pydantic import AnyHttpUrl, PostgresDsn, SecretStr
from sqlalchemy import delete
from sqlalchemy import update as update_rows
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.api.routes import model_catalog as catalog_routes
from app.api.routes.model_catalog import router as catalog_router
from app.chat_timing import ChatTiming
from app.config import Settings
from app.contracts.execution_diagnostics import FinishReason
from app.contracts.progress import Progress
from app.contracts.wire import ExecutionRejected
from app.gateway import model_probe, wallet_reader
from app.gateway.public import Candidate, ModelConfig, ModelProvider, WalletReader
from app.knowledge.client import KnowledgeClient, SiteCatalog, SourceVersion
from app.knowledge.rag import KnowledgeRag, RetrievalResult, VerifiedEvidence
from app.knowledge.store import Evidence
from app.main import create_app
from app.service.execution import (
    Execution,
    ExecutionCode,
    Executions,
    SubmitExecution,
    lock_submission,
)
from app.service.model_access import ModelRouting
from app.storage.database import Sessions, create_database
from app.workflow.chat_graph import ChatState, ConfiguredChat

V2_HEADER = "\uE000v2\uE000"
REF1 = "\uE000r1\uE000"
REF2 = "\uE000r2\uE000"


TEST_DATABASE = os.getenv("AI_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(
    not TEST_DATABASE, reason="Requires isolated migrated PostgreSQL."
)


@pytest.mark.parametrize("prefix", ["/catalog", "/internal/v1/settings/catalog"])
def test_prompt_routes_preserve_paths_and_authentication(prefix: str) -> None:
    assert TEST_DATABASE
    settings = Settings(
        ai_database_url=PostgresDsn(TEST_DATABASE), ai_db_schema="site_guide_test",
        ai_server_token=SecretStr("p" * 32),
    )

    async def check() -> None:
        engine = create_database(str(settings.ai_database_url), settings.ai_db_schema)
        try:
            async with engine.connect() as connection, connection.begin() as transaction:
                # 生产 handler 照常提交各次写入，外层事务负责还原种子提示词。
                app = create_app(settings) if prefix.startswith("/internal") else FastAPI()
                if prefix == "/catalog":
                    app.include_router(catalog_router)
                app.state.sessions = Sessions(
                    connection, class_=AsyncSession, join_transaction_mode="create_savepoint",
                )
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app), base_url="http://test",
                ) as client:
                    await check_prompt_endpoints(client, prefix, settings.ai_server_token)
                await transaction.rollback()
        finally:
            await engine.dispose()

    asyncio.run(check())


async def check_prompt_endpoints(client: httpx.AsyncClient, prefix: str, token: SecretStr) -> None:
    if prefix.startswith("/internal"):
        assert (await client.get(f"{prefix}/prompts")).status_code == 401
        client.headers["Authorization"] = f"Bearer {token.get_secret_value()}"
    response = await client.get(f"{prefix}/prompts")
    assert response.status_code == 200
    prompt = next(item for item in response.json()["prompts"] if item["promptKey"] == "persona")
    active = prompt["activeVersionId"]
    path = f'{prefix}/prompts/{prompt["id"]}'
    response = await client.get(f"{path}/versions")
    assert response.status_code == 200
    versions = response.json()["versions"]
    assert active in {version["id"] for version in versions}
    response = await client.post(
        f"{path}/versions", json={"content": "Prompt route fixture", "expectedActiveVersionId": active},
    )
    assert response.status_code == 201
    new_version = response.json()
    assert new_version["versionNo"] == versions[0]["versionNo"] + 1
    assert new_version["content"] == "Prompt route fixture"
    response = await client.put(
        f"{path}/active-version",
        json={"versionId": active, "expectedActiveVersionId": new_version["id"]},
    )
    assert response.status_code == 200
    assert response.json()["activeVersionId"] == active


@pytest.mark.parametrize(("key_state", "expected"), [
    ("configured", {"ok": True, "code": None, "dimensions": 2}),
    ("missing", {"ok": False, "code": "PROVIDER_KEY_REQUIRED", "dimensions": None}),
    ("invalid", {"ok": False, "code": "PROVIDER_KEY_UNAVAILABLE", "dimensions": None}),
])
def test_probe_releases_connection_before_provider_http(
    key_state: str, expected: dict, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def check(client: httpx.AsyncClient, engine, provider: ModelProvider, model: ModelConfig) -> None:
        calls = []

        def respond(request: httpx.Request) -> httpx.Response:
            assert engine.sync_engine.pool.checkedout() == 0
            assert request.url.path == "/v1/embeddings"
            payload = json.loads(request.content)
            assert payload["model"] == model.model_key and payload["dimensions"] == 2
            assert request.headers["Authorization"] == "Bearer connection-release-fixture"
            calls.append(request)
            return httpx.Response(200, json={
                "data": [{"index": 0, "embedding": [0.25, 0.75]}], "model": model.model_key,
            })

        monkeypatch.setattr(
            model_probe, "provider_http_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        response = await client.post(f"/catalog/models/{model.id}/test")
        assert response.status_code == 200
        assert response.json() == expected
        assert len(calls) == int(key_state == "configured")

    asyncio.run(with_catalog_provider(check, key_state=key_state))


def test_wallet_database_time_counts_against_network_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check(client: httpx.AsyncClient, engine, provider: ModelProvider, model: ModelConfig) -> None:
        original_load = catalog_routes.load_wallet_providers
        reader = WalletReader()
        budget = 0.7
        delay = 0.2
        loop = asyncio.get_running_loop()
        read_started = 0.0
        issued = []
        cancelled = asyncio.Event()

        async def slow_load(session: AsyncSession):
            nonlocal read_started
            read_started = loop.time()
            providers = await original_load(session)
            assert engine.sync_engine.pool.checkedout() == 1
            await asyncio.sleep(delay)
            return providers

        original_read = reader.read_providers

        async def verify_deadline(providers, key, *, deadline, snapshot_generation):
            assert 0 < deadline - loop.time() <= budget - delay
            assert deadline <= read_started + budget
            return await original_read(
                providers, key, deadline=deadline, snapshot_generation=snapshot_generation,
            )

        async def respond(request: httpx.Request) -> httpx.Response:
            assert engine.sync_engine.pool.checkedout() == 0
            assert request.url.path == "/user/balance"
            assert request.headers["Authorization"] == "Bearer connection-release-fixture"
            issued.append(request)
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        monkeypatch.setattr(catalog_routes, "WALLET_READ_TIMEOUT", budget)
        monkeypatch.setattr(catalog_routes, "load_wallet_providers", slow_load)
        monkeypatch.setattr(catalog_routes, "wallet_reader", reader)
        monkeypatch.setattr(reader, "read_providers", verify_deadline)
        monkeypatch.setattr(
            wallet_reader, "provider_http_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        response = await client.get("/catalog/wallets")
        assert response.status_code == 200
        wallet = next(item for item in response.json()["wallets"] if provider.id in item["providerIds"])
        assert wallet["status"] == "unavailable" and wallet["balances"] == []
        assert len(issued) == 1 and cancelled.is_set()

        # 读配置阶段用尽预算时仍走数据库错误响应，供应商请求计数不增加。
        monkeypatch.setattr(catalog_routes, "WALLET_READ_TIMEOUT", delay / 2)
        response = await client.get("/catalog/wallets")
        assert response.status_code == 503
        assert response.json()["code"] == "DEPENDENCY_UNAVAILABLE"
        assert len(issued) == 1

    asyncio.run(with_catalog_provider(check))


async def with_catalog_provider(check: Callable[..., Awaitable[None]], *, key_state: str = "configured") -> None:
    assert TEST_DATABASE
    engine = create_database(TEST_DATABASE, os.getenv("AI_TEST_DB_SCHEMA", "site_guide_test"))
    sessions = Sessions(engine, class_=AsyncSession, expire_on_commit=False)
    encryption_key = Fernet.generate_key()
    cipher = Fernet(encryption_key)
    credentials = {
        "configured": cipher.encrypt(b"connection-release-fixture").decode(),
        "missing": None,
        "invalid": "damaged",
    }
    settings = Settings(
        ai_database_url=PostgresDsn(TEST_DATABASE), ai_server_token=SecretStr("p" * 32),
        config_encryption_key=SecretStr(encryption_key.decode("utf-8")),
    )
    # 单独的已提交目录项允许在 HTTP 入口观察引擎连接池是否已经归还事务连接。
    provider = ModelProvider(
        title=uuid4().hex, provider_code="release-fixture", base_url="https://api.deepseek.com/v1",
        api_protocol=1, api_key=credentials[key_state],
    )
    try:
        async with sessions.begin() as session:
            session.add(provider)
            await session.flush()
            assert provider.id is not None
            model = ModelConfig(
                model_provider_id=provider.id, model_type=2, model_key="probe-fixture",
                model_nickname="Probe fixture", config={"dimensions": 2},
            )
            session.add(model)
        app = create_app(settings)
        app.include_router(catalog_router)
        app.state.sessions = sessions
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test",
            ) as client:
                await check(client, engine, provider, model)
        finally:
            async with sessions.begin() as session:
                await session.delete(model)
                await session.flush()
                await session.delete(provider)
    finally:
        await engine.dispose()


def citation_evidence() -> list[VerifiedEvidence]:
    return [
        VerifiedEvidence(
            Evidence(SourceVersion(source_type=1, source_id=source_id, change_seq=1), 0, "正文"),
            f"文档 {source_id}", slug,
        )
        for source_id, slug in ((11, "z-first"), (12, "a-second"))
    ]


class ScriptedChat(ConfiguredChat):
    def __init__(self, http: httpx.AsyncClient, chunks: Callable[[], AsyncGenerator[str]]) -> None:
        super().__init__(ModelRouting(http), [])
        self.chunks = chunks

    async def stream(
        self, state: ChatState, *, on_progress: Callable[[Progress], None] | None = None,
        timing: ChatTiming | None = None,
    ) -> AsyncGenerator[str]:
        self.diagnostics.start(1, 0)
        async for text in self.chunks():
            self.diagnostics.observe(bool(text.strip()))
            yield text
        self.diagnostics.end(FinishReason.COMPLETED)


class CitedScriptedChat(ConfiguredChat):
    def __init__(self, http: httpx.AsyncClient, chunks: Callable[[], AsyncGenerator[str]]) -> None:
        knowledge = Mock(spec=KnowledgeRag)
        knowledge.client = Mock(site_catalog=AsyncMock(return_value=SiteCatalog(blogs=[], projects=[], profile=None)))
        knowledge.search.return_value = RetrievalResult("found", tuple(citation_evidence()))
        candidate = Candidate(1, 0, 0, "fixture", "https://example.test/v1", SecretStr("fixture"), {})
        super().__init__(ModelRouting(http), [candidate], knowledge=knowledge)
        self.chunks = chunks

    async def generate_answer(
        self, messages: list[BaseMessage], *, on_thinking: Callable[[], None] | None,
        timing: ChatTiming | None, after_routing: bool,
    ) -> AsyncGenerator[str]:
        self.diagnostics.start(1, 0)
        async for text in self.chunks():
            self.diagnostics.observe(bool(text.strip()))
            yield text
        self.diagnostics.end(FinishReason.COMPLETED)


@pytest.mark.parametrize("exit_path", [
    "complete", "no-citations", "failure", "failure-no-citations", "stop", "stop-no-citations",
    "shutdown", "deadline", "race",
])
def test_execution_commits_first_chunk_batches_and_flushes_tail(
    exit_path: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert TEST_DATABASE
    database_url = TEST_DATABASE
    if exit_path != "deadline":
        monkeypatch.setattr("app.service.execution.BODY_FLUSH_INTERVAL", 10.0)
    if exit_path == "shutdown":
        monkeypatch.setattr("app.service.execution.SHUTDOWN_GRACE", 0.8)

    async def check() -> None:
        engine = create_database(database_url, os.getenv("AI_TEST_DB_SCHEMA", "site_guide_test"))
        sessions = Sessions(engine, class_=AsyncSession)
        reached_first, reached_partial, reached_threshold, reached_tail = (
            asyncio.Event() for _ in range(4)
        )
        release_first, release_partial, release_threshold, release_tail = (
            asyncio.Event() for _ in range(4)
        )
        request_id = uuid4()
        no_citations = exit_path.endswith("no-citations")
        first = V2_HEADER + ("首 `items[2]`" if no_citations else f"首😀 {REF1}。")
        first_from_model = "首 `items[2]`" if no_citations else "首😀 {{cite:a-second}}。"
        threshold = "a" if no_citations else f"a 后文{REF2}。"
        partial = "你" * 85  # 255 字节，追加一个 ASCII 字节时触发阈值。

        async def chunks() -> AsyncGenerator[str]:
            yield ""
            yield first_from_model
            reached_first.set()
            await release_first.wait()
            yield partial
            reached_partial.set()
            await release_partial.wait()
            yield "a" if no_citations else "a 后文{{cite:z-first}}。"
            reached_threshold.set()
            await release_threshold.wait()
            yield "尾{{cite:truncated"
            reached_tail.set()
            await release_tail.wait()
            if exit_path.startswith("failure"):
                raise ExecutionRejected(503, "MODEL_STREAM_INTERRUPTED", "fixture")

        try:
            provider = httpx.MockTransport(lambda _: chat_sse(
                ({"reasoning_content": "private"}, None), *search_frames('{"query":"正文"}'),
            ))
            async with httpx.AsyncClient(transport=provider) as http:
                chat = CitedScriptedChat(http, chunks)

                async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                    return chat, ""

                service = Executions(sessions, configure, concurrency=1, queue_limit=0)
                request = SubmitExecution(
                    request_id=request_id, question="Hello", history=[],
                    accept_before=datetime.now(UTC) + timedelta(minutes=1),
                )
                async with asyncio.timeout(8):
                    snapshot = await service.submit(request)
                    assert snapshot.sources == []
                    execution_id = int(snapshot.execution_id)
                    try:
                        await reached_first.wait()
                        active_snapshot = await service.get(execution_id)
                        assert active_snapshot.text == first
                        active_sources = [] if no_citations else ["a-second"]
                        assert active_snapshot.sources == active_sources
                        assert active_snapshot.public_progress == Progress.stage("tool")
                        if exit_path == "complete":
                            async with aclosing(service.events(snapshot)) as events:
                                assert (await anext(events))[0] == "snapshot"
                                for kind in ("queued", "thinking", "tool"):
                                    event, progress = await anext(events)
                                    assert event == "progress" and isinstance(progress, Progress)
                                    assert progress.kind == kind
                                event, payload = await anext(events)
                                assert event == "sources"
                                assert payload.model_dump() == {"sources": active_sources}
                                event, payload = await anext(events)
                                assert event == "delta"
                                assert payload.model_dump() == {"offset": 0, "text": first}
                            async with aclosing(service.events(active_snapshot)) as events:
                                event, payload = await anext(events)
                                assert event == "snapshot"
                                assert payload.model_dump()["sources"] == active_sources
                        async with sessions() as session:
                            active = (await session.exec(select(Execution).where(col(Execution.id) == execution_id))).one()
                            assert active.is_body_committed is True
                            assert active.finish_reason is None and active.attempts is None
                        release_first.set()
                        await reached_partial.wait()
                        if exit_path == "deadline":
                            # 上游停在事件门，定时刷库不依赖下一块到达。
                            async with asyncio.timeout(3):
                                while (await service.get(execution_id)).text == first:
                                    await asyncio.sleep(0.01)
                            assert (await service.get(execution_id)).text == first + partial
                            async with aclosing(service.events(active_snapshot)) as subscriber:
                                assert (await anext(subscriber))[0] == "snapshot"
                                kind, delta = await anext(subscriber)
                                assert kind == "delta" and delta.offset == 13 and delta.text == partial
                            assert not reached_threshold.is_set()
                        else:
                            assert (await service.get(execution_id)).text == first
                        release_partial.set()
                        await reached_threshold.wait()
                        if exit_path != "deadline":
                            threshold_snapshot = await service.get(execution_id)
                            assert threshold_snapshot.text == first + partial + threshold
                            assert threshold_snapshot.sources == ([] if no_citations else ["a-second", "z-first"])
                        release_threshold.set()
                        await reached_tail.wait()
                        if exit_path.startswith("stop"):
                            stopped = await service.stop(execution_id)
                            assert stopped.status == "interrupted"
                        elif exit_path == "shutdown":
                            await service.close()
                        elif exit_path == "race":
                            worker = service.tasks[execution_id]
                            stopper = asyncio.create_task(service.stop(execution_id))
                            release_tail.set()
                            await stopper
                            await asyncio.gather(worker, return_exceptions=True)
                        else:
                            release_tail.set()
                            await service.tasks[execution_id]
                        terminal = await service.get(execution_id)
                        assert chat.final_text is None
                        assert terminal.text == first + partial + threshold + "尾"
                        assert terminal.sources == ([] if no_citations else ["a-second", "z-first"])
                        observed = [event async for event in service.events(active_snapshot)]
                        assert observed[0] == ("snapshot", active_snapshot)
                        assert observed[-1] == ("terminal", terminal)
                        assert [kind for kind, _ in observed] == [
                            "snapshot", *([] if no_citations else ["sources"]), "delta", "terminal",
                        ]
                        assert observed[-2][1].text == partial + threshold + "尾"
                        if exit_path.startswith("failure"):
                            assert terminal.status == "failed"
                            assert terminal.error is not None
                            assert terminal.error.code == "MODEL_STREAM_INTERRUPTED"
                        elif exit_path.startswith("stop") or exit_path == "shutdown":
                            assert terminal.status == "interrupted"
                        elif exit_path == "race":
                            assert terminal.status in ("completed", "interrupted")
                        else:
                            assert terminal.status == "completed"
                        async with sessions() as session:
                            row = (await session.exec(select(Execution).where(col(Execution.id) == execution_id))).one()
                        assert (row.text, row.sources) == (terminal.text, terminal.sources)
                        assert row.is_body_committed is True
                        expected_reason = {
                            "failure": FinishReason.STREAM_INTERRUPTED,
                            "failure-no-citations": FinishReason.STREAM_INTERRUPTED,
                            "stop": FinishReason.USER_STOPPED,
                            "stop-no-citations": FinishReason.USER_STOPPED,
                            "shutdown": FinishReason.WORKER_LOST,
                        }.get(exit_path, FinishReason.COMPLETED)
                        if exit_path == "race" and terminal.status == "interrupted":
                            expected_reason = FinishReason.USER_STOPPED
                        assert row.finish_reason == expected_reason
                        assert row.worker_id is None and row.lease_expires_at is None
                        if exit_path.startswith("stop") or exit_path == "shutdown":
                            assert row.attempts is not None and row.attempts[-1]["outcome"] == 13
                        assert await service.stop(execution_id) == terminal
                    finally:
                        await service.close()
        finally:
            async with sessions.begin() as session:
                await session.exec(delete(Execution).where(col(Execution.request_id) == request_id))
            await engine.dispose()

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)


@pytest.mark.parametrize(("persisted_text", "recovered_text"), [
    ("partial answer [2]", "partial answer [1]"),
    (V2_HEADER + f"partial answer [1]{REF2}\uE000r99\uE000", V2_HEADER + f"partial answer [1]{REF1}"),
])
def test_request_lookup_waits_for_acceptance_and_recovers_orphan(
    persisted_text: str, recovered_text: str,
) -> None:
    database_url = TEST_DATABASE
    assert database_url

    async def check() -> None:
        engine = create_database(database_url, os.getenv("AI_TEST_DB_SCHEMA", "site_guide_test"))
        sessions = Sessions(engine, class_=AsyncSession)
        async def no_configuration(_: AsyncSession) -> None:
            return None

        service = Executions(sessions, no_configuration, concurrency=1, queue_limit=0)
        request_id = uuid4()
        pending_request_id = uuid4()
        try:
            async with sessions.begin() as session:
                await lock_submission(session, request_id)
                lookup = asyncio.create_task(service.get_by_request(request_id))
                # 并发负查必须等受理事务结束，不能在未提交时报告不存在。
                done, _ = await asyncio.wait({lookup}, timeout=0.1)
                assert not done
                execution = Execution(
                    request_id=request_id,
                    status=ExecutionCode.RUNNING,
                    text=persisted_text,
                    sources=["unused", "used"],
                    input_hash="fixture",
                    worker_id=uuid4(),
                    lease_expires_at=datetime.now(UTC) - timedelta(seconds=1),
                )
                session.add(execution)
                await session.flush()
                execution_id = execution.id
            snapshot = await asyncio.wait_for(lookup, timeout=3)
            assert snapshot.execution_id == str(execution_id)
            assert snapshot.status == "interrupted"
            assert snapshot.text == recovered_text
            assert snapshot.sources == ["used"]
            async with sessions() as session:
                orphan = (await session.exec(select(Execution).where(col(Execution.id) == execution_id))).one()
                assert orphan.finish_reason == FinishReason.WORKER_LOST
                assert orphan.attempts is None
            # 新受理暂时占有锁时，读取终态快照仍能立即返回。
            async with service.submissions:
                visible = await asyncio.wait_for(service.get(execution_id), timeout=3)
                assert visible.status == "interrupted" and visible.text == recovered_text
            async with sessions.begin() as session:
                await session.exec(
                    update_rows(Execution)
                    .where(col(Execution.id) == execution_id)
                    .values(
                        status=ExecutionCode.COMPLETED, finish_reason=FinishReason.COMPLETED,
                        is_body_committed=True, attempts=[],
                        finished_at=datetime.now(UTC) - timedelta(days=2),
                    )
                )
            await service.expire_answers()
            expired = await service.get_by_request(request_id)
            assert expired.execution_id == str(execution_id)
            assert expired.text == ""
            assert expired.status == "completed"
            assert expired.error is not None
            assert expired.error.code == "EXECUTION_TEXT_EXPIRED"
            async with sessions() as session:
                expired_row = (await session.exec(select(Execution).where(col(Execution.id) == execution_id))).one()
                assert expired_row.finish_reason == FinishReason.COMPLETED
                assert expired_row.is_body_committed is True and expired_row.attempts == []
            # 无本地任务的活租约不能被其他实例停止。
            async with sessions.begin() as session:
                pending = Execution(
                    request_id=pending_request_id, status=ExecutionCode.ACCEPTED, input_hash="fixture",
                    worker_id=uuid4(), lease_expires_at=datetime.now(UTC) + timedelta(seconds=60),
                )
                session.add(pending)
                await session.flush()
                pending_id = pending.id
            assert pending_id is not None
            with pytest.raises(ExecutionRejected) as rejected:
                await service.stop(pending_id)
            assert rejected.value.status == 503
            async with sessions() as session:
                stopped = (await session.exec(select(Execution).where(col(Execution.id) == pending_id))).one()
                assert stopped.finish_reason is None and stopped.status == ExecutionCode.ACCEPTED
                assert stopped.is_body_committed is False and stopped.attempts is None
            async with sessions.begin() as session:
                await session.exec(
                    update_rows(Execution).where(col(Execution.id) == pending_id)
                    .values(lease_expires_at=datetime.now(UTC) - timedelta(seconds=1))
                )
            orphan_stop = await service.stop(pending_id)
            assert orphan_stop.status == "interrupted" and orphan_stop.error.code == "WORKER_LOST"
        finally:
            async with sessions.begin() as session:
                await session.exec(
                    delete(Execution).where(col(Execution.request_id).in_((request_id, pending_request_id)))
                )
            await engine.dispose()

    asyncio.run(
        check(),
        loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None,
    )


@pytest.mark.parametrize(("persisted_text", "recovered_text"), [
    ("No footnotes", "No footnotes"),
    (V2_HEADER + "No footnotes [1]\uE000r2\uE000", V2_HEADER + "No footnotes [1]"),
])
def test_orphan_sweep_drops_uncited_candidates(
    persisted_text: str, recovered_text: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert TEST_DATABASE
    database_url = TEST_DATABASE
    monkeypatch.setattr("app.service.execution.SWEEP_INTERVAL", 0.01)

    async def check() -> None:
        engine = create_database(database_url, os.getenv("AI_TEST_DB_SCHEMA", "site_guide_test"))
        sessions = Sessions(engine, class_=AsyncSession)
        request_id = uuid4()

        async def no_configuration(_: AsyncSession) -> None:
            return None

        service = Executions(sessions, no_configuration, concurrency=1, queue_limit=0)
        try:
            async with sessions.begin() as session:
                row = Execution(
                    request_id=request_id, status=ExecutionCode.RUNNING, input_hash="fixture",
                    text=persisted_text, sources=["unused"], worker_id=uuid4(),
                    lease_expires_at=datetime.now(UTC) - timedelta(seconds=1),
                )
                session.add(row)
                await session.flush()
                execution_id = row.id
            assert execution_id is not None
            sweep = asyncio.create_task(service.sweep_expired())
            try:
                async with asyncio.timeout(3):
                    # 直接读取数据库，避免查询接口自行恢复而绕过扫描验证。
                    while True:
                        async with sessions() as session:
                            recovered = await session.get_one(Execution, execution_id)
                        if recovered.status == ExecutionCode.INTERRUPTED:
                            break
                        await asyncio.sleep(0.01)
                assert recovered.text == recovered_text
                assert recovered.sources == []
            finally:
                sweep.cancel()
                await asyncio.gather(sweep, return_exceptions=True)
        finally:
            async with sessions.begin() as session:
                await session.exec(delete(Execution).where(col(Execution.request_id) == request_id))
            await engine.dispose()

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)


def test_execution_routes_and_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHAT_MODEL", "ignored-environment-model")
    monkeypatch.setenv("CHAT_BASE_URL", "https://ignored.example.invalid/v1")
    monkeypatch.setenv("CHAT_API_KEY", "ignored-environment-key")
    assert TEST_DATABASE
    generating, release = asyncio.Event(), asyncio.Event()

    async def reply(request: httpx.Request) -> httpx.Response:
        if "tools" in json.loads(request.content):
            return chat_sse(*search_frames('{"query":"正文"}'), usage=(2, 3))
        generating.set()
        await release.wait()
        return chat_sse(({"role": "assistant", "content": "回答 {{cite:a-second}}"}, "stop"), usage=(5, 2))

    monkeypatch.setattr(
        "app.main.provider_http_client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(reply)),
    )

    async def search(
        _rag: KnowledgeRag, _routing: ModelRouting, _question: str, _request_id: UUID | None,
        *, before_dispatch: Callable[[], Awaitable[None]] | None = None,
    ) -> RetrievalResult:
        assert before_dispatch is not None
        return RetrievalResult("found", tuple(citation_evidence()))

    monkeypatch.setattr(KnowledgeRag, "search", search)
    monkeypatch.setattr(KnowledgeClient, "site_catalog", AsyncMock(
        return_value=SiteCatalog(blogs=[], projects=[], profile=None),
    ))
    server_token = "e" * 32
    settings = Settings(
        ai_database_url=PostgresDsn(TEST_DATABASE),
        ai_db_schema="site_guide_test",
        ai_server_token=SecretStr(server_token),
        config_encryption_key=SecretStr(urlsafe_b64encode(bytes(32)).decode()),
        java_base_url=AnyHttpUrl("http://java.test"),
        knowledge_rag_enabled=True,
        knowledge_sync_enabled=False,
    )
    app = create_app(settings)

    async def observed_app(scope, receive, send) -> None:
        async def observe(message) -> None:
            await send(message)
            if b"event: progress" in message.get("body", b""):
                release.set()

        await app(scope, receive, observe)

    async def check() -> None:
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=observed_app),
                base_url="http://test",
                headers={"Authorization": f"Bearer {server_token}"},
            ) as client,
        ):
            assert (await client.get("/internal/v1/health/ready")).json() == {
                "status": "ready"
            }
            settings_path = "/internal/v1/settings"
            assert (await client.get(settings_path)).status_code == 404
            assert (await client.put(settings_path, json={})).status_code == 404

            catalog = settings_path + "/catalog"
            provider = await client.post(catalog + "/providers", json={
                "title": str(uuid4()), "providerCode": "fixture", "apiProtocol": 1,
                "baseUrl": "https://example.invalid/v1", "apiKey": "never-sent",
            })
            assert provider.status_code == 201, provider.text
            model = await client.post(catalog + "/models", json={
                "modelProviderId": provider.json()["id"], "modelKey": "fixture",
                "modelNickname": "fixture", "modelType": 1, "config": {},
            })
            assert model.status_code == 201, model.text
            original = (await client.get(catalog)).json()["routes"][0]["modelIds"]
            selected = [model.json()["id"]]
            route = await client.put(catalog + "/routes/1", json={
                "expectedModelIds": original, "modelIds": selected,
            })
            assert route.status_code == 200, route.text
            path = "/internal/v1/executions"
            assert (await client.get(path, params={"requestId": "bad-id"})).json()[
                "code"
            ] == "INVALID_INPUT"
            missing = await client.get(f"{path}/9223372036854775807/events")
            assert missing.status_code == 404
            assert missing.headers["content-type"] == "application/json"
            request_id = str(uuid4())
            payload = {
                "requestId": request_id,
                "question": "Hello",
                "history": [],
                "acceptBefore": (datetime.now(UTC) + timedelta(minutes=1)).isoformat(),
            }
            response = await client.post(path, json=payload)
            assert response.status_code == 202, response.text
            assert set(response.json()) == {"executionId", "status"}
            execution_path = f"{path}/{response.json()['executionId']}"
            async with asyncio.timeout(5):
                await generating.wait()
                active = await client.get(execution_path)
            assert active.json()["publicProgress"] == {"kind": "tool", "label": "正在检索站内文章"}
            async with asyncio.timeout(5):
                response = await client.get(f"{execution_path}/events")
            assert response.headers["content-type"].startswith("text/event-stream")
            assert "no-store" in response.headers["cache-control"]
            frames = {
                event.removeprefix("event: "): json.loads(data.removeprefix("data: "))
                for frame in response.text.replace("\r\n", "\n").strip().split("\n\n")
                for event, data in [frame.splitlines()]
            }
            assert "snapshot" in frames
            assert frames["progress"] == {"kind": "tool", "label": "正在检索站内文章"}
            assert "publicProgress" not in frames["terminal"]
            assert frames["terminal"]["text"] == V2_HEADER + f"回答 {REF1}"
            sources = ["a-second"]
            assert frames["terminal"]["sources"] == sources
            execution = await client.get(execution_path)
            assert execution.json() == frames["terminal"]
            replay = await client.get(f"{execution_path}/events")
            assert "event: snapshot" in replay.text
            assert json.loads(replay.text.splitlines()[1].removeprefix("data: "))["sources"] == sources
            duplicate = await client.post(path, json=payload)
            assert duplicate.json()["executionId"] == execution_path.rsplit("/", 1)[-1]
            conflict = await client.post(
                path, json={**payload, "question": "Different"}
            )
            assert conflict.status_code == 409
            quoted = {
                **payload, "requestId": str(uuid4()), "quote": "摘录",
                "source": {"type": "blog", "title": "公开页面", "slug": "first"},
            }
            quote_response = await client.post(path, json=quoted)
            assert quote_response.status_code == 202, quote_response.text
            quote_replay = await client.post(path, json=quoted)
            assert quote_replay.json()["executionId"] == quote_response.json()["executionId"]
            for changed in ({"quote": "另一段摘录"}, {"source": {**quoted["source"], "slug": "other"}}):
                changed_response = await client.post(path, json={**quoted, **changed})
                assert changed_response.status_code == 409, changed_response.text
            lookup = await client.get(path, params={"requestId": request_id})
            stopped = await client.post(f"{execution_path}/stop")
            assert lookup.json() == stopped.json()
            assert stopped.json()["status"] == "completed"
            assert (stopped.json()["inputTokens"], stopped.json()["outputTokens"]) == (7, 5)
            assert stopped.json()["usageStatus"] == 1
            service: Executions = app.state.executions
            async with service.sessions() as session:
                row = (await session.exec(select(Execution).where(col(Execution.request_id) == UUID(request_id)))).one()
                assert row.finish_reason == FinishReason.COMPLETED
                assert row.is_body_committed is True
                assert (row.text, row.sources) == (V2_HEADER + f"回答 {REF1}", sources)
                assert row.attempts is not None and len(row.attempts) == 2
                assert all(attempt["outcome"] == FinishReason.COMPLETED for attempt in row.attempts)
            assert set(stopped.json()) == {
                "requestId",
                "executionId",
                "status",
                "text",
                "sources",
                "error",
                "inputTokens",
                "outputTokens",
                "usageStatus",
            }
            # 模拟正文与来源须清理，以及正文已为空但来源仍需清理的记录。
            for stored_text in ("回答", ""):
                async with service.sessions.begin() as session:
                    await session.exec(
                        update_rows(Execution)
                        .where(col(Execution.request_id) == UUID(request_id))
                        .values(
                            text=stored_text, sources=sources, finished_at=datetime.now(UTC) - timedelta(days=2),
                        )
                    )
                await service.expire_answers()
                expired = (await client.get(execution_path)).json()
                assert expired["text"] == ""
                assert expired["sources"] == []
                assert expired["error"]["code"] == "EXECUTION_TEXT_EXPIRED"
            await client.put(catalog + "/routes/1", json={
                "expectedModelIds": selected, "modelIds": original,
            })
            assert (await client.get(catalog, headers={"Authorization": ""})).status_code == 401
            provider_snapshot = (await client.get(catalog)).json()
            assert "never-sent" not in str(provider_snapshot)

    asyncio.run(
        check(),
        loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None,
    )


@pytest.mark.parametrize("discarded", ["{{cite:fake}}", " {{cite:fake}} ", "{{cite:incomplete"])
def test_stripped_empty_answer_settles_as_failed_empty_body_and_updates_sse(discarded: str) -> None:
    """模型仅输出未获授权或不完整的引用标记时，不落库为 COMPLETED 空答复，而是按 EMPTY_BODY 失败并推送终态。"""
    assert TEST_DATABASE
    database_url = TEST_DATABASE

    async def check() -> None:
        engine = create_database(database_url, os.getenv("AI_TEST_DB_SCHEMA", "site_guide_test"))
        sessions = Sessions(engine, class_=AsyncSession)
        request_id = uuid4()
        try:
            provider = httpx.MockTransport(lambda _: chat_sse(({"content": discarded}, "stop")))
            async with httpx.AsyncClient(transport=provider) as http:
                candidate = Candidate(1, 0, 0, "fixture", "https://example.test/v1", SecretStr("fixture"), {})
                chat = ConfiguredChat(ModelRouting(http), [candidate])

                async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                    return chat, ""

                service = Executions(sessions, configure, concurrency=1, queue_limit=0)
                request = SubmitExecution(
                    request_id=request_id, question="请代写冒泡排序", history=[],
                    accept_before=datetime.now(UTC) + timedelta(minutes=1),
                )
                try:
                    initial = await service.submit(request)
                    execution_id = int(initial.execution_id)
                    events = [event async for event in service.events(initial)]
                    assert events[-1][0] == "terminal"
                    terminal = events[-1][1]
                    assert terminal.status == "failed"
                    assert terminal.text == ""
                    assert terminal.sources == []
                    assert terminal.error is not None and terminal.error.code == "MODEL_UNAVAILABLE"

                    async with sessions() as session:
                        row = (await session.exec(select(Execution).where(col(Execution.id) == execution_id))).one()
                    assert row.status == ExecutionCode.FAILED
                    assert row.finish_reason == FinishReason.EMPTY_BODY
                    assert row.is_body_committed is False
                    assert row.text == ""
                    assert row.sources == []
                    assert row.error == "MODEL_UNAVAILABLE"
                finally:
                    await service.close()
        finally:
            async with sessions.begin() as session:
                await session.exec(delete(Execution).where(col(Execution.request_id) == request_id))
            await engine.dispose()

    asyncio.run(check(), loop_factory=asyncio.SelectorEventLoop if sys.platform == "win32" else None)
