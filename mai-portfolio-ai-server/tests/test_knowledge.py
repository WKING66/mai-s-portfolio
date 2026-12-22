import asyncio
import hashlib
import json
import logging
import os
import subprocess
import sys
from collections.abc import AsyncIterator, Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from psycopg import Connection, sql
from psycopg.errors import CheckViolation
from pydantic import SecretStr, ValidationError
from sqlalchemy import event, text
from sqlalchemy.exc import IntegrityError

from app.config import Settings
from app.gateway.public import Candidate
from app.knowledge import worker as worker_module
from app.knowledge.client import Claim, KnowledgeClient, SourceVersion
from app.knowledge.embedding import (
    LEGACY_PREPROCESS_VERSION,
    STRUCTURED_PREPROCESS_VERSION,
    EmbeddingResult,
    EmbeddingSpace,
    InvalidEmbedding,
)
from app.knowledge.maintenance import KnowledgeMaintenance
from app.knowledge.overview import KnowledgeOverviewReader
from app.knowledge.projection import (
    Chunk,
    KnowledgeValidationError,
    projection_chunks,
    projection_hash,
)
from app.knowledge.rag import (
    EVIDENCE_BUDGET,
    KnowledgeRag,
    VerifiedEvidence,
    assemble_evidence,
    validate_knowledge,
)
from app.knowledge.store import (
    Evidence,
    KnowledgeStore,
    PreparedChunk,
    StaleSequenceError,
)
from app.knowledge.worker import KnowledgeWorker
from app.main import create_app
from app.service.model_access import ModelRouting
from app.storage.database import create_database
from app.workflow.chat_graph import ChatState, ConfiguredChat

TOKEN = "test-knowledge-only-aaaaaaaaaaaaaaaa"
LOOP_FACTORY = asyncio.SelectorEventLoop if sys.platform == "win32" else None
CANDIDATE = Candidate(
    1, 2, 3, "embed-test", "https://model.example.com/v1", SecretStr("test"), {"dimensions": 2},
)


def document(markdown: str) -> dict[str, object]:
    return {"documentId": 42, "title": "标题", "markdown": markdown, "tags": []}


def legacy_chunks(source_id: int, projection: dict[str, object]) -> list[Chunk]:
    return projection_chunks(source_id, projection, LEGACY_PREPROCESS_VERSION)


async def apply_online(
    store: KnowledgeStore, work: Claim, space: EmbeddingSpace | None = None,
    chunks: list[PreparedChunk] | None = None,
) -> int:
    return await store.apply(
        work, space, chunks, action=work.action, expected_key=(await store.pointer()).space_key,
    )


async def indexed_keys(store: KnowledgeStore) -> set[bytes]:
    _, indexed = await store.indexed_snapshot()
    return {key for key, _ in indexed}


def future_lease(seconds: int = 120) -> str:
    return (datetime.now(UTC) + timedelta(seconds=seconds)).isoformat()


def claim(
    seq: int, projection: dict[str, object] | None = None, *, action: int = 1, source_id: int = 42,
) -> Claim:
    return Claim.model_validate({
        "queueId": seq, "sourceType": 1, "sourceId": source_id, "changeSeq": seq,
        "action": action, "leaseToken": str(uuid4()),
        "leaseUntil": future_lease(), "attemptCount": 1,
        "projectionHash": projection_hash(projection) if projection is not None else None,
        "projection": projection,
    })


def java_response(
    data: dict[str, object] | list[dict] | None, *, status: int = 200, code: str = "OK", message: str = "成功",
) -> httpx.Response:
    return httpx.Response(status, json={"code": code, "message": message, "data": data, "details": []})

V2_HEADER = "\uE000v2\uE000"
REF1 = "\uE000r1\uE000"
REF2 = "\uE000r2\uE000"



def test_site_catalog_accepts_expanded_and_legacy_blog_entries() -> None:
    async def scenario() -> None:
        transport = httpx.MockTransport(lambda _: java_response({
            "blogs": [
                {"title": "目录条目", "tags": ["数据库"], "slug": "catalog-only-slug", "summary": "公开摘要"},
                {"title": "旧版条目", "tags": []},
            ],
            "projects": [],
            "profile": None,
        }))
        async with httpx.AsyncClient(transport=transport) as backend:
            catalog = await KnowledgeClient(backend, "http://java", TOKEN).site_catalog()

        expanded, legacy = catalog.blogs
        assert (expanded.slug, expanded.summary) == ("catalog-only-slug", "公开摘要")
        assert (legacy.slug, legacy.summary) == ("", "")

    asyncio.run(scenario())


