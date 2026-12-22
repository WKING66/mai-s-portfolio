"""对独立 PostgreSQL 验证执行租约、控制面和数据库故障边界。"""

import asyncio
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import delete, event, func, text, update
from sqlalchemy.engine import make_url
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession
from test_postgres import ScriptedChat

from app.config import Settings
from app.contracts.execution_diagnostics import FinishReason
from app.contracts.wire import ExecutionRejected
from app.gateway.public import Candidate
from app.knowledge.client import Claims, KnowledgeClient
from app.main import create_app
from app.service import execution
from app.service.execution import (
    Execution,
    ExecutionCode,
    Executions,
    SubmitExecution,
    lock_submission,
)
from app.service.model_access import ModelRouting
from app.storage.database import Sessions, create_database
from app.workflow.chat_graph import ConfiguredChat

TEST_DATABASE = os.getenv("AI_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not TEST_DATABASE, reason="Requires isolated migrated PostgreSQL.")
SCHEMA = os.getenv("AI_TEST_DB_SCHEMA", "site_guide_test")
TOKEN = "resilience-test-internal-token-000"
LOOP_FACTORY = asyncio.SelectorEventLoop if sys.platform == "win32" else None
PATH = "/internal/v1/executions"


def settings(database_url: str | None = TEST_DATABASE, **options: object) -> Settings:
    return Settings.model_validate({
        "ai_database_url": database_url, "ai_db_schema": SCHEMA, "ai_server_token": TOKEN, **options,
    })


def client_for(app) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )


def request() -> SubmitExecution:
    return SubmitExecution(
        request_id=uuid4(), question="Hello", history=[], accept_before=datetime.now(UTC) + timedelta(seconds=10),
    )


async def no_configuration(_: AsyncSession) -> None:
    return None


async def wait_until(condition) -> None:
    async with asyncio.timeout(4):
        while not await condition():
            await asyncio.sleep(0.01)