@pytest.mark.parametrize(("envelope", "error_field"), [
    ({"code": "UNAVAILABLE", "message": "Unavailable", "data": {"claims": []}, "details": []}, "code"),
    ({"code": "OK", "message": "成功", "details": []}, "data"),
    ({"code": "OK", "message": "成功", "data": None, "details": []}, "data"),
    ({"code": "OK", "message": "成功", "data": {}, "details": []}, "claims"),
    ({"code": "OK", "data": {"claims": [], "nextDueAt": "2026-11-29T12:00:00"}}, "nextDueAt"),
])
def test_claim_rejects_invalid_java_response(envelope: dict[str, object], error_field: str) -> None:
    async def scenario() -> None:
        transport = httpx.MockTransport(lambda _: httpx.Response(200, json=envelope))
        async with httpx.AsyncClient(transport=transport) as backend:
            client = KnowledgeClient(backend, "http://java", TOKEN)
            with pytest.raises(ValidationError) as rejected:
                await client.claim("test-worker")
            assert rejected.value.errors()[0]["loc"] == (error_field,)

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_claim_rejects_legacy_source_type() -> None:
    async def scenario() -> None:
        work = claim(1, document("body")).model_dump(mode="json")
        response = java_response({"claims": [{**work, "sourceType": 2}]})
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: response)) as backend:
            client = KnowledgeClient(backend, "http://java", TOKEN)
            with pytest.raises(ValidationError) as rejected:
                await client.claim("test-worker")
            assert rejected.value.errors()[0]["loc"] == ("claims", 0, "sourceType")

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize("status", [401, 403, 409, 429, 503])
def test_knowledge_client_preserves_http_status_errors(status: int) -> None:
    async def scenario() -> None:
        response = java_response(None, status=status, code="REJECTED", message="Rejected")
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: response)) as backend:
            client = KnowledgeClient(backend, "http://java", TOKEN)
            with pytest.raises(httpx.HTTPStatusError) as rejected:
                await client.renew(claim(1))
            assert rejected.value.response.status_code == status

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize(("status", "next_due_in", "expected_delay"), [
    pytest.param(401, None, None, id="unauthorized"),
    pytest.param(403, None, None, id="forbidden"),
    pytest.param(400, None, 2, id="bad-request-retries"),
    pytest.param(503, None, 2, id="unavailable-retries"),
    pytest.param(200, None, 2, id="no-due-time"),
    pytest.param(200, -10, 2, id="overdue"),
    pytest.param(200, 10, 10, id="upcoming"),
    pytest.param(200, 120, 30, id="capped"),
])
def test_worker_poll_wait_and_auth_failure(
    status: int, next_due_in: int | None, expected_delay: float | None,
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    async def scenario() -> None:
        requests: list[str] = []
        delays: list[float] = []

        def java(request: httpx.Request) -> httpx.Response:
            requests.append(request.url.path)
            response_status = status if len(requests) == 1 else 401
            if response_status != 200:
                return java_response(None, status=response_status, code="REJECTED")
            data: dict[str, object] = {"claims": []}
            if next_due_in is not None:
                data["nextDueAt"] = future_lease(next_due_in)
            return java_response(data)

        async def sleep(delay: float) -> None:
            assert not delays, "Worker kept polling after the authentication rejection."
            delays.append(delay)

        async def candidates() -> list[Candidate]:
            raise AssertionError("An empty poll cannot start a build.")

        monkeypatch.setattr(worker_module, "asyncio", SimpleNamespace(sleep=sleep))
        engine = create_database("postgresql://unused@localhost/unused", "knowledge_poll_test")
        try:
            async with httpx.AsyncClient(transport=httpx.MockTransport(java)) as backend:
                worker = KnowledgeWorker(
                    KnowledgeClient(backend, "http://java", TOKEN), KnowledgeStore(engine),
                    ModelRouting(backend), candidates, lambda: 0, threshold=4, poll_seconds=2,
                )
                with pytest.raises(worker_module.KnowledgeAuthenticationFailed):
                    await worker.run()
        finally:
            await engine.dispose()

        path = "/internal/v1/knowledge/sync/claims"
        if expected_delay is None:
            assert requests == [path]
            assert delays == []
        else:
            assert requests == [path, path]
            assert delays == [pytest.approx(expected_delay, abs=0.25)]
        auth_status = status if expected_delay is None else 401
        assert [record.message for record in caplog.records if record.levelno == logging.ERROR] == [
            f"knowledge_sync_auth_failed status={auth_status}",
        ]
        assert [record.message for record in caplog.records if record.levelno == logging.WARNING] == (
            [f"knowledge_sync_poll_failed status={status}"] if status in (400, 503) else []
        )

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.fixture
def database() -> Iterator[tuple[str, str]]:
    url = os.getenv("AI_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires an isolated PostgreSQL with pgvector.")
    if not url.startswith(("postgresql://", "postgres://")):
        pytest.fail("AI_TEST_DATABASE_URL must be a PostgreSQL URL.")
    with Connection.connect(url, autocommit=True) as connection:
        if not connection.execute(
            "SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name='vector')"
        ).fetchone()[0]:  # pyright: ignore[reportOptionalSubscript]
            pytest.skip("Requires pgvector on the isolated database.")
        schema = f"knowledge_test_{uuid4().hex}"
        try:
            subprocess.run(
                [sys.executable, "-m", "alembic", "upgrade", "head"], check=True, timeout=90,
                cwd=Path(__file__).resolve().parents[1],
                env={**os.environ, "DATABASE_URL": url, "AI_DB_SCHEMA": schema, "AI_SERVER_TOKEN": TOKEN},
            )
            yield url, schema
        finally:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


@pytest.fixture
def isolated_store(database: tuple[str, str]):
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def open_store() -> AsyncIterator[KnowledgeStore]:
        engine = create_database(*database)
        store = KnowledgeStore(engine)
        try:
            yield store
        finally:
            await engine.dispose()

    return open_store


def test_canonical_projection_and_chunks() -> None:
    wire = {
        "z": {"z": None, "a": ["标签", "Beta"], "b": False},
        "title": "中\n文", "absent": None, "documentId": 42,
    }
    reference = '{"documentId":42,"title":"中\\n文","z":{"a":["标签","Beta"],"b":false}}'
    assert projection_hash(wire) == hashlib.sha256(reference.encode()).hexdigest()
    with pytest.raises(KnowledgeValidationError):
        projection_hash({"numeric": {"weight": 1.0}})
    original = legacy_chunks(42, document("甲\r\n\r\n乙\n\n丙"))
    reordered = legacy_chunks(42, document("丙\n\n乙\n\n乙\n\n甲"))
    assert [chunk.ordinal for chunk in reordered] == list(range(4))
    assert original[1].text == "标题\n\n乙"
    assert [chunk.text for chunk in reordered] == [original[i].text for i in (2, 1, 1, 0)]


def test_embedding_space_and_float32_validation() -> None:
    space = ModelRouting.embedding_space(CANDIDATE)
    assert len(space.space_key) == 32
    assert space.space_key.hex() == "7098c94c7be4c4efdf62eb8378d3b9c489637059f16483fc506280db14c5cbd8"
    structured = ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION)
    assert structured.space_key.hex() == "74afd57f2b6ea5811b1f08bf2e5a7880edc185eb823c59b4e3ff29cc1309bd89"
    assert ModelRouting.embedding_space(replace(CANDIDATE, provider_revision=4, api_key=SecretStr("rotated"))) == space
    assert ModelRouting.embedding_space(replace(CANDIDATE, base_url=CANDIDATE.base_url + "/")) == space
    assert ModelRouting.embedding_space(replace(CANDIDATE, model_revision=3)).space_key != space.space_key
    assert ModelRouting.embedding_space(replace(CANDIDATE, config={"dimensions": 3})).space_key != space.space_key
    with pytest.raises(InvalidEmbedding):
        ModelRouting.embedding_space(replace(CANDIDATE, config={}))
    with pytest.raises(InvalidEmbedding):
        ModelRouting.embedding_space(replace(CANDIDATE, config={"dimensions": 16_001}))
    assert ModelRouting.embedding_space(replace(CANDIDATE, config={"dimensions": 16_000})).dimensions == 16_000
    for bad in ([1.0], [0.0, 0.0], [float("nan"), 1.0], [float("inf"), 1.0], [1e-40, 0], [1e40, 0]):
        with pytest.raises(InvalidEmbedding):
            space.vector(bad)


def test_overview_reports_only_current_authorized_vectors_and_detects_configuration_change(isolated_store) -> None:
    async def scenario() -> None:
        candidate_list = [CANDIDATE]
        authorization_available = True

        async def candidates() -> list[Candidate]:
            return candidate_list

        def java(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/internal/v1/knowledge/auth/validate"
            if not authorization_available:
                return java_response(None, status=503, code="KNOWLEDGE_UNAVAILABLE")
            items = json.loads(request.content)["items"]
            return java_response({"items": [
                {**item, "authorized": True, "title": "Saved",
                 "currentChangeSeq": 1 if item["sourceId"] == 42 else 2}
                for item in items
            ]})

        async with isolated_store() as store, httpx.AsyncClient(transport=httpx.MockTransport(java)) as java_http:
            routing = ModelRouting(java_http)
            current_space = routing.embedding_space(CANDIDATE)
            reader = KnowledgeOverviewReader(store, routing, candidates, KnowledgeClient(java_http, "http://java", TOKEN))
            empty = await reader.read()
            assert empty.status == "EMPTY" and empty.active_space is None
            assert empty.configured_space is not None
            assert empty.configured_space.preprocess_version == STRUCTURED_PREPROCESS_VERSION
            assert empty.configured_space.fingerprint == routing.embedding_space(
                CANDIDATE, STRUCTURED_PREPROCESS_VERSION,
            ).space_key.hex()
            for source_id in (42, 43):
                projection = {**document("# Body"), "documentId": source_id}
                chunks = legacy_chunks(source_id, projection)
                await apply_online(
                    store,
                    claim(1, projection, source_id=source_id), current_space,
                    [PreparedChunk(chunk, current_space.vector([1, 0])) for chunk in chunks],
                )
            await apply_online(store, claim(2, action=2, source_id=44))
            settings = Settings.model_validate({
                "ai_database_url": "postgresql://unused@localhost/unused", "ai_server_token": TOKEN,
            })
            app = create_app(settings)
            app.state.knowledge_overview = reader
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://ai",
            ) as client:
                path = "/internal/v1/knowledge/vector-space"
                assert (await client.get(path)).status_code == 401
                headers = {"Authorization": f"Bearer {TOKEN}"}
                ready = (await client.get(path, headers=headers)).json()
                assert ready["status"] == "AVAILABLE"
                assert ready["retrievableDocuments"] == 1
                assert ready["activeSpace"]["fingerprint"] == current_space.space_key.hex()
                assert ready["storedSpaces"] == [{"fingerprint": current_space.space_key.hex(), "documents": 2}]

                changed = replace(CANDIDATE, model_revision=3)
                candidate_list[:] = [changed, CANDIDATE]
                with_previous = (await client.get(path, headers=headers)).json()
                assert with_previous["status"] == "CONFIGURATION_CHANGED"
                assert with_previous["retrievableDocuments"] == 1
                assert with_previous["configuredSpace"]["modelRevision"] == 3

                candidate_list[:] = [changed]
                without_previous = (await client.get(path, headers=headers)).json()
                assert without_previous["status"] == "CONFIGURATION_CHANGED"
                assert without_previous["activeSpace"]["fingerprint"] == current_space.space_key.hex()
                assert without_previous["retrievableDocuments"] == 0

                candidate_list[:] = [CANDIDATE]
                authorization_available = False
                unavailable = await client.get(path, headers=headers)
                assert unavailable.status_code == 503
                assert unavailable.json()["code"] == "KNOWLEDGE_UNAVAILABLE"

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_embedding_batch_matches_provider_indexes() -> None:
    async def scenario() -> None:
        indexes: list[int | None] = [1, 0]
        response_model = CANDIDATE.model_key
        fallback = replace(CANDIDATE, model_id=2, model_key="fallback")
        dispatched = []

        def provider(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content)
            assert body["input"] == ["first", "second"]
            dispatched.append(body["model"])
            return httpx.Response(200, json={
                "object": "list", "model": response_model,
                "usage": {"prompt_tokens": 2, "total_tokens": 2},
                "data": [
                    {"object": "embedding", "embedding": [1.0, float(index or 0)],
                     **({"index": index} if index is not None else {})}
                    for index in indexes
                ],
            })

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            routing = ModelRouting(http)
            results = await routing.embed_batch([CANDIDATE], ["first", "second"])
            assert [result.vector.to_list() for result in results] == [[1.0, 0.0], [1.0, 1.0]]
            assert all(result.space_key == routing.embedding_space(CANDIDATE).space_key for result in results)
            indexes[:] = [1, 1]
            with pytest.raises(InvalidEmbedding, match="indexes"):
                await routing.embed_batch([CANDIDATE, fallback], ["first", "second"])
            indexes[:] = [0]
            with pytest.raises(InvalidEmbedding, match="indexes"):
                await routing.embed_batch([CANDIDATE, fallback], ["first", "second"])
            indexes[:] = [0, None]
            with pytest.raises(InvalidEmbedding, match="indexes"):
                await routing.embed_batch([CANDIDATE, fallback], ["first", "second"])
            indexes[:] = [0, 1]
            response_model = "wrong-deployment"
            with pytest.raises(InvalidEmbedding, match="model"):
                await routing.embed_batch([CANDIDATE, fallback], ["first", "second"])
            assert dispatched == [CANDIDATE.model_key] * 5
            assert routing.available([CANDIDATE, fallback]) == [CANDIDATE, fallback]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_java_url_default_and_explicit_blank(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/test")
    monkeypatch.setenv("AI_SERVER_TOKEN", TOKEN)
    monkeypatch.delenv("JAVA_BACKEND_BASE_URL", raising=False)
    assert str(Settings(_env_file=None).java_base_url) == "http://127.0.0.1:9333/"  # pyright: ignore[reportCallIssue]
    monkeypatch.setenv("JAVA_BACKEND_BASE_URL", "")
    assert Settings(_env_file=None).java_base_url is None  # pyright: ignore[reportCallIssue]


def embed_response(request: httpx.Request, batches: list[list[str]]) -> httpx.Response:
    body = json.loads(request.content)
    inputs = body["input"]
    dimensions = body["dimensions"]
    batches.append(inputs)
    return httpx.Response(200, json={
        "object": "list", "model": body["model"], "usage": {"prompt_tokens": 3, "total_tokens": 3},
        "data": [
            {"object": "embedding", "index": i, "embedding": [1.0] + [0.0] * (dimensions - 1)}
            for i in range(len(inputs))
        ],
    })


def test_worker_embeds_all_new_chunks_within_provider_batch_limit(isolated_store) -> None:
    async def scenario() -> None:
        paragraphs = [f"## 段落 {index}\n\n正文 {index}" for index in range(23)]
        batches: list[list[str]] = []
        vectors = {
            f"# 标题 > ## 段落 {index}\n\n正文 {index}": [1.0, float(index)] for index in range(23)
        }

        def respond(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content)
            inputs = body["input"]
            batches.append(inputs)
            if len(inputs) > 10:
                return httpx.Response(400, json={"error": {"message": "Batch size exceeds 10."}})
            return httpx.Response(200, json={
                "object": "list", "model": body["model"],
                "usage": {"prompt_tokens": len(inputs), "total_tokens": len(inputs)},
                "data": [
                    {"object": "embedding", "index": index, "embedding": vectors[chunk]}
                    for index, chunk in enumerate(inputs)
                ],
            })

        async def candidates() -> list[Candidate]:
            return [CANDIDATE]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(respond),
        ) as provider:
            worker = KnowledgeWorker(
                KnowledgeClient(provider, "http://java", TOKEN), store, ModelRouting(provider),
                candidates, lambda: 0, threshold=4, poll_seconds=1,
            )
            count, _ = await worker.apply(claim(1, document("\n\n".join(paragraphs))))
            assert count == len(paragraphs)
            assert len(batches) > 1
            assert all(0 < len(batch) <= 10 for batch in batches)
            assert [chunk for batch in batches for chunk in batch] == list(vectors)
            async with store.engine.connect() as connection:
                rows = (await connection.execute(text("""
                    SELECT ordinal, chunk_text, embedding::text FROM knowledge_chunk
                    WHERE source_id=42 AND change_seq=1 AND cleared_at IS NULL ORDER BY ordinal
                """))).all()
            assert [(ordinal, chunk, json.loads(vector)) for ordinal, chunk, vector in rows] == [
                (ordinal, chunk, vector) for ordinal, (chunk, vector) in enumerate(vectors.items())
            ]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_rebuilds_new_generations_and_preserves_retention_and_revocation(isolated_store) -> None:
    async def scenario() -> None:
        batches: list[list[str]] = []
        callbacks = []
        current = CANDIDATE

        def java(request: httpx.Request) -> httpx.Response:
            assert request.headers["Authorization"] == f"Bearer {TOKEN}"
            operation = request.url.path.rsplit("/", 1)[-1]
            callbacks.append((operation, json.loads(request.content)))
            if operation == "fail":
                return java_response({"status": "terminal", "attemptCount": 1})
            return java_response({"status": "completed", "alreadyApplied": False})

        async def candidates() -> list[Candidate]:
            return [current]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: embed_response(request, batches)),
        ) as provider, httpx.AsyncClient(transport=httpx.MockTransport(java)) as backend:
            worker = KnowledgeWorker(
                KnowledgeClient(backend, "http://java", TOKEN), store, ModelRouting(provider),
                candidates, lambda: 0, threshold=4, poll_seconds=1,
            )
            first = claim(1, document("a\n\nb\n\nc"))
            await worker.handle(first)
            await worker.handle(claim(2, document("a\n\nx\n\nc")))
            await worker.handle(claim(3, document("c\n\na\n\nx\n\nx")))
            assert batches == [
                ["# 标题\n\na\n\nb\n\nc"], ["# 标题\n\na\n\nx\n\nc"], ["# 标题\n\nc\n\na\n\nx\n\nx"],
            ]
            assert [body["chunkCount"] for op, body in callbacks if op == "complete"] == [1, 1, 1]
            async with store.engine.connect() as session:
                assert (await session.execute(text("""
                    SELECT DISTINCT change_seq FROM knowledge_chunk
                    WHERE source_id=42 AND cleared_at IS NULL ORDER BY change_seq
                """))).scalars().all() == [3]
            await worker.handle(claim(4, action=2))
            async with store.engine.connect() as session:
                assert (await session.execute(text("""
                    SELECT DISTINCT change_seq FROM knowledge_chunk
                    WHERE source_id=42 AND cleared_at IS NULL
                """))).scalars().all() == [3]
            await worker.handle(claim(5, document("c\n\na\n\nx\n\nx")))
            assert len(batches) == 4
            current = replace(current, model_revision=3, config={"dimensions": 3})
            await worker.handle(claim(6, document("c\n\na\n\nx\n\nx")))
            assert len(batches) == 4
            assert callbacks[-1][0] == "fail" and callbacks[-1][1]["errorKind"] == 2
            await worker.handle(claim(5, document("conflicting committed sequence")))
            assert callbacks[-1][0] == "fail"
            assert callbacks[-1][1]["errorKind"] == 3
            assert callbacks[-1][1]["permanent"] is True
            bad_hash = claim(7, document("c")).model_copy(update={"projection_hash": "0" * 64})
            await worker.handle(bad_hash)
            assert callbacks[-1][1]["errorKind"] == 3
            await worker.handle(claim(8, action=3))
            await worker.handle(claim(8, action=3))
            async with store.engine.connect() as session:
                assert await session.scalar(text("""
                    SELECT count(*) FROM knowledge_chunk
                    WHERE source_id=42 AND chunk_text IS NOT NULL
                """)) == 0
                assert await session.scalar(text("""
                    SELECT count(*) FROM knowledge_chunk WHERE source_id=42
                """)) == 4
            assert await indexed_keys(store) == set()

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize("route_changed", [False, True], ids=["unavailable", "changed-space"])
def test_worker_reclaims_committed_build_without_routing(isolated_store, route_changed: bool) -> None:
    async def scenario() -> None:
        batches: list[list[str]] = []
        completions: list[dict] = []
        current = [CANDIDATE]
        route_checks = 0

        async def candidates() -> list[Candidate]:
            nonlocal route_checks
            route_checks += 1
            return current

        def java(request: httpx.Request) -> httpx.Response:
            assert request.url.path.endswith("/complete")
            completions.append(json.loads(request.content))
            if len(completions) == 1:
                raise httpx.ConnectError("Completion callback unavailable.")
            return java_response({"status": "completed", "alreadyApplied": False})

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: embed_response(request, batches)),
        ) as provider, httpx.AsyncClient(transport=httpx.MockTransport(java)) as backend:
            worker = KnowledgeWorker(
                KnowledgeClient(backend, "http://java", TOKEN), store, ModelRouting(provider),
                candidates, lambda: 0, threshold=4, poll_seconds=1,
            )
            projection = document("a\n\nb")
            first = claim(1, projection)
            with pytest.raises(httpx.ConnectError):
                await worker.handle(first)

            current = [replace(CANDIDATE, model_revision=3)] if route_changed else []
            reclaimed = claim(1, projection)
            await worker.handle(reclaimed)

            assert await indexed_keys(store) == {
                ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION).space_key
            }
            assert batches == [["# 标题\n\na\n\nb"]]
            assert route_checks == 1
            assert [body["chunkCount"] for body in completions] == [1, 1]
            assert [body["leaseToken"] for body in completions] == [
                str(first.lease_token), str(reclaimed.lease_token),
            ]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize("stale", [False, True], ids=["conflicting-payload", "stale-sequence"])