def test_two_instances_concurrent_accept_and_foreign_stop() -> None:
    first = create_app(settings())
    second = create_app(settings())

    async def check() -> None:
        produced, release, closed = (asyncio.Event() for _ in range(3))

        async def chunks() -> AsyncIterator[str]:
            try:
                yield "前段"
                produced.set()
                await release.wait()
                yield "尾段"
            finally:
                closed.set()

        async def duplicate_chunks() -> AsyncIterator[str]:
            yield "并发请求"

        async with first.router.lifespan_context(first), client_for(first) as owner_client, httpx.AsyncClient() as http:
            configured = 0

            async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                nonlocal configured
                configured += 1
                await asyncio.sleep(0.1)
                return ScriptedChat(http, chunks if configured == 1 else duplicate_chunks), ""

            first.state.executions.build_configured = configure
            submitted = request()
            payload = submitted.model_dump(mode="json", by_alias=True)
            owner = await owner_client.post(PATH, json=payload)
            assert owner.status_code == 202
            execution_id = owner.json()["executionId"]
            await produced.wait()
            async with second.router.lifespan_context(second), client_for(second) as observer:
                assert first.state.executions.worker_id != second.state.executions.worker_id
                assert (await observer.get("/internal/v1/health/ready")).status_code == 200
                second.state.executions.build_configured = configure
                prior = await observer.get(f"{PATH}/{execution_id}")
                assert prior.json()["status"] == "running" and prior.json()["text"] == "前段"
                foreign_stop = await observer.post(f"{PATH}/{execution_id}/stop")
                assert foreign_stop.status_code == 503
                assert foreign_stop.json()["code"] == "DEPENDENCY_UNAVAILABLE"
                assert not closed.is_set()

                # 两实例争抢同一标识，即便不同进程都允许受理，也只配置和持久化一次。
                concurrent = request().model_dump(mode="json", by_alias=True)
                first_reply, second_reply = await asyncio.gather(
                    owner_client.post(PATH, json=concurrent), observer.post(PATH, json=concurrent),
                )
                assert first_reply.status_code == second_reply.status_code == 202
                assert first_reply.json()["executionId"] == second_reply.json()["executionId"]
                assert configured == 2
                assert (await observer.get(PATH, params={
                    "requestId": payload["requestId"], "acceptBefore": "2000-01-01T00:00:00Z",
                })).status_code == 200
                conflict = await observer.post(PATH, json={**payload, "question": "Different"})
                assert conflict.status_code == 409 and conflict.json()["code"] == "REQUEST_CONFLICT"
            active = (await owner_client.get(f"{PATH}/{execution_id}")).json()
            assert active["status"] == "running" and active["text"] == "前段"
            assert not closed.is_set()
            worker = first.state.executions.tasks[int(execution_id)]
            release.set()
            await worker
            assert (await owner_client.get(f"{PATH}/{execution_id}")).json()["text"] == "前段尾段"

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_lookup_lock_and_database_acceptance_clock() -> None:
    app = create_app(settings())

    async def check() -> None:
        async with app.router.lifespan_context(app), client_for(app) as client:
            pending = request()
            params = {"requestId": str(pending.request_id), "acceptBefore": pending.accept_before.isoformat()}
            service: Executions = app.state.executions
            async with service.sessions.begin() as session:
                await lock_submission(session, pending.request_id)
                reply = await client.get(PATH, params=params)
                assert reply.status_code == 503 and reply.json()["code"] == "DEPENDENCY_UNAVAILABLE"
            assert (await client.get(PATH, params=params)).status_code == 404
            async with service.sessions.begin() as session:
                await lock_submission(session, pending.request_id)
                # 请求进入时截止点尚未到达，等锁后必须按新的数据库时刻判断。
                accept_before = await session.scalar(select(func.clock_timestamp() + timedelta(seconds=0.12)))
                params["acceptBefore"] = accept_before.isoformat()
                lookup = asyncio.create_task(client.get(PATH, params=params))
                await asyncio.sleep(0.25)
                assert not lookup.done()
            reply = await lookup
            assert reply.status_code == 409 and reply.json()["code"] == "ACCEPTANCE_EXPIRED"
            submit = await client.post(PATH, json={
                **pending.model_dump(mode="json", by_alias=True), "acceptBefore": params["acceptBefore"],
            })
            assert submit.status_code == 409 and submit.json()["code"] == "ACCEPTANCE_EXPIRED"
            assert (await client.get(PATH, params={"requestId": str(pending.request_id)})).status_code == 404

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize("outcome", ["committed", "rolled_back", "unreadable"])
def test_flush_commit_confirmation_against_postgres(outcome: str, monkeypatch: pytest.MonkeyPatch) -> None:
    real_transaction = execution.short_transaction
    writes = 0
    confirms = 0

    @asynccontextmanager
    async def injected(sessions: Sessions, operation: str, **kwargs):
        nonlocal writes, confirms
        if operation == "flush_body":
            writes += 1
        if operation == "confirm_body":
            confirms += 1
            if outcome == "unreadable":
                raise TimeoutError
        async with real_transaction(sessions, operation, **kwargs) as session:
            yield session
            if operation == "flush_body" and writes == 1 and outcome != "committed":
                raise TimeoutError
        if operation == "flush_body" and writes == 1 and outcome == "committed":
            raise TimeoutError

    monkeypatch.setattr(execution, "short_transaction", injected)

    async def check() -> None:
        assert TEST_DATABASE
        engine = create_database(TEST_DATABASE, SCHEMA)
        sessions = Sessions(engine, class_=AsyncSession)
        try:
            async with httpx.AsyncClient() as http:
                async def chunks() -> AsyncIterator[str]:
                    yield "😀"
                    yield "汉字"

                async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                    return ScriptedChat(http, chunks), ""

                service = Executions(sessions, configure, concurrency=1, queue_limit=0)
                accepted = await service.submit(request())
                execution_id = int(accepted.execution_id)
                await service.tasks[execution_id]
                result = await service.get(execution_id)
                assert confirms == 1
                if outcome == "unreadable":
                    assert writes == 1
                    assert result.status == "running" and result.text == ""
                else:
                    assert writes == (2 if outcome == "committed" else 3)
                    assert result.status == "completed" and result.text == "😀汉字"
        finally:
            await engine.dispose()

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_renewal_queues_foreign_expiry_and_sweep_skip_locked(monkeypatch: pytest.MonkeyPatch) -> None:
    assert execution.SWEEP_INTERVAL == 60
    monkeypatch.setattr(execution, "RENEW_INTERVAL", 0.05)
    monkeypatch.setattr(execution, "SWEEP_INTERVAL", 0.05)
    real_transaction = execution.short_transaction
    renewals = 0

    @asynccontextmanager
    async def count_renewals(sessions: Sessions, operation: str, **kwargs):
        nonlocal renewals
        if operation == "renew_leases":
            renewals += 1
        async with real_transaction(sessions, operation, **kwargs) as session:
            yield session

    monkeypatch.setattr(execution, "short_transaction", count_renewals)

    async def check() -> None:
        assert TEST_DATABASE
        engine = create_database(TEST_DATABASE, SCHEMA)
        sessions = Sessions(engine, class_=AsyncSession)
        upstream, stopped = asyncio.Event(), asyncio.Event()
        try:
            async with httpx.AsyncClient() as http:
                async def chunks() -> AsyncIterator[str]:
                    try:
                        yield "persisted"
                        await upstream.wait()
                    finally:
                        stopped.set()

                async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                    return ScriptedChat(http, chunks), ""

                service = Executions(sessions, configure, concurrency=1, queue_limit=1)
                foreign = Executions(sessions, no_configuration, concurrency=1, queue_limit=0)
                renewal = asyncio.create_task(service.keep_leases())
                try:
                    await asyncio.sleep(0.15)
                    assert renewals == 0
                    first_req = request()
                    running_id = int((await service.submit(first_req)).execution_id)
                    queued_id = int((await service.submit(request())).execution_id)
                    with pytest.raises(ExecutionRejected) as capacity:
                        await service.submit(request())
                    assert (capacity.value.status, capacity.value.code) == (429, "CAPACITY_EXHAUSTED")

                    async def read_row(id_: int) -> Execution:
                        async with sessions() as session:
                            row = await session.get(Execution, id_)
                            assert row is not None
                            return row

                    first_lease = (await read_row(queued_id)).lease_expires_at

                    async def renewed() -> bool:
                        row = await read_row(queued_id)
                        return row.lease_expires_at > first_lease and row.status == ExecutionCode.ACCEPTED

                    await wait_until(renewed)
                    # 正文刷新同样推进本地租期。测试更换 DB 租期作为模拟陈旧 owner 的输入。
                    body = service.body_batches[running_id]
                    assert body.persisted_length == len("persisted")
                    assert body.lease_deadline > 0
                    past = datetime.now(UTC) - timedelta(seconds=1)
                    async with sessions.begin() as session:
                        await session.exec(
                            update(Execution).where(col(Execution.id).in_((running_id, queued_id)))
                            .values(lease_expires_at=past)
                        )
                        await session.exec(
                            update(Execution).where(col(Execution.id) == running_id)
                            .values(usage_status=1, input_tokens=14, output_tokens=3)
                        )
                    assert (await foreign.get(running_id)).status == "running"
                    assert (await foreign.get(queued_id)).status == "accepted"
                    lazy = await foreign.get_by_request(first_req.request_id)
                    assert lazy.status == "interrupted" and lazy.error.code == "WORKER_LOST"
                    assert (lazy.text, lazy.input_tokens, lazy.output_tokens) == ("persisted", 14, 3)
                    await asyncio.wait_for(stopped.wait(), 2)
                    assert (await read_row(queued_id)).lease_expires_at == past

                    # 行锁只延后这条孤儿的清扫，其他过期记录应继续收尾。
                    async with sessions.begin() as session:
                        await session.exec(select(Execution).where(col(Execution.id) == queued_id).with_for_update())
                        another = Execution(
                            request_id=uuid4(), status=ExecutionCode.ACCEPTED, input_hash="fixture",
                            worker_id=uuid4(), lease_expires_at=past,
                        )
                        async with sessions.begin() as writer:
                            writer.add(another)
                            await writer.flush()
                            other_id = another.id
                        sweep = asyncio.create_task(foreign.sweep_expired())
                        try:
                            async def swept() -> bool:
                                return (await foreign.get(other_id)).status == "interrupted"

                            await wait_until(swept)
                            assert (await foreign.get(queued_id)).status == "accepted"
                        finally:
                            sweep.cancel()
                            await asyncio.gather(sweep, return_exceptions=True)
                    sweep = asyncio.create_task(foreign.sweep_expired())
                    try:
                        async def queued_swept() -> bool:
                            return (await foreign.get(queued_id)).status == "interrupted"

                        await wait_until(queued_swept)
                        assert (await foreign.get(queued_id)).error.code == "WORKER_LOST"
                        assert (await read_row(queued_id)).lease_expires_at is None
                    finally:
                        sweep.cancel()
                        await asyncio.gather(sweep, return_exceptions=True)
                finally:
                    renewal.cancel()
                    await asyncio.gather(renewal, return_exceptions=True)
                    await service.close()
        finally:
            await engine.dispose()

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