def test_worker_rejects_build_before_routing(isolated_store, stale: bool) -> None:
    async def scenario() -> None:
        batches: list[list[str]] = []
        route_checks = 0

        async def candidates() -> list[Candidate]:
            nonlocal route_checks
            route_checks += 1
            return [CANDIDATE]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: embed_response(request, batches)),
        ) as provider, httpx.AsyncClient() as backend:
            worker = KnowledgeWorker(
                KnowledgeClient(backend, "http://java", TOKEN), store, ModelRouting(provider),
                candidates, lambda: 0, threshold=4, poll_seconds=1,
            )
            projection = document("body")
            count, _ = await worker.apply(claim(2, projection))
            assert count == 1

            if stale:
                replayed = claim(1, document("old body"))
                error = StaleSequenceError
            else:
                replayed = claim(2, document("changed body"))
                error = KnowledgeValidationError
            with pytest.raises(error):
                await worker.apply(replayed)

            assert route_checks == 1
            assert batches == [["# 标题\n\nbody"]]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_store_keeps_the_same_source_and_generation_in_both_spaces(isolated_store) -> None:
    async def scenario() -> None:
        projection = document("a\n\nb")
        work = claim(1, projection)
        chunks = legacy_chunks(work.source_id, projection)
        first = ModelRouting.embedding_space(CANDIDATE)
        second = ModelRouting.embedding_space(replace(CANDIDATE, model_revision=3))
        async with isolated_store() as store:
            assert await apply_online(store, work, first, [
                PreparedChunk(chunk, first.vector([1, 0])) for chunk in chunks
            ]) == 2
            assert await store.apply(work, second, [
                PreparedChunk(chunk, second.vector([0, 1])) for chunk in chunks
            ], offline=True) == 2
            assert await indexed_keys(store) == {first.space_key, second.space_key}
            assert (await store.pointer()).space_key == first.space_key
            with pytest.raises(KnowledgeValidationError):
                await apply_online(store, claim(1, action=2))

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_atomic_activation_races(isolated_store) -> None:
    async def scenario() -> None:
        space = ModelRouting.embedding_space(CANDIDATE)
        chunks = [
            PreparedChunk(chunk, space.vector([1, 0]))
            for chunk in legacy_chunks(42, document("a\n\nb"))
        ]
        async with isolated_store() as store:
            first = claim(1, source_id=44)
            second = claim(2, source_id=44)
            await asyncio.gather(
                apply_online(store, first, space, chunks),
                apply_online(store, second, space, chunks),
                return_exceptions=True,
            )
            assert await apply_online(store, second, space, chunks) == 2
            with pytest.raises(StaleSequenceError):
                await apply_online(store, first, space, chunks)
            await asyncio.gather(
                apply_online(store, claim(3, source_id=44), space, chunks),
                apply_online(store, claim(4, action=2, source_id=44)),
                return_exceptions=True,
            )
            with pytest.raises(StaleSequenceError):
                await apply_online(store, claim(3, source_id=44), space, chunks)
            assert await apply_online(store, claim(5, source_id=44), space, chunks) == 2
            async with store.engine.begin() as session:
                # 第二个块写入失败，状态指针和同语句首块都必须回滚。
                await session.execute(text("""
                    INSERT INTO knowledge_chunk
                      (source_type,source_id,change_seq,ordinal,space_key,cleared_at)
                    VALUES (1,44,6,1,:space,now())
                """), {"space": space.space_key})
            with pytest.raises(IntegrityError):
                await apply_online(store, claim(6, source_id=44), space, chunks)
            async with store.engine.begin() as session:
                assert await session.scalar(text("""
                    SELECT count(*) FROM knowledge_chunk WHERE source_id=44 AND change_seq=6
                """)) == 1

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_worker_renews_while_waiting_and_withdrawal_bypasses_load(isolated_store, monkeypatch) -> None:
    assert worker_module.RENEW_INTERVAL == 40
    monkeypatch.setattr(worker_module, "RENEW_INTERVAL", 0.01)
    monkeypatch.setattr(worker_module, "YIELD_INTERVAL", 0.01)

    async def scenario() -> None:
        work = claim(1, document("公开文档"))
        withdrawal = claim(2, action=3)
        batches: list[list[str]] = []
        renewed = asyncio.Event()
        active = 4
        operations = []

        def java(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content)
            op = request.url.path.rsplit("/", 1)[-1]
            operations.append(op)
            if op == "claims":
                assert body == {"workerId": "test-worker", "limit": 1, "sourceTypes": [1]}
                return java_response({"claims": [work.model_dump(mode="json")]})
            assert body["sourceType"] == 1 and body["sourceId"] == 42
            if op == "renew":
                expected = {1: work, 2: withdrawal}[body["changeSeq"]]
                assert body["leaseToken"] == str(expected.lease_token)
                renewed.set()
                return java_response({"leaseUntil": future_lease()})
            return java_response({"status": "completed", "alreadyApplied": False})

        async def candidates() -> list[Candidate]:
            return [CANDIDATE]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: embed_response(request, batches)),
        ) as provider, httpx.AsyncClient(transport=httpx.MockTransport(java)) as backend:
            client = KnowledgeClient(backend, "http://java", TOKEN)
            received = await client.claim("test-worker")
            assert received.claims == [work]
            worker = KnowledgeWorker(
                client, store, ModelRouting(provider), candidates, lambda: active,
                threshold=4, poll_seconds=1,
            )
            task = asyncio.create_task(worker.handle(work))
            await asyncio.wait_for(renewed.wait(), 1)
            assert batches == [] and not task.done()
            active = 0
            await asyncio.wait_for(task, 1)
            assert batches == [["# 标题\n\n公开文档"]]
            active = 4
            await asyncio.wait_for(worker.handle(withdrawal), 1)
            assert operations.count("complete") == 2
            space = ModelRouting.embedding_space(CANDIDATE)
            assert await store.retrieve(query=EmbeddingResult(space.vector([1, 0]), space)) == []

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_retrieve_keeps_vectors_at_cosine_distance_threshold(isolated_store) -> None:
    async def scenario() -> None:
        space = ModelRouting.embedding_space(replace(CANDIDATE, config={"dimensions": 5}))
        projection = document("below\n\nat\n\nabove")
        chunks = legacy_chunks(42, projection)
        # 临界向量的模长为 20，余弦距离为 1 - 7/20 = 0.65。
        vectors = [[7.0001, 17, 7, 3, 2], [7, 17, 7, 3, 2], [6.9999, 17, 7, 3, 2]]
        query = EmbeddingResult(space.vector([1, 0, 0, 0, 0]), space)
        async with isolated_store() as store:
            await apply_online(store, claim(1, projection), space, [
                PreparedChunk(chunk, space.vector(vector))
                for chunk, vector in zip(chunks, vectors, strict=True)
            ])
            assert [hit.ordinal for hit in await store.retrieve(query=query)] == [0, 1]
            assert [hit.ordinal for hit in await store.retrieve(query=query, max_distance=0.6501)] == [0, 1, 2]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize(("allowed", "response_order"), [
    ({1}, (2, 1)), ({1, 2}, (2, 1)), ({1, 2}, (1, 2)),
])
def test_rag_selects_generation_before_top_six(
    isolated_store, allowed: set[int], response_order: tuple[int, ...],
) -> None:
    async def scenario() -> None:
        space = ModelRouting.embedding_space(CANDIDATE)

        def java(request: httpx.Request) -> httpx.Response:
            items = {item["changeSeq"]: item for item in json.loads(request.content)["items"]}
            assert set(items) == {1, 2}
            return java_response({"items": [{
                **items[seq], "authorized": seq in allowed,
                "currentChangeSeq": 2, "readyChangeSeq": 1, "title": "经过授权",
            } for seq in response_order]})

        async with isolated_store() as store, httpx.AsyncClient(transport=httpx.MockTransport(java)) as http:
            closest = 2 if allowed == {1} else 1
            for seq in (1, 2):
                vector = [1, 0] if seq == closest else [3, 4]
                projection = document("\n\n".join(f"版本 {seq} 段落 {i}" for i in range(24)))
                await apply_online(store, claim(seq, projection), space, [
                    PreparedChunk(chunk, space.vector(vector)) for chunk in legacy_chunks(42, projection)
                ])
            # 错误维度的存量行必须在距离计算前过滤，即使空间标识相同。
            async with store.engine.begin() as connection:
                await connection.execute(text("""
                    UPDATE knowledge_chunk SET embedding = CAST('[1,0,0]' AS public.vector)
                    WHERE source_id = 42 AND change_seq = 2 AND ordinal = 7
                """))
            hits = await store.retrieve(query=EmbeddingResult(space.vector([1, 0]), space))
            assert len(hits) == 26
            assert [item.source.change_seq for item in hits[:6]] == [closest] * 6
            verified = await validate_knowledge(KnowledgeClient(http, "http://java", TOKEN), hits)
            assert [item.evidence.source.change_seq for item in verified] == [max(allowed)] * 6
            assert [item.evidence.ordinal for item in verified] == list(range(6))

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_validate_deduplicates_before_sending_at_most_fifty_versions_per_request() -> None:
    async def scenario() -> None:
        batches: list[list[int]] = []

        def java(request: httpx.Request) -> httpx.Response:
            assert request.url.path.endswith("/auth/validate")
            items = json.loads(request.content)["items"]
            assert 0 < len(items) <= 50
            batches.append([item["sourceId"] for item in items])
            return java_response({"items": [{**item, "authorized": True} for item in items]})

        versions = [SourceVersion(source_type=1, source_id=i, change_seq=1) for i in range(1, 112)]
        async with httpx.AsyncClient(transport=httpx.MockTransport(java)) as http:
            decisions = await KnowledgeClient(http, "http://java", TOKEN).validate(versions + versions[:10])
        assert [len(batch) for batch in batches] == [50, 50, 11]
        assert [item.key for item in decisions] == [item.key for item in versions]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_release_follows_confirmed_sequence_and_preserves_withdrawal_payload(isolated_store) -> None:
    async def scenario() -> None:
        batches: list[list[str]] = []
        ack = "invalid"

        def java(request: httpx.Request) -> httpx.Response:
            assert request.url.path.endswith("/complete")
            if ack == "invalid":
                return java_response({"status": "completed", "alreadyApplied": False}, code="UNAVAILABLE")
            if ack == "stale":
                return java_response(None, status=409, code="LEASE_EXPIRED_OR_SUPERSEDED")
            return java_response({"status": "completed", "alreadyApplied": False})

        async def candidates() -> list[Candidate]:
            return [CANDIDATE]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: embed_response(request, batches)),
        ) as provider, httpx.AsyncClient(transport=httpx.MockTransport(java)) as backend:
            async def live_sequences() -> list[int]:
                async with store.engine.connect() as connection:
                    return list((await connection.execute(text("""
                        SELECT DISTINCT change_seq FROM knowledge_chunk
                        WHERE source_id=42 AND cleared_at IS NULL ORDER BY change_seq
                    """))).scalars())

            worker = KnowledgeWorker(
                KnowledgeClient(backend, "http://java", TOKEN), store, ModelRouting(provider),
                candidates, lambda: 0, threshold=4, poll_seconds=1,
            )
            await worker.apply(claim(1, document("old")))
            second = claim(2, document("second"))
            with pytest.raises(ValidationError):
                await worker.handle(second)
            assert await live_sequences() == [1, 2]

            ack = "stale"
            await worker.handle(claim(3, document("third")))
            assert await live_sequences() == [1, 2, 3]
            # 代 2 的完成回执晚于代 3 入库，只清确认代之前的载荷。
            await store.release(second, ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION).space_key)
            assert await live_sequences() == [2, 3]

            ack = "confirmed"
            fourth = claim(4, document("confirmed"))
            await worker.handle(fourth)
            assert await live_sequences() == [4]
            await worker.handle(claim(5, action=2))
            await store.release(fourth, ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION).space_key)
            assert await live_sequences() == [4]
            assert await indexed_keys(store) == set()
            await worker.handle(claim(6, action=3))
            assert await live_sequences() == []

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_rag_stream_authorization_and_fallback(isolated_store, caplog: pytest.LogCaptureFixture) -> None:
    from chat_provider import chat_sse, search_frames

    caplog.set_level(logging.INFO, logger="app.knowledge.rag")

    async def scenario() -> None:
        batches: list[list[str]] = []
        events: list[str] = []
        system_prompts: list[str] = []
        user_prompts: list[str] = []
        mode = "retry"
        answer = ""
        seen = 0
        request_id = uuid4()
        space = ModelRouting.embedding_space(CANDIDATE)
        other = ModelRouting.embedding_space(replace(CANDIDATE, config={"dimensions": 3}))

        def provider(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/embeddings"):
                events.append("embed")
                return embed_response(request, batches)
            payload = json.loads(request.content)
            messages = payload["messages"]
            system_prompts.append(messages[0]["content"])
            user_prompts.append(messages[-1]["content"])
            if "tools" in payload:
                events.append("route")
                assert messages[2]["content"] == "旧消息中的来源卡"
                if "你是谁？" not in messages[-1]["content"]:
                    return chat_sse(*search_frames('{"query":"数据库设计"}'))
            else:
                events.append("generate")
                assert messages[2]["content"] == "旧消息中的来源卡"
            return chat_sse(({"content": answer}, "stop"))

        def java(request: httpx.Request) -> httpx.Response:
            nonlocal seen
            if request.url.path.endswith("/site-catalog"):
                events.append("catalog")
                return java_response({"blogs": [{"title": "目录条目", "tags": []}], "projects": [], "profile": None})
            seen += 1
            events.append("validate")
            assert request.url.path == "/internal/v1/knowledge/auth/validate"
            assert request.extensions["timeout"]["connect"] == 1.0
            assert request.extensions["timeout"]["read"] == 1.5
            items = json.loads(request.content)["items"]
            if mode == "ordered":
                slugs = {61: "z-first", 62: "a-second", 63: " ", 64: None, 65: "private-slug"}
                assert {item["sourceId"] for item in items} == set(slugs)
                return java_response({"items": [{
                    **item, "authorized": True, "currentChangeSeq": item["changeSeq"],
                    "title": "授权文档", "slug": slugs[item["sourceId"]],
                    "visibilityLevel": 2 if item["sourceId"] == 65 else 1,
                } for item in reversed(items)]})
            assert len(items) == 1
            if mode == "timeout":
                raise httpx.ReadTimeout("never log this original error")
            if mode == "retry" and seen == 1:
                raise httpx.ConnectError("transient")
            item = items[0]
            assert item["sourceType"] == 1 and item["sourceId"] == 50
            return java_response({"items": [{
                **item, "authorized": mode != "withdrawn",
                "currentChangeSeq": {"withdrawn": 2, "stale": 2, "ready": 2, "zombie": 3}.get(mode, 1),
                "readyChangeSeq": {"ready": 1, "zombie": 2}.get(mode),
                "title": "确认标题", "slug": "verified-slug", "visibilityLevel": 1,
            }]}, code="UNAVAILABLE" if mode == "invalid-envelope" else "OK")

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(provider),
        ) as model_http, httpx.AsyncClient(transport=httpx.MockTransport(java)) as java_http:
            async def candidates() -> list[Candidate]:
                return [CANDIDATE]

            async def add(source_id, data, embedding_space, vector):
                pointer = await store.pointer()
                await store.apply(
                    claim(1, source_id=source_id), embedding_space,
                    [PreparedChunk(chunk, embedding_space.vector(vector)) for chunk in legacy_chunks(source_id, data)],
                    expected_key=pointer.space_key,
                    offline=pointer.space_key not in (None, embedding_space.space_key),
                )

            await add(50, {"documentId": 50, "title": "Doc", "markdown": "verified-body", "tags": []}, space, [3, 4])
            await add(51, {"documentId": 51, "title": "Other", "markdown": "wrong-space", "tags": []}, other, [1, 0, 0])
            await add(52, {"documentId": 52, "title": "Far", "markdown": "unrelated-body", "tags": []}, space, [0, 1])
            async with store.engine.begin() as connection:
                await connection.execute(text("""
                    INSERT INTO knowledge_source_state
                      (source_type, source_id, change_seq, is_active, space_key, chunk_count)
                    SELECT 2, source_id, change_seq, is_active, space_key, chunk_count
                    FROM knowledge_source_state WHERE source_type=1 AND source_id=50
                """))
                await connection.execute(text("""
                    INSERT INTO knowledge_chunk
                      (source_type, source_id, change_seq, ordinal, space_key, chunk_text, embedding)
                    SELECT 2, source_id, change_seq, ordinal, space_key, chunk_text, embedding
                    FROM knowledge_chunk WHERE source_type=1 AND source_id=50
                """))
            routing = ModelRouting(model_http)
            rag = KnowledgeRag(store, KnowledgeClient(java_http, "http://java", TOKEN), candidates)
            chat_candidate = replace(CANDIDATE, model_id=10, model_key="chat", config={})
            from app.workflow.chat_graph import HistoryEntry

            async def run(question: str, expected_sources: list[str], reply: str = "回答", *,
                          expected_text: str | None = None) -> None:
                nonlocal answer
                answer = reply
                configured = ConfiguredChat(routing, [chat_candidate], knowledge=rag)
                state = ChatState(
                    execution_id=2, request_id=request_id, question=question, persona="",
                    history=[
                        HistoryEntry(role="user", text="旧问题"),
                        HistoryEntry(role="assistant", text="旧消息中的来源卡"),
                    ],
                )
                assert "".join([piece async for piece in configured.stream(state)]) == V2_HEADER + (expected_text or reply)
                assert configured.sources == expected_sources

            await run("站内项目的数据库设计", ["verified-slug"], "回答 {{cite:verified-slug}}", expected_text=f"回答 {REF1}")
            assert events == ["catalog", "route", "embed", "validate", "validate", "generate"]
            assert "目录条目" in system_prompts[-2] and system_prompts[-2] == system_prompts[-1]
            assert "博客正文检索（search_knowledge）：found" in user_prompts[-1]
            assert all(value in user_prompts[-1] for value in ("verified-body", "确认标题", '"citation": "{{cite:verified-slug}}"'))
            assert "verified-body" not in system_prompts[-1]
            assert "verified-slug" not in system_prompts[-1]
            assert "wrong-space" not in user_prompts[-1]
            assert "unrelated-body" not in user_prompts[-1]
            for mode in ("timeout", "withdrawn", "stale", "invalid-envelope"):
                events.clear()
                await run("继续说一下数据库设计", [])
                assert events == ["catalog", "route", "embed", "validate", "generate"]
                status = "unavailable" if mode in ("timeout", "invalid-envelope") else "empty"
                assert f"博客正文检索（search_knowledge）：{status}" in user_prompts[-1]
                assert "verified-body" not in user_prompts[-1]
            # 常规修订期间新版本尚未入库，旧生效版本继续可引用，改文不出现检索空窗。
            mode = "ready"
            events.clear()
            await run("数据库设计", ["verified-slug"], "回答 {{cite:verified-slug}}", expected_text=f"回答 {REF1}")
            assert events == ["catalog", "route", "embed", "validate", "generate"] and "verified-body" in user_prompts[-1]
            # 既不是当前序号也不是生效序号的僵尸代际仍被严格拒绝。
            mode = "zombie"
            events.clear()
            await run("数据库设计", [])
            assert events == ["catalog", "route", "embed", "validate", "generate"]
            assert "verified-body" not in user_prompts[-1]
            mode = "authorized"
            events.clear()
            await run("介绍一下站长", ["verified-slug"], "回答 {{cite:verified-slug}}", expected_text=f"回答 {REF1}")
            assert events == ["catalog", "route", "embed", "validate", "generate"] and "verified-body" in user_prompts[-1]
            events.clear()
            await run("你是谁？", [])
            assert events == ["catalog", "route"]
            await apply_online(store, claim(2, action=3, source_id=50))
            events.clear()
            await run("数据库设计", [])
            assert events == ["catalog", "route", "embed", "generate"]
            assert "unrelated-body" not in user_prompts[-1]
            await apply_online(store, claim(2, action=3, source_id=52))
            assert await indexed_keys(store) == {other.space_key}
            events.clear()
            await run("数据库设计", [])
            assert events == ["catalog", "route", "generate"]

            mode = "ordered"
            for source_id in (61, 62, 63, 64, 65):
                markdown = "第一段\n\n第二段" if source_id == 61 else f"短文-{source_id}"
                await add(source_id, {
                    "documentId": source_id, "title": "Doc", "markdown": markdown, "tags": [],
                }, space, [1, 0])
            await run("数据库设计", ["z-first", "a-second"], "回答 {{cite:z-first}} {{cite:a-second}}", expected_text=f"回答 {REF1} {REF2}")
            records = [json.loads(line) for line in user_prompts[-1].splitlines() if line.startswith("{")]
            assert [record["citation"] for record in records[:3]] == ["{{cite:z-first}}", "{{cite:z-first}}", "{{cite:a-second}}"]
            assert records[-1]["text"].endswith("短文-65")
            assert records[-1]["citation"] == "仅背景参考（不可输出引用标记或链接）"
            assert "private-slug" not in user_prompts[-1] and "private-slug" not in system_prompts[-1]
            assert str(request_id) in caplog.text
            assert all(f"stage={stage}" in caplog.text for stage in ("retrieve", "validate", "generate"))
            assert "verified-body" not in caplog.text
            assert "never log this original error" not in caplog.text

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_worker_stale_sequence_409_and_renew_retry(isolated_store, monkeypatch) -> None:
    monkeypatch.setattr(worker_module, "RENEW_INTERVAL", 0.01)
    monkeypatch.setattr(worker_module, "RENEW_RETRY_INTERVAL", 0.01)
    monkeypatch.setattr(worker_module, "RENEW_SAFETY_MARGIN", 0.05)
    monkeypatch.setattr(worker_module, "YIELD_INTERVAL", 0.01)

    async def scenario() -> None:
        batches: list[list[str]] = []
        ops: list[str] = []
        renew_calls = 0
        renew_ok = asyncio.Event()
        active = 4
        complete_409 = False
        renew_401 = False

        def java(request: httpx.Request) -> httpx.Response:
            nonlocal renew_calls
            op = request.url.path.rsplit("/", 1)[-1]
            ops.append(op)
            if op == "renew":
                renew_calls += 1
                if renew_401:
                    return java_response(None, status=401, code="UNAUTHORIZED", message="bad token")
                if renew_calls == 1:
                    raise httpx.ConnectError("transient renew error")
                renew_ok.set()
                return java_response({"leaseUntil": future_lease()})
            if op in {"complete", "fail"} and complete_409:
                return java_response(None, status=409, code="LEASE_EXPIRED_OR_SUPERSEDED", message="stale")
            if op == "fail":
                return java_response({"status": "retryScheduled", "attemptCount": 1})
            return java_response({"status": "completed", "alreadyApplied": False})

        async def candidates() -> list[Candidate]:
            return [CANDIDATE]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: embed_response(request, batches)),
        ) as provider, httpx.AsyncClient(transport=httpx.MockTransport(java)) as backend:
            worker = KnowledgeWorker(
                KnowledgeClient(backend, "http://java", TOKEN), store, ModelRouting(provider),
                candidates, lambda: active, threshold=4, poll_seconds=1,
            )
            # 1) 瞬时续租失败在安全余量内重试并成功，不中止构建。
            work = claim(2, document("body-v2"))
            task = asyncio.create_task(worker.handle(work))
            await asyncio.wait_for(renew_ok.wait(), 1)
            active = 0
            await asyncio.wait_for(task, 1)
            assert renew_calls >= 2
            assert ops.count("complete") == 1

            # 2) 固定凭据 401 不可重试，首次失败即中止构建并上报 fail(4)。
            ops.clear()
            renew_calls = 0
            renew_401 = True
            active = 4
            await asyncio.wait_for(worker.handle(claim(5, document("body-v5"))), 1)
            assert renew_calls == 1
            assert [op for op in ops if op != "renew"] == ["fail"]
            renew_401 = False
            active = 0

            # 3) 过期 change_seq 不得发送 complete ACK 或 fail。
            ops.clear()
            await worker.handle(claim(1, document("body-v1")))
            assert [op for op in ops if op != "renew"] == []

            # 4) complete / fail 返回 409 时按租约失效安静返回，不抛异常。
            complete_409 = True
            ops.clear()
            await worker.handle(claim(3, document("body-v3")))
            assert [op for op in ops if op != "renew"] == ["complete"]
            ops.clear()
            bad = claim(4, document("body-v4")).model_copy(update={"projection_hash": "0" * 64})
            await worker.handle(bad)
            assert [op for op in ops if op != "renew"] == ["fail"]

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_upgrade_0015_keeps_v1_config_and_backfills_inactive_space(database: tuple[str, str]) -> None:
    url, _ = database
    schema = f"knowledge_migration_{uuid4().hex}"
    env = {**os.environ, "DATABASE_URL": url, "AI_DB_SCHEMA": schema, "AI_SERVER_TOKEN": TOKEN}
    space = ModelRouting.embedding_space(CANDIDATE)
    with Connection.connect(url, autocommit=True) as connection:
        try:
            subprocess.run([sys.executable, "-m", "alembic", "upgrade", "0015"], env=env, check=True, timeout=90)
            connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
            connection.execute("""
                INSERT INTO model_provider (id, title, provider_code, base_url, api_protocol, api_key)
                OVERRIDING SYSTEM VALUE VALUES (1, 'Test', 'test', %s, 1, 'migration-test')
            """, (CANDIDATE.base_url,))
            connection.execute("""
                INSERT INTO model_config
                    (id, model_provider_id, model_type, model_key, model_nickname, config, revision, is_active)
                OVERRIDING SYSTEM VALUE VALUES (1, 1, 2, 'embed-test', 'Test', '{"dimensions": 2}', 2, true)
            """)
            connection.execute("INSERT INTO model_route (type, model_config_id, position) VALUES (2, 1, 1)")
            connection.execute("""
                INSERT INTO knowledge_source_state
                    (source_type, source_id, change_seq, is_active, space_key, chunk_count)
                VALUES (1, 42, 3, true, %s, 1), (1, 43, 4, false, NULL, 0), (1, 44, 5, false, NULL, 0)
            """, (space.space_key,))
            connection.execute("""
                INSERT INTO knowledge_chunk
                    (source_type, source_id, change_seq, ordinal, space_key, content_hash, chunk_text, embedding)
                VALUES (1, 42, 3, 0, %s, %s, 'legacy active', '[1,0]'::public.vector),
                       (1, 43, 3, 0, %s, %s, 'withdrawn', '[1,0]'::public.vector)
            """, (space.space_key, bytes(32), space.space_key, bytes(32)))
            subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], env=env, check=True, timeout=90)
            assert connection.execute("""
                SELECT space_key, preprocess_version, model_id, model_revision, model_key, dimensions
                FROM knowledge_space_pointer
            """).fetchone() == (space.space_key, LEGACY_PREPROCESS_VERSION, 1, 2, "embed-test", 2)
            assert connection.execute("""
                SELECT source_id, change_seq, is_active, space_key, chunk_count
                FROM knowledge_source_state ORDER BY source_id
            """).fetchall() == [
                (42, 3, True, space.space_key, 1), (43, 4, False, space.space_key, 0),
                (44, 5, False, space.space_key, 0),
            ]
            assert connection.execute("SELECT chunk_text FROM knowledge_chunk WHERE source_id = 42").fetchone() == (
                "legacy active",
            )
            assert connection.execute("""
                SELECT indexdef FROM pg_indexes WHERE schemaname = %s AND indexname = 'knowledge_chunk_trgm_idx'
            """, (schema,)).fetchone()[0].endswith(
                "USING gin (chunk_text public.gin_trgm_ops) WHERE (cleared_at IS NULL)"
            )
            with pytest.raises(CheckViolation):
                connection.execute("INSERT INTO knowledge_space_pointer (id) VALUES (2)")
        finally:
            connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))


def test_hybrid_exact_tokens_chinese_trigrams_and_rrf(isolated_store) -> None:
    async def scenario() -> None:
        space = ModelRouting.embedding_space(CANDIDATE)
        async with isolated_store() as store:
            for source_id, body, vector in [
                (51, "# 向量单路\n\n相似问答", [1, 0]),
                (52, "切块, 缓存, 鉴权, 重试, V23, /internal/v1/knowledge, 403, pgvector, snake_case", [0, 1]),
                (53, "V230 /internal/v1/knowledges 4030 snake_caser", [0, 1]),
                (54, "V23 试验", [3, 4]),
                (55, "向量单路", [1, 0, 0]),
            ]:
                vector_space = replace(space, dimensions=len(vector))
                prepared = [PreparedChunk(Chunk(0, body), vector_space.vector(vector))]
                await apply_online(store, claim(1, source_id=source_id), space, prepared)
            query = EmbeddingResult(space.vector([1, 0]), space)
            for term in ("切块", "缓存", "鉴权", "重试", "V23", "/internal/v1/knowledge", "403",
                         "pgvector", "snake_case", "pgvecto"):
                hits = await store.retrieve(query=query, question=term)
                assert {item.source.source_id for item in hits} >= {51, 52}
                assert hits[0].source.source_id == (54 if term == "V23" else 51)
            # 非完全匹配也可能进入模糊召回；精确路径和错误码必须排在近似项之前。
            hits = await store.retrieve(query=query, question="/internal/v1/knowledge 403 snake_case")
            ranks = [item.source.source_id for item in hits]
            assert 53 not in ranks or ranks.index(52) < ranks.index(53)
            assert 55 not in ranks

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_evidence_budget_diversity_and_overlap() -> None:
    def candidates(source_id: int, n: int, size: int = 850) -> list[VerifiedEvidence]:
        source = SourceVersion(source_type=1, source_id=source_id, change_seq=1)
        shared = "重复的段尾按字符数去重。" * 6
        return [
            VerifiedEvidence(
                Evidence(source, index, "# 根 > ## 当前章节\n\n"
                         + (shared if index else "") + chr(65 + index) * size + shared),
                "已授权", f"doc-{source_id}",
            )
            for index in range(n)
        ]

    one = assemble_evidence(candidates(1, 8, 680))
    assert len(one) == 6
    assert sum(len(item.evidence.text) for item in one) <= EVIDENCE_BUDGET
    assert one[1].evidence.text.startswith("B")
    assert one[1].evidence.text.count("重复的段尾") == 6
    multiple = assemble_evidence(candidates(1, 6, 600) + candidates(2, 4, 600))
    assert [item.evidence.source.source_id for item in multiple] == [1, 1, 1, 2, 2, 2]
    big = assemble_evidence(candidates(1, 10, 1000))
    assert 4 <= len(big) < 6 and sum(len(item.evidence.text) for item in big) <= 5500