class DatabaseLink:
    """切断本测试专用的 TCP 连接，实际 SQL 始终由 PostgreSQL 执行。"""

    def __init__(self, url: str) -> None:
        self.target = make_url(url)
        self.available = False
        self.dialed = asyncio.Event()
        self.peers: set[asyncio.StreamWriter] = set()
        self.handlers: set[asyncio.Task] = set()

    def disconnect(self) -> None:
        self.available = False
        for peer in self.peers:
            peer.close()

    async def forward(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.dialed.set()
        task = asyncio.current_task()
        self.handlers.add(task)
        self.peers.add(writer)
        server_writer = None
        try:
            if not self.available:
                return
            server_reader, server_writer = await asyncio.open_connection(self.target.host, self.target.port)
            if not self.available:
                return
            self.peers.add(server_writer)

            async def copy(source: asyncio.StreamReader, sink: asyncio.StreamWriter) -> None:
                while chunk := await source.read(65536):
                    sink.write(chunk)
                    await sink.drain()

            transfers = [
                asyncio.create_task(copy(reader, server_writer)),
                asyncio.create_task(copy(server_reader, writer)),
            ]
            try:
                await asyncio.wait(transfers, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for transfer in transfers:
                    transfer.cancel()
                await asyncio.gather(*transfers, return_exceptions=True)
        finally:
            for peer in (writer, server_writer):
                if peer is not None:
                    peer.close()
                    with suppress(OSError):
                        await peer.wait_closed()
                    self.peers.discard(peer)
            self.handlers.discard(task)

    @asynccontextmanager
    async def listen(self) -> AsyncIterator[str]:
        async with await asyncio.start_server(self.forward, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            try:
                yield self.target.set(host="127.0.0.1", port=port).render_as_string(hide_password=False)
            finally:
                self.disconnect()
                await asyncio.gather(*self.handlers, return_exceptions=True)


def test_startup_retry_readiness_recovers_and_keeps_knowledge_worker(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    async def check() -> None:
        assert TEST_DATABASE
        link = DatabaseLink(TEST_DATABASE)
        claimed = asyncio.Event()
        knowledge_tasks = set()

        async def claim(_: KnowledgeClient, _worker_id: str) -> Claims:
            knowledge_tasks.add(asyncio.current_task())
            claimed.set()
            return Claims(claims=[])

        monkeypatch.setattr(KnowledgeClient, "claim", claim)
        async with link.listen() as url:
            app = create_app(settings(url, knowledge_sync_enabled=True, knowledge_sync_poll_seconds=0.02))
            lifespan = app.router.lifespan_context(app)
            start = asyncio.create_task(lifespan.__aenter__())
            async def retried() -> bool:
                return "ai_db_startup_retry" in caplog.text

            try:
                # 从实际建连开始观察数据库重试，避免把其他启动依赖的初始化算进等待窗口。
                await asyncio.wait_for(link.dialed.wait(), 15)
                await wait_until(retried)
                assert not start.done()
                link.available = True
                await asyncio.wait_for(start, 6)
                async with client_for(app) as client:
                    await asyncio.wait_for(claimed.wait(), 2)
                    knowledge_task, = knowledge_tasks
                    ready = "/internal/v1/health/ready"
                    live = "/internal/v1/health/live"
                    assert (await client.get(ready)).status_code == 200
                    engine = app.state.sessions.kw["bind"]

                    def slow_readiness(_conn, _cursor, statement, parameters, _context, _executemany):
                        if statement.startswith("SELECT model_execution.worker_id, model_execution.lease_expires_at"):
                            return "SELECT pg_sleep(3)", parameters
                        return statement, parameters

                    event.listen(engine.sync_engine, "before_cursor_execute", slow_readiness, retval=True)
                    loop = asyncio.get_running_loop()
                    started = loop.time()
                    try:
                        reply = await client.get(ready)
                        assert reply.status_code == 503 and loop.time() - started < 2.9
                    finally:
                        event.remove(engine.sync_engine, "before_cursor_execute", slow_readiness)
                    async with engine.connect() as connection:
                        assert await connection.scalar(text("SHOW lock_timeout")) == "750ms"
                        assert await connection.scalar(text("SHOW statement_timeout")) == "3s"
                    assert (await client.get(ready)).status_code == 200

                    claimed.clear()
                    link.disconnect()
                    for _ in range(3):
                        assert (await client.get(ready)).status_code == 503
                        assert (await client.get(live)).status_code == 200
                    await asyncio.wait_for(claimed.wait(), 2)
                    assert not knowledge_task.done()
                    link.available = True
                    assert (await client.get(ready)).status_code == 200
                    assert knowledge_tasks == {knowledge_task}
            finally:
                if not start.done():
                    start.cancel()
                    await asyncio.gather(start, return_exceptions=True)
                elif not start.cancelled() and start.exception() is None:
                    await lifespan.__aexit__(None, None, None)

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_pool_saturation_leaves_liveness_available_and_readiness_recovers() -> None:
    async def check() -> None:
        app = create_app(settings(db_pool_size=1, db_max_overflow=0))
        async with app.router.lifespan_context(app), client_for(app) as client:
            engine = app.state.sessions.kw["bind"]
            async with engine.connect():
                started = asyncio.get_running_loop().time()
                ready = await client.get("/internal/v1/health/ready")
                assert ready.status_code == 503
                assert asyncio.get_running_loop().time() - started < 2
                assert (await client.get("/internal/v1/health/live")).status_code == 200
            assert (await client.get("/internal/v1/health/ready")).status_code == 200

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_knowledge_authentication_exit_marks_only_readiness_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    async def rejected(_: KnowledgeClient, _worker_id: str) -> Claims:
        response = httpx.Response(401, request=httpx.Request("POST", "http://test/claims"))
        response.raise_for_status()
        pytest.fail("Expected the Java claim to reject authentication.")

    monkeypatch.setattr(KnowledgeClient, "claim", rejected)

    async def check() -> None:
        app = create_app(settings(knowledge_sync_enabled=True))
        async with app.router.lifespan_context(app), client_for(app) as client:
            task = app.state.background_health.tasks["knowledge-worker"]
            await asyncio.wait({task}, timeout=2)
            assert task.done()
            assert (await client.get("/internal/v1/health/live")).status_code == 200
            ready = await client.get("/internal/v1/health/ready")
            assert ready.status_code == 503
            assert ready.json()["code"] == "BACKGROUND_UNAVAILABLE"

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize("idle", [True, False])
def test_reasoning_only_deadline_persists_stream_interrupted(idle: bool) -> None:
    async def check() -> None:
        assert TEST_DATABASE
        closed = asyncio.Event()
        calls = []

        class ReasoningStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                try:
                    while True:
                        yield (
                            b'data: {"id":"r1","object":"chat.completion.chunk","created":1,"model":"fixture",'
                            b'"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"thinking"}}]}\n\n'
                        )
                        await asyncio.sleep(5 if idle else 0.04)
                finally:
                    closed.set()

        def respond(request: httpx.Request) -> httpx.Response:
            calls.append(request.url)
            return httpx.Response(200, stream=ReasoningStream(), headers={"content-type": "text/event-stream"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            engine = create_database(TEST_DATABASE, SCHEMA)
            sessions = Sessions(engine, class_=AsyncSession)

            async def configured(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                candidate = Candidate(1, 0, 0, "fixture", "https://example.test/v1", SecretStr("fixture"), {})
                route = ModelRouting(http, stream_idle_seconds=0.15 if idle else 1.5)
                return ConfiguredChat(route, [candidate]), "persona"

            executions = Executions(sessions, configured, concurrency=1, queue_limit=0,
                                    stream_total_seconds=1.5 if idle else 0.3)
            submitted = request()
            try:
                accepted = await executions.submit(submitted)
                async def settled() -> bool:
                    return not executions.tasks
                await wait_until(settled)
                async with sessions() as session:
                    row = await session.get(Execution, int(accepted.execution_id))
                    assert row is not None
                    assert row.status == ExecutionCode.FAILED and row.error == "MODEL_STREAM_INTERRUPTED"
                    assert row.finish_reason == FinishReason.UNSPECIFIED
                    assert row.text == "" and not row.is_body_committed
                    assert row.attempts is not None and row.attempts[-1]["outcome"] == FinishReason.STREAM_INTERRUPTED
                assert closed.is_set() and len(calls) == 1
            finally:
                await executions.close()
                async with sessions.begin() as session:
                    await session.exec(delete(Execution).where(col(Execution.request_id) == submitted.request_id))
                await engine.dispose()

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_missing_migration_fails_explicitly() -> None:
    async def check() -> None:
        app = create_app(settings(ai_db_schema=f"missing_{uuid4().hex}"))
        with pytest.raises(RuntimeError, match="migration 0016 is required"):
            async with app.router.lifespan_context(app):
                pytest.fail("Schema without migrations became ready.")

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_sse_outage_and_shutdown_with_unwritable_database(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(execution, "SSE_FAILURE_BUDGET", 0.9)
    monkeypatch.setattr(execution, "SHUTDOWN_GRACE", 0.75)
    monkeypatch.setattr(execution, "RENEW_INTERVAL", 0.12)
    monkeypatch.setattr(execution, "BODY_FLUSH_INTERVAL", 30)

    async def check() -> None:
        assert TEST_DATABASE
        link = DatabaseLink(TEST_DATABASE)
        link.available = True
        body_buffered, producer_closed = asyncio.Event(), asyncio.Event()
        async with link.listen() as url, httpx.AsyncClient() as http:
            app = create_app(settings(url))

            async def chunks() -> AsyncIterator[str]:
                try:
                    yield "😀"
                    yield "未确认尾段"
                    body_buffered.set()
                    await asyncio.Future()
                finally:
                    producer_closed.set()

            async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                return ScriptedChat(http, chunks), ""

            async with app.router.lifespan_context(app), client_for(app) as client:
                service: Executions = app.state.executions
                service.build_configured = configure
                first = await service.submit(request())
                execution_id = int(first.execution_id)
                await body_buffered.wait()
                initial = await service.get(execution_id)
                assert initial.status == "running" and initial.text == "😀"
                subscriber = service.events(initial)
                assert (await anext(subscriber))[0] == "snapshot"
                link.disconnect()
                seen = [kind async for kind, _ in subscriber]
                assert "terminal" not in seen and "delta" not in seen
                preflight = await client.get(f"{PATH}/{execution_id}/events")
                assert preflight.status_code == 503 and preflight.json()["code"] == "DEPENDENCY_UNAVAILABLE"
                loop = asyncio.get_running_loop()
                closing = asyncio.create_task(service.close())
                await asyncio.sleep(0)
                blocked = await client.post(PATH, json=request().model_dump(mode="json", by_alias=True))
                assert blocked.status_code == 503
                started = loop.time()
                await closing
                assert loop.time() - started < 1.5
                assert producer_closed.is_set() and not service.tasks
                link.available = True
                retained = await service.get(execution_id)
                assert retained.status == "running" and retained.text == "😀"

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_unconfirmed_renewal_hits_local_deadline_and_never_resumes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(execution, "RENEW_INTERVAL", 0.1)
    monkeypatch.setattr(execution, "LEASE_SECONDS", 2.0)
    monkeypatch.setattr(execution, "LEASE_MARGIN", 0.55)

    async def check() -> None:
        assert TEST_DATABASE
        link = DatabaseLink(TEST_DATABASE)
        link.available = True
        produced, cancelled = asyncio.Event(), asyncio.Event()
        async with link.listen() as url, httpx.AsyncClient() as http:
            app = create_app(settings(url))
            async with app.router.lifespan_context(app):
                service: Executions = app.state.executions

                async def chunks() -> AsyncIterator[str]:
                    try:
                        yield "保留"
                        produced.set()
                        await asyncio.Future()
                    finally:
                        cancelled.set()

                async def configure(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                    return ScriptedChat(http, chunks), ""

                service.build_configured = configure
                submitted = request()
                execution_id = int((await service.submit(submitted)).execution_id)
                await produced.wait()
                body = service.body_batches[execution_id]
                link.disconnect()
                await asyncio.wait_for(cancelled.wait(), 3)
                assert not body.diagnostics.dispatch_allowed.is_set()
                link.available = True
                async def settled() -> bool:
                    return (await service.get_by_request(submitted.request_id)).status == "interrupted"

                await wait_until(settled)
                assert (await service.get(execution_id)).text == "保留"
                assert execution_id not in service.tasks

    asyncio.run(check(), loop_factory=LOOP_FACTORY)


def test_bare_stream_failure_persists_and_reaches_terminal_event() -> None:
    calls = []

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"},
            content=b'data: {"error":{"code":"Throttling.RateQuota","message":"fixture"}}\n\n',
        )

    async def check() -> None:
        assert TEST_DATABASE
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            engine = create_database(TEST_DATABASE, SCHEMA)
            sessions = Sessions(engine, class_=AsyncSession)
            model = Candidate(1, 0, 0, "fixture", "https://example.test/v1", SecretStr("fixture"), {})
            route = ModelRouting(http)

            async def configured(_: AsyncSession) -> tuple[ConfiguredChat, str]:
                return ConfiguredChat(route, [model]), "persona"

            executions = Executions(sessions, configured, concurrency=1, queue_limit=0)
            submitted = request()
            try:
                accepted = await executions.submit(submitted)
                async with asyncio.timeout(8):
                    events = [event async for event in executions.events(accepted)]
                assert events[0][0] == "snapshot" and events[-1][0] == "terminal"
                assert events[-1][1].error.code == "EXECUTION_FAILED"
                assert all(name != "delta" for name, _ in events)
                async with sessions() as session:
                    row = await session.get(Execution, int(accepted.execution_id))
                    assert row is not None and row.status == ExecutionCode.FAILED
                    assert row.error == "EXECUTION_FAILED" and row.finish_reason == FinishReason.CAPACITY_LIMIT
                    assert row.attempts[-1]["outcome"] == FinishReason.CAPACITY_LIMIT
                assert calls == ["/v1/chat/completions"] and route.available([model]) == []
            finally:
                await executions.close()
                async with sessions.begin() as session:
                    await session.exec(delete(Execution).where(col(Execution.request_id) == submitted.request_id))
                await engine.dispose()

    asyncio.run(check(), loop_factory=LOOP_FACTORY)