def test_cutover_retires_document_withdrawn_after_offline_rebuild(isolated_store) -> None:
    async def scenario() -> None:
        online = ModelRouting.embedding_space(CANDIDATE)
        target = ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION)
        withdrawn = claim(1, source_id=42)
        retained = claim(1, source_id=43)

        async def current_versions() -> list[SourceVersion]:
            return [retained]

        async with isolated_store() as store:
            for source in (withdrawn, retained):
                await apply_online(store, source, online, [PreparedChunk(Chunk(0, "v1"), online.vector([1, 0]))])
                await store.apply(source, target, [PreparedChunk(Chunk(0, "v2"), target.vector([1, 0]))], offline=True)
            await apply_online(store, claim(2, action=2, source_id=42))

            await store.cutover(target, current_versions)
            assert (await store.pointer()).space_key == target.space_key
            async with store.engine.connect() as connection:
                rows = (await connection.execute(text("""
                    SELECT state.space_key, state.is_active, state.chunk_count,
                           chunk.chunk_text, chunk.embedding IS NULL, chunk.cleared_at IS NOT NULL
                    FROM knowledge_source_state state
                    JOIN knowledge_chunk chunk USING (space_key, source_type, source_id)
                    WHERE state.source_id = 42
                """))).all()
            assert {tuple(row) for row in rows} == {
                (online.space_key, False, 0, "v1", False, False),
                (target.space_key, False, 0, None, True, True),
            }
            _, indexed = await store.indexed_snapshot()
            assert {(space, source.source_id) for space, source in indexed} == {
                (online.space_key, 43), (target.space_key, 43),
            }

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


@pytest.mark.parametrize("offline_sequence", [1, 3], ids=["older-offline", "newer-offline"])
def test_purge_updates_cross_space_state_and_preserves_newer_versions(isolated_store, offline_sequence: int) -> None:
    async def scenario() -> None:
        online = ModelRouting.embedding_space(CANDIDATE)
        offline = ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION)
        async with isolated_store() as store:
            await apply_online(store, claim(1), online, [PreparedChunk(Chunk(0, "v1"), online.vector([1, 0]))])
            await store.apply(
                claim(offline_sequence), offline, [PreparedChunk(Chunk(0, "v2"), offline.vector([1, 0]))],
                offline=True,
            )
            await apply_online(store, claim(2, action=3))
            await apply_online(store, claim(2, action=3))
            async with store.engine.connect() as connection:
                rows = (await connection.execute(text("""
                    SELECT state.space_key, state.change_seq, state.is_active, state.chunk_count,
                           chunk.chunk_text, chunk.embedding IS NULL, chunk.cleared_at IS NOT NULL
                    FROM knowledge_source_state state
                    JOIN knowledge_chunk chunk USING (space_key, source_type, source_id)
                    WHERE state.source_id = 42
                """))).all()
            expected_offline = ((offline.space_key, 1, False, 0, None, True, True) if offline_sequence == 1
                                else (offline.space_key, 3, True, 1, "v2", False, False))
            assert {tuple(row) for row in rows} == {
                (online.space_key, 2, False, 0, None, True, True), expected_offline,
            }

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)


def test_rebuild_cutover_rollback_incremental_sync_and_purge(isolated_store) -> None:
    async def scenario() -> None:
        v1 = ModelRouting.embedding_space(CANDIDATE)
        v2 = ModelRouting.embedding_space(CANDIDATE, STRUCTURED_PREPROCESS_VERSION)
        versions = [SourceVersion(source_type=1, source_id=42, change_seq=1)]
        projection = document("# 真正章\n\nV23 切块")
        batches: list[list[str]] = []
        rebuild_started = asyncio.Event()
        allow_rebuild = asyncio.Event()

        async def respond_to_embedding(request: httpx.Request) -> httpx.Response:
            if json.loads(request.content)["input"] == ["# 真正章\n\nV23 切块"]:
                rebuild_started.set()
                await allow_rebuild.wait()
            return embed_response(request, batches)

        def java(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if path.endswith("/rebuild/sources"):
                return java_response([source.model_dump(mode="json") for source in versions])
            if path.endswith("/rebuild/sources/42"):
                assert int(request.url.params["changeSeq"]) == versions[0].change_seq
                return java_response({"projectionHash": projection_hash(projection), "projection": projection})
            assert path.endswith("/auth/validate")
            return java_response({"items": [
                {**item, "authorized": True, "currentChangeSeq": versions[0].change_seq,
                 "title": "已授权", "slug": "doc-42", "visibilityLevel": 1}
                for item in json.loads(request.content)["items"]
            ]})

        async def candidates() -> list[Candidate]:
            return [CANDIDATE]

        async with isolated_store() as store, httpx.AsyncClient(
            transport=httpx.MockTransport(java),
        ) as java_http, httpx.AsyncClient(transport=httpx.MockTransport(respond_to_embedding)) as provider:
            settings = Settings.model_validate({
                "ai_database_url": "postgresql://unused@localhost/unused", "ai_server_token": TOKEN,
            })
            app = create_app(settings)
            routing = ModelRouting(provider)
            java_client = KnowledgeClient(java_http, "http://java", TOKEN)
            rag = KnowledgeRag(store, java_client, candidates)
            worker = KnowledgeWorker(java_client, store, routing, candidates, lambda: 0, threshold=4, poll_seconds=2)
            app.state.knowledge_overview = KnowledgeOverviewReader(store, routing, candidates, java_client)
            app.state.knowledge_maintenance = KnowledgeMaintenance(store, java_client, routing, candidates,
                                                                  worker.yield_to_chat)
            assert (await store.pointer()).space_key is None
            await apply_online(store, claim(1, projection), v1, [
                PreparedChunk(chunk, v1.vector([1, 0])) for chunk in legacy_chunks(42, projection)
            ])

            async def verify_active(expected: EmbeddingSpace, marker: str) -> None:
                response = await client.get("/internal/v1/knowledge/vector-space", headers=headers)
                overview = response.json()
                assert response.status_code == 200 and overview["status"] == "AVAILABLE"
                assert overview["configuredSpace"]["preprocessVersion"] == expected.preprocess_version
                assert overview["activeSpace"]["fingerprint"] == expected.space_key.hex()
                result = await rag.search(routing, "V23 切块", None)
                assert result.status == "found" and result.evidence[0].evidence.text.startswith(marker)

            prefix = "/internal/v1/knowledge"
            headers = {"Authorization": f"Bearer {TOKEN}"}
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ai") as client:
                assert (await client.post(prefix + "/rebuild", json={})).status_code == 401
                assert (await client.post(prefix + "/rebuild", headers={
                    **headers, "Origin": "https://example.net",
                }, json={})).status_code == 403
                target = {"spaceKey": v2.space_key.hex()}
                active = {"spaceKey": v1.space_key.hex()}
                assert (await client.post(prefix + "/cutover", headers=headers, json=target)).status_code == 409
                await verify_active(v1, "标题")
                build = asyncio.create_task(client.post(prefix + "/rebuild", headers=headers, json={}))
                try:
                    await asyncio.wait_for(rebuild_started.wait(), 5)
                    await verify_active(v1, "标题")
                finally:
                    allow_rebuild.set()
                    built = await build
                assert built.status_code == 200 and built.json()["documents"] == 1
                assert built.json()["space"]["fingerprint"] == target["spaceKey"]
                assert (await client.post(prefix + "/rebuild", headers=headers, json={})).status_code == 200
                assert sum(batch == ["# 真正章\n\nV23 切块"] for batch in batches) == 1
                await verify_active(v1, "标题")
                assert (await client.post(prefix + "/purge-space", headers=headers, json=active)).status_code == 409
                assert (await client.post(prefix + "/cutover", headers=headers, json=target)).status_code == 200
                await verify_active(v2, "# 真正章")
                assert (await client.post(prefix + "/cutover", headers=headers, json=active)).status_code == 200
                await verify_active(v1, "标题")
                assert (await client.post(prefix + "/cutover", headers=headers, json=target)).status_code == 200

                projection["markdown"] = "# 修订章\n\nV23 切块"
                versions[0] = versions[0].model_copy(update={"change_seq": 2})
                assert await worker.apply(claim(2, projection)) == (1, v2.space_key)
                await verify_active(v2, "# 修订章")
                assert (await client.post(prefix + "/cutover", headers=headers, json=active)).status_code == 409

                async with store.engine.begin() as connection:
                    await connection.execute(text("""
                        INSERT INTO knowledge_chunk
                            (space_key, source_type, source_id, change_seq, ordinal, cleared_at)
                        SELECT :key, 1, 999, 1, n, now() FROM generate_series(0, 501) n
                    """), {"key": v1.space_key})
                limits = []

                def observe_batch(_, __, statement, params, ___, ____):
                    if "WITH removed AS" in statement:
                        limits.append(params["limit"])

                event.listen(store.engine.sync_engine, "before_cursor_execute", observe_batch)
                try:
                    assert (await client.post(prefix + "/purge-space", headers=headers, json=target)).status_code == 409
                    assert (await client.post(prefix + "/purge-space", headers=headers, json=active)).json() == {
                        "deletedChunks": 504
                    }
                    assert limits == [500, 500, 500]
                finally:
                    event.remove(store.engine.sync_engine, "before_cursor_execute", observe_batch)
                assert await indexed_keys(store) == {v2.space_key}
                async with store.engine.connect() as connection:
                    remaining = await connection.scalar(text("""
                        SELECT count(*) FROM knowledge_source_state WHERE space_key = :key
                    """), {"key": v1.space_key})
                    assert remaining == 0
                await verify_active(v2, "# 修订章")

    asyncio.run(scenario(), loop_factory=LOOP_FACTORY)
