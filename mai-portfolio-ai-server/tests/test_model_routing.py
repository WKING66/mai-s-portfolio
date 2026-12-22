import asyncio
import json
import logging
from dataclasses import replace
from uuid import UUID

import httpx
import pytest
from chat_provider import chat_sse, search_frames
from langchain_core.messages import AIMessageChunk, HumanMessage
from pydantic import SecretStr, ValidationError
from sqlalchemy import text
from test_knowledge import LOOP_FACTORY, TOKEN, claim, database, document

from app.chat_timing import ChatTiming
from app.contracts.execution_diagnostics import (
    Attempt,
    ExecutionDiagnostics,
    FinishReason,
)
from app.contracts.wire import ExecutionRejected
from app.gateway import model_routing as gateway_routing
from app.gateway import openai_compat
from app.gateway.model_routing import MODEL_FAILURE_COOLDOWN
from app.gateway.public import (
    AttemptHooks,
    AttemptOutcome,
    AttemptSummary,
    Candidate,
    ChatParameters,
    ModelConfig,
    NextAction,
)
from app.knowledge.client import KnowledgeClient
from app.knowledge.embedding import STRUCTURED_PREPROCESS_VERSION, InvalidEmbedding
from app.knowledge.store import KnowledgeStore
from app.knowledge.worker import KnowledgeWorker
from app.service.model_access import ModelRouting, UpstreamStreamError
from app.storage.database import create_database

knowledge_database = database


def candidate(model_id: int, model_key: str) -> Candidate:
    return Candidate(
        model_id=model_id,
        model_revision=0,
        provider_revision=0,
        model_key=model_key,
        base_url="https://example.com/v1",
        api_key=SecretStr("fixture-key"),
        config={"max_output_tokens": 1024},
    )


def stream_data(model: str, text: str, finish_reason: str | None = None) -> bytes:
    chunk = {
        "id": "chatcmpl-test",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": model,
        "choices": [{"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": finish_reason}],
    }
    return f"data: {json.dumps(chunk)}\n\n".encode()


@pytest.mark.parametrize("vector", [[0.0, 0.0], [1.0], [float("inf"), 1.0], [1e40, 0.0], [0.0, 1.0]])
def test_inflight_batch_clears_shared_cooldown_only_after_validation(vector: list[float]) -> None:
    primary = replace(candidate(1, "primary"), config={"dimensions": 2})
    fallback = replace(candidate(2, "fallback"), config={"dimensions": 2})

    async def check() -> None:
        dispatched, release = asyncio.Event(), asyncio.Event()
        calls = []

        async def respond(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content)
            calls.append((request.url.path, body["model"]))
            if request.url.path.endswith("/chat/completions"):
                return httpx.Response(503, json={"error": {"message": "Unavailable"}})
            dispatched.set()
            await release.wait()
            data = [
                {"object": "embedding", "index": 0, "embedding": [1.0, 0.0]},
                {"object": "embedding", "index": 1, "embedding": vector},
            ]
            # 原始 JSON 保留非有限数，用来验证知识层拒绝上游坏向量。
            return httpx.Response(200, headers={"Content-Type": "application/json"}, content=json.dumps({
                "object": "list", "model": body["model"], "data": data,
                "usage": {"prompt_tokens": 2, "total_tokens": 2},
            }))

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            async with asyncio.TaskGroup() as tasks:
                async def embed_batch() -> None:
                    if vector == [0.0, 1.0]:
                        result = await routing.embed_batch([primary, fallback], ["first", "second"])
                        assert [entry.vector.to_list() for entry in result] == [[1.0, 0.0], vector]
                    else:
                        with pytest.raises(InvalidEmbedding):
                            await routing.embed_batch([primary, fallback], ["first", "second"])

                tasks.create_task(embed_batch())
                async with asyncio.timeout(5):
                    await dispatched.wait()
                with pytest.raises(ExecutionRejected) as rejected:
                    await anext(routing.stream_chat([replace(primary, config={})], [HumanMessage("chat")]))
                assert rejected.value.code == "MODEL_UNAVAILABLE"
                assert routing.available([primary]) == []
                release.set()

            assert routing.available([primary]) == ([primary] if vector == [0.0, 1.0] else [])
            assert calls == [("/v1/embeddings", "primary"), ("/v1/chat/completions", "primary")]

    asyncio.run(check())



def test_embedding_bad_request_falls_back_without_retry_or_cooldown() -> None:
    primary = replace(candidate(1, "primary"), config={"dimensions": 2})
    fallback = replace(candidate(2, "fallback"), config={"dimensions": 2})
    requests = []

    def respond(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        model, inputs = body["model"], body["input"]
        requests.append((model, inputs))
        if model == "primary" and inputs == ["invalid"]:
            return httpx.Response(400, json={"error": {"message": "Invalid input."}})
        return httpx.Response(200, json={
            "object": "list", "model": model, "usage": {"prompt_tokens": 1, "total_tokens": 1},
            "data": [{"object": "embedding", "index": 0, "embedding": [1.0, 0.0]}],
        })

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            used_fallback = await routing.embed([primary, fallback], "invalid")
            used_primary = await routing.embed([primary, fallback], "valid")
            assert used_fallback.space == routing.embedding_space(fallback)
            assert used_primary.space == routing.embedding_space(primary)
            assert requests == [("primary", ["invalid"]), ("fallback", ["invalid"]), ("primary", ["valid"])]

    asyncio.run(check())


@pytest.mark.parametrize("block_retry", [False, True])
def test_embedding_retry_checks_gate_before_each_attempt(block_retry: bool) -> None:
    primary = replace(candidate(1, "primary"), config={"dimensions": 2})
    fallback = replace(candidate(2, "fallback"), config={"dimensions": 2})
    events = []
    summaries = []
    gate_error = TimeoutError("dispatch gate")

    class Hooks(AttemptHooks):
        async def before_dispatch(self) -> None:
            events.append("gate")
            if block_retry and summaries:
                raise gate_error

        def on_attempt_start(self, candidate: Candidate, attempt_number: int) -> None:
            events.append(("start", candidate.model_id, attempt_number))

        def on_attempt_end(self, summary: AttemptSummary) -> None:
            events.append("end")
            summaries.append(summary)

    def respond(request: httpx.Request) -> httpx.Response:
        model = json.loads(request.content)["model"]
        events.append(("request", model))
        if model == "primary":
            return httpx.Response(429, json={"error": {"code": "rate_limit_exceeded"}})
        return httpx.Response(200, json={
            "object": "list", "model": model, "usage": {"prompt_tokens": 1, "total_tokens": 1},
            "data": [{"object": "embedding", "index": 0, "embedding": [1.0, 0.0]}],
        })

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = gateway_routing.ModelRouting(http)
            options = [(primary, 2), (fallback, 2)]
            if block_retry:
                with pytest.raises(TimeoutError) as rejected:
                    await routing.embed_batch(options, ["text"], hooks=Hooks())
                assert rejected.value is gate_error
                assert routing.available([primary, fallback]) == [primary, fallback]
                assert events == ["gate", ("start", 1, 1), ("request", "primary"), "end", "gate"]
                assert summaries == [
                    AttemptSummary(AttemptOutcome.FAILED, NextAction.RETRY, "RateLimitError", 429, "rate_limit_exceeded"),
                ]
                return
            response = await routing.embed_batch(options, ["text"], hooks=Hooks())
            assert response.candidate == fallback and response.vectors == [[1.0, 0.0]]
            assert routing.available([primary, fallback]) == [fallback]
            assert events == [
                event
                for number in range(1, 5)
                for event in ("gate", ("start", 1, number), ("request", "primary"), "end")
            ] + ["gate", ("start", 2, 1), ("request", "fallback"), "end"]
            assert [summary.next_action for summary in summaries] == [
                NextAction.RETRY, NextAction.RETRY, NextAction.RETRY, NextAction.FALLBACK, NextAction.STOP,
            ]
            assert summaries[-1].outcome is AttemptOutcome.SUCCEEDED

    asyncio.run(check())


def test_embedding_distinguishes_invalid_dimensions_from_all_cooled() -> None:
    invalid = candidate(1, "invalid")
    valid = replace(candidate(2, "valid"), config={"dimensions": 2})
    calls = []

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(503, json={"error": {"message": "Unavailable"}})

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            with pytest.raises(InvalidEmbedding):
                await routing.embed([invalid], "text")
            for _ in range(2):
                with pytest.raises(ExecutionRejected) as rejected:
                    await routing.embed([valid], "text")
                assert (rejected.value.status, rejected.value.code) == (503, "EMBEDDING_UNAVAILABLE")
            assert not routing.available([valid])
            with pytest.raises(ExecutionRejected) as rejected:
                await anext(routing.stream_chat([replace(valid, config={})], [HumanMessage("chat")]))
            assert rejected.value.code == "MODEL_UNAVAILABLE"
            assert calls == ["/v1/embeddings"]

    asyncio.run(check())


@pytest.mark.parametrize("candidate_count", [1, 2])
def test_embedding_returns_503_when_all_candidates_return_400(
    candidate_count: int, caplog: pytest.LogCaptureFixture,
) -> None:
    primary = replace(candidate(1, "primary"), config={"dimensions": 2})
    fallback = replace(candidate(2, "fallback"), config={"dimensions": 2})
    candidates = [primary, fallback][:candidate_count]
    calls: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        model = json.loads(request.content)["model"]
        calls.append(model)
        return httpx.Response(400, json={"error": {
            "code": "invalid_value" if model == "primary" else {"raw": "provider-sensitive-code"},
            "message": "provider-sensitive-message",
        }})

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            with pytest.raises(ExecutionRejected) as rejected:
                await routing.embed_batch(candidates, ["private-input-a", "private-input-b"])
            assert (rejected.value.status, rejected.value.code) == (503, "EMBEDDING_UNAVAILABLE")
            assert routing.available([primary]) == [primary]
            assert routing.available(candidates) == candidates

    asyncio.run(check())
    assert calls == [item.model_key for item in candidates]
    assert "model_id=1 status=400 code=invalid_value batch_size=2" in caplog.text
    if candidate_count == 2:
        assert "model_id=2 status=400 code=None batch_size=2" in caplog.text
    assert all(value not in caplog.text for value in ("private-input", "provider-sensitive", "fixture-key"))


def test_worker_restarts_embedding_in_fallback_space_after_late_400(knowledge_database: tuple[str, str]) -> None:
    primary = replace(candidate(1, "primary"), config={"dimensions": 2})
    fallback = replace(candidate(2, "fallback"), config={"dimensions": 3})
    sections = [f"## Section {index}\n\nParagraph {index}" for index in range(11)]
    calls: list[tuple[str, list[str]]] = []

    def respond(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        model, inputs = body["model"], body["input"]
        calls.append((model, inputs))
        if model == "primary" and len(calls) == 2:
            return httpx.Response(400, json={"error": {"message": "Invalid input."}})
        vector = [1, 0] if model == "primary" else [0, 1, 0]
        return httpx.Response(200, json={
            "object": "list", "model": model, "usage": {"prompt_tokens": 1, "total_tokens": 1},
            "data": [
                {"object": "embedding", "index": index, "embedding": vector}
                for index in range(len(inputs))
            ],
        })

    async def candidates() -> list[Candidate]:
        return [primary, fallback]

    async def check() -> None:
        engine = create_database(*knowledge_database)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            try:
                routing = ModelRouting(http)
                worker = KnowledgeWorker(
                    KnowledgeClient(http, "http://java", TOKEN), KnowledgeStore(engine), routing,
                    candidates, lambda: 0, threshold=4, poll_seconds=1,
                )
                count, space_key = await worker.apply(claim(1, document("\n\n".join(sections))))
                assert count == len(sections)
                assert routing.available([primary]) == [primary]
                async with engine.connect() as connection:
                    rows = (await connection.execute(text("""
                        SELECT space_key, embedding::text FROM knowledge_chunk ORDER BY ordinal
                    """))).all()
                fallback_space = routing.embedding_space(fallback, STRUCTURED_PREPROCESS_VERSION)
                assert space_key == fallback_space.space_key
                assert [(bytes(key), json.loads(vector)) for key, vector in rows] == [
                    (fallback_space.space_key, [0, 1, 0]),
                ] * len(sections)
            finally:
                await engine.dispose()

    asyncio.run(check(), loop_factory=LOOP_FACTORY)
    chunks = [f"# 标题 > ## Section {index}\n\nParagraph {index}" for index in range(len(sections))]
    assert calls == [(model, batch) for model in ("primary", "fallback") for batch in (chunks[:10], chunks[10:])]


@pytest.mark.parametrize(
    ("body", "finish_signal", "expected"),
    [
        ("\u3000", "stop", FinishReason.EMPTY_BODY),
        ("partial", "length", FinishReason.OUTPUT_LIMIT),
        ("", "content_filter", FinishReason.UPSTREAM_REJECTED),
    ],
)
def test_terminal_diagnostics_follow_upstream_outcome(
    body: str, finish_signal: str, expected: FinishReason,
) -> None:
    def respond(_: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, content=stream_data("fixture", body, finish_signal) + b"data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        diagnostics = ExecutionDiagnostics()
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            with pytest.raises(ExecutionRejected):
                _ = [chunk async for chunk in ModelRouting(http).stream_chat(
                    [candidate(1, "fixture")], [HumanMessage("hello")], diagnostics=diagnostics,
                )]
        attempts = diagnostics.snapshot()
        assert diagnostics.finish_reason == expected
        assert len(attempts) == 1 and attempts[0]["outcome"] == expected
        assert ("first_body_ms" in attempts[0]) == bool(body.strip())

    asyncio.run(check())


SEARCH_TOOL = {"type": "function", "function": {"name": "search_knowledge"}}


@pytest.mark.parametrize("length", [29, 30])
def test_tool_frame_at_direct_answer_boundary(length: int) -> None:
    prefix = " " + "答" * length
    first, rest, end = search_frames('{"query":"索引"}')

    def respond(_: httpx.Request) -> httpx.Response:
        return chat_sse(
            ({"content": prefix[:-1]}, None), ({"content": prefix[-1]}, None),
            ({**first[0], "content": "尾"}, None), rest, end,
        )

    async def check() -> None:
        diagnostics = ExecutionDiagnostics()
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            chunks = [chunk async for chunk in ModelRouting(http).stream_chat(
                [candidate(1, "primary")], [HumanMessage("hello")], tool=SEARCH_TOOL, diagnostics=diagnostics,
            )]
        assert diagnostics.finish_reason == FinishReason.COMPLETED
        if length == 29:
            assert len(chunks) == 1 and chunks[0].text == ""
            assert chunks[0].response_metadata == {"finish_reason": "tool_calls"}
            assert [(call["name"], call["args"]) for call in chunks[0].tool_calls] == [
                ("search_knowledge", {"query": "索引"}),
            ]
        else:
            # 当前 LangChain 在流尾补一个空结束块，正文已发后原样转发。
            assert [chunk.text for chunk in chunks] == [prefix, "尾", ""]
            assert chunks[-1].chunk_position == "last"
            assert all(not chunk.tool_call_chunks for chunk in chunks)

    asyncio.run(check())


def test_short_answer_is_released_after_usage_before_completion() -> None:
    def respond(_: httpx.Request) -> httpx.Response:
        return chat_sse(({"content": " 短"}, None), ({"content": "答 "}, "stop"), usage=(20, 3), cached_tokens=8)

    async def check() -> None:
        diagnostics = ExecutionDiagnostics()
        reports = []
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            stream = ModelRouting(http).stream_chat(
                [candidate(1, "primary")], [HumanMessage("hello")], reports.append,
                tool=SEARCH_TOOL, diagnostics=diagnostics,
            )
            assert (await anext(stream)).text == " 短答 "
            assert len(reports) == 1 and reports[0]["total_tokens"] == 23
            assert reports[0]["input_token_details"]["cache_read"] == 8
            assert diagnostics.finish_reason is None
            assert await anext(stream, None) is None
            assert diagnostics.finish_reason == FinishReason.COMPLETED
            assert len(reports) == 1

    asyncio.run(check())


@pytest.mark.parametrize("rejection", [({"refusal": "拒绝"}, "stop"), ({}, "content_filter")])
def test_rejected_tool_is_discarded_before_fallback(rejection: tuple[dict, str]) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["model"] == "primary":
            return chat_sse(*search_frames('{"query":"索引"}'), rejection, usage=(10, 2), cached_tokens=5)
        return chat_sse(({"content": "备用"}, "stop"), usage=(20, 4))

    async def check() -> None:
        diagnostics = ExecutionDiagnostics()
        reports = []
        candidates = [candidate(1, "primary"), candidate(2, "backup")]
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            chunks = [chunk async for chunk in routing.stream_chat(
                candidates, [HumanMessage("hello")], reports.append, tool=SEARCH_TOOL, diagnostics=diagnostics,
            )]
            assert routing.available(candidates) == candidates
        assert [chunk.text for chunk in chunks] == ["备用"]
        assert [usage["total_tokens"] for usage in reports] == [12, 24]
        assert [openai_compat.extract_cached_tokens(usage) for usage in reports] == [5, None]
        assert [(a.model_id, a.outcome, a.next) for a in diagnostics.attempts] == [
            (1, FinishReason.UPSTREAM_REJECTED, 1), (2, FinishReason.COMPLETED, 0),
        ]

    asyncio.run(check())


@pytest.mark.parametrize("cancel", [True, False], ids=["cancel", "aclose"])
def test_stopping_stream_closes_upstream_without_settling_attempt(
    cancel: bool, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="uvicorn.error.chat_timing")

    async def check() -> None:
        waiting = asyncio.Event()
        closed = []

        async def upstream(*args, **kwargs):
            try:
                yield AIMessageChunk(content="正文")
                waiting.set()
                await asyncio.Event().wait()
            finally:
                closed.append(True)

        monkeypatch.setattr(openai_compat.ChatOpenAIWithThinkingProgress, "astream", upstream)
        diagnostics = ExecutionDiagnostics()
        reports = []
        async with httpx.AsyncClient() as http:
            stream = ModelRouting(http).stream_chat(
                [candidate(1, "primary"), candidate(2, "backup")], [HumanMessage("hello")],
                reports.append, diagnostics=diagnostics, timing=ChatTiming(UUID(int=1), 1),
            )
            assert (await anext(stream)).text == "正文"
            if cancel:
                pending = asyncio.create_task(anext(stream))
                await asyncio.wait_for(waiting.wait(), timeout=2)
                pending.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await pending
            else:
                await stream.aclose()
            assert closed == [True] and not reports
            assert diagnostics.finish_reason is None
            assert [a.outcome for a in diagnostics.attempts] == [13]

    asyncio.run(check())
    logs = [message for message in caplog.messages if message.startswith("chat_model_timing ")]
    assert len(logs) == 1
    assert ("error_type=CancelledError" if cancel else "error_type=GeneratorExit") in logs[0]


def test_done_without_generation_chunks_falls_back() -> None:
    calls: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        model = json.loads(request.content)["model"]
        calls.append(model)
        body = b"" if model == "primary" else stream_data(model, "backup", "stop")
        return httpx.Response(
            200, content=body + b"data: [DONE]\n\n", headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        diagnostics = ExecutionDiagnostics()
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            received = [chunk.text async for chunk in ModelRouting(http).stream_chat(
                [candidate(1, "primary"), candidate(2, "backup")], [HumanMessage("hello")],
                diagnostics=diagnostics,
            )]
        assert calls == ["primary", "backup"]
        assert "".join(received) == "backup"
        assert diagnostics.finish_reason == FinishReason.COMPLETED
        assert [(attempt["outcome"], attempt["next"]) for attempt in diagnostics.snapshot()] == [
            (FinishReason.EMPTY_BODY, 1), (FinishReason.COMPLETED, 0),
        ]

    asyncio.run(check())


def test_first_chunk_timeout_and_retry_are_recorded_before_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gateway_routing, "MODEL_RESPONSE_TIMEOUT", 0.5)
    retry_calls = 0

    async def respond(request: httpx.Request) -> httpx.Response:
        nonlocal retry_calls
        model = json.loads(request.content)["model"]
        if model == "primary":
            retry_calls += 1
            if retry_calls == 1:
                return httpx.Response(429)
            await asyncio.Event().wait()
            pytest.fail("first upstream chunk should time out")
        return httpx.Response(
            200, content=stream_data(model, "answer", "stop") + b"data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        diagnostics = ExecutionDiagnostics()
        reports = []
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            received = [chunk.text async for chunk in ModelRouting(http).stream_chat(
                [candidate(1, "primary"), candidate(2, "backup")], [HumanMessage("hello")],
                diagnostics=diagnostics, report_usage=reports.append,
            )]
        assert "".join(received) == "answer"
        # 429 明确拒绝不计费，超时与成功 EOF 各报告一次未知用量。
        assert retry_calls == 2 and reports == [None, None]
        assert diagnostics.finish_reason == FinishReason.COMPLETED
        assert [(attempt["outcome"], attempt["next"]) for attempt in diagnostics.snapshot()] == [
            (FinishReason.CAPACITY_LIMIT, 2), (FinishReason.FIRST_CHUNK_TIMEOUT, 1),
            (FinishReason.COMPLETED, 0),
        ]

    asyncio.run(check())


def test_reasoning_only_idle_timeout_closes_upstream_without_fallback(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="uvicorn.error.chat_timing")

    async def check() -> None:
        closed = asyncio.Event()
        asked: list[str] = []
        diagnostics = ExecutionDiagnostics()
        timing = ChatTiming(UUID(int=1), 1)

        class ReasoningStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield (
                    b'data: {"id":"r1","object":"chat.completion.chunk","created":1,"model":"primary",'
                    b'"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"thinking"}}]}\n\n'
                )
                await asyncio.Event().wait()

            async def aclose(self) -> None:
                closed.set()

        def respond(request: httpx.Request) -> httpx.Response:
            asked.append(json.loads(request.content)["model"])
            return httpx.Response(200, stream=ReasoningStream(), headers={"content-type": "text/event-stream"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            with pytest.raises(ExecutionRejected) as rejected:
                async for _ in ModelRouting(http, stream_idle_seconds=0.1).stream_chat(
                    [candidate(1, "primary"), candidate(2, "backup")],
                    [HumanMessage("hello")],
                    timing=timing,
                    diagnostics=diagnostics,
                ):
                    pytest.fail("Reasoning must not be emitted as answer text.")
        assert rejected.value.code == "MODEL_STREAM_INTERRUPTED"
        assert closed.is_set()
        assert asked == ["primary"]
        assert diagnostics.finish_reason == FinishReason.STREAM_INTERRUPTED

    asyncio.run(check())
    logs = [message for message in caplog.messages if message.startswith("chat_model_timing ")]
    assert len(logs) == 1
    assert "error_type=StreamDeadlineExceeded" in logs[0]


def test_attempt_snapshot_preserves_latest_and_rejects_non_allowlisted_fields() -> None:
    diagnostics = ExecutionDiagnostics()
    for model_id in range(1, 17):
        diagnostics.start(model_id, 0)
        diagnostics.end(FinishReason.CAPACITY_LIMIT, 1)
    exactly_sixteen = diagnostics.snapshot()
    assert len(exactly_sixteen) == 16 and "truncated" not in exactly_sixteen[-1]
    diagnostics.start(17, 4)
    overflow = diagnostics.snapshot()
    assert overflow[:15] == exactly_sixteen[:15]
    assert overflow[-1] == {
        "n": 17, "model_id": 17, "revision": 4, "next": 0, "outcome": 13,
        "elapsed_ms": overflow[-1]["elapsed_ms"], "truncated": True, "omitted_count": 1,
    }
    for field, value in (("prompt", "private"), ("model_id", "17"), ("elapsed_ms", -1),
                         ("outcome", 14), ("next", 3), ("truncated", 1)):
        with pytest.raises(ValidationError):
            Attempt.model_validate({**overflow[-1], field: value})


@pytest.mark.parametrize(
    ("host", "model_key", "config", "expected"),
    [
        ("api.siliconflow.cn", "zai-org/GLM-5.3-Flash", {"enable_think": False}, {"enable_thinking": False}),
        ("open.bigmodel.cn", "GLM-5.3-Flash", {"enable_think": False}, {"thinking": {"type": "disabled"}}),
        ("dashscope.aliyuncs.com", "qwen3.7-flash", {"enable_think": True}, {"enable_thinking": True}),
        ("dashscope.aliyuncs.com", "qwen3.7-flash", {}, {"enable_thinking": False}),
        ("api.siliconflow.cn", "zai-org/GLM-5.3-Flash", {}, {}),
    ],
)
def test_chat_sends_thinking_option_for_the_provider(host, model_key, config, expected) -> None:
    model = replace(candidate(1, model_key), base_url=f"https://{host}/v1", config=config)

    def respond(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        assert {key: payload[key] for key in ("enable_thinking", "thinking") if key in payload} == expected
        return httpx.Response(
            200, content=stream_data(model_key, "可用") + b"data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            chunks = [chunk.text async for chunk in ModelRouting(http).stream_chat([model], [HumanMessage("你好")])]
            assert "".join(chunks) == "可用"

    asyncio.run(check())


def test_thinking_option_round_trips_as_a_boolean() -> None:
    parameters = ChatParameters.model_validate({"enableThink": False})
    model = ModelConfig.model_validate({
        "model_provider_id": 1, "model_type": 1, "model_key": "fixture", "model_nickname": "fixture",
        "config": parameters.model_dump(by_alias=False, exclude_none=True),
    })
    assert model.config["enable_think"] is False
    assert ChatParameters.model_validate(model.config).model_dump()["enableThink"] is False
    with pytest.raises(ValidationError):
        ChatParameters.model_validate({"enableThink": "false"})


def test_thinking_only_signals_once_before_visible_text(caplog: pytest.LogCaptureFixture) -> None:
    trace: list[str] = []
    timing = ChatTiming(UUID("46abe276-08b6-4d59-8d3d-7822920dcfac"), 23)
    caplog.set_level(logging.INFO, logger="uvicorn.error.chat_timing")

    def respond(_: httpx.Request) -> httpx.Response:
        reasoning = {
            "id": "chatcmpl-test", "object": "chat.completion.chunk", "created": 0, "model": "fixture",
            "choices": [{"index": 0, "delta": {"role": "assistant", "reasoning_content": "private fixture"}}],
        }
        hidden = f"data: {json.dumps(reasoning)}\n\n".encode()
        return httpx.Response(
            200, content=hidden * 2 + stream_data("fixture", "正式正文") + b"data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            async for chunk in routing.stream_chat(
                [candidate(1, "fixture")], [HumanMessage("你好")],
                on_thinking=lambda: trace.append("thinking"), timing=timing,
            ):
                if chunk.text:
                    trace.append(chunk.text)
            assert trace == ["thinking", "正式正文"]

    asyncio.run(check())

    messages = [record.getMessage() for record in caplog.records if record.name == "uvicorn.error.chat_timing"]
    attempt, = [line for line in messages if line.startswith("chat_model_timing")]
    fields = dict(item.split("=", 1) for item in attempt.split()[1:])
    assert fields["request_id"] == str(timing.request_id)
    assert fields["execution_id"] == "23"
    assert (int(fields["dispatched_ms"]) <= int(fields["first_frame_ms"])
            <= int(fields["first_thinking_ms"]) <= int(fields["first_body_ms"]))
    assert "private fixture" not in attempt
    assert "正式正文" not in attempt
    assert "fixture-key" not in attempt


def test_free_quota_rejection_falls_back_to_next_model_on_same_card(caplog: pytest.LogCaptureFixture) -> None:
    called: list[str] = []
    models = [candidate(1, "primary"), candidate(2, "backup"), candidate(3, "unused")]
    timing = ChatTiming(UUID("666d32c3-1649-4b4f-8537-bdfb2fb58cf8"), 24)
    caplog.set_level(logging.INFO, logger="uvicorn.error.chat_timing")

    def respond(request: httpx.Request) -> httpx.Response:
        model = json.loads(request.content)["model"]
        called.append(model)
        if model == "primary":
            return httpx.Response(
                403, json={"error": {"code": "AllocationQuota.FreeTierOnly", "message": "test"}}
            )
        return httpx.Response(
            200,
            content=stream_data(model, "可用") + b"data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            chunks = [
                chunk.text async for chunk in routing.stream_chat(models, [HumanMessage("你好")], timing=timing)
            ]
            assert "".join(chunks) == "可用"
            assert called == ["primary", "backup"]
            assert routing.available(models) == models[1:]

    asyncio.run(check())

    attempts = [line for line in caplog.messages if line.startswith("chat_model_timing")]
    assert len(attempts) == 2
    assert "model_id=1 attempt=1" in attempts[0]
    assert "http_status=403 provider_code=AllocationQuota.FreeTierOnly" in attempts[0]
    assert "first_body_ms=None" in attempts[0]
    assert "model_id=2 attempt=1" in attempts[1]
    assert "first_body_ms=None" not in attempts[1]


def test_timing_reports_allowlisted_error_in_http_200_stream(caplog: pytest.LogCaptureFixture) -> None:
    timing = ChatTiming(UUID("0c702ac5-38bd-4a49-89ef-e38528076cae"), 25)
    caplog.set_level(logging.INFO, logger="uvicorn.error.chat_timing")

    def respond(_: httpx.Request) -> httpx.Response:
        error = {"error": {"code": "Throttling.RateQuota", "message": "private provider text"}}
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"},
            content=stream_data("fixture", " ") + f"data: {json.dumps(error)}\n\n".encode(),
        )

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            with pytest.raises(UpstreamStreamError):
                async for _ in routing.stream_chat(
                    [candidate(1, "fixture")], [HumanMessage("你好")], timing=timing,
                ):
                    pass

    asyncio.run(check())
    attempt, = [line for line in caplog.messages if line.startswith("chat_model_timing")]
    assert "first_body_ms=None" in attempt
    assert "error_type=APIError http_status=None provider_code=Throttling.RateQuota" in attempt
    assert "private provider text" not in attempt


class BrokenResponse(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield stream_data("primary", "部分正文")
        raise httpx.ReadError("stream interrupted")


def test_partial_text_is_retained_without_trying_another_model() -> None:
    called: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        called.append(json.loads(request.content)["model"])
        return httpx.Response(
            200, stream=BrokenResponse(), headers={"content-type": "text/event-stream"}
        )

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            received: list[str] = []
            with pytest.raises(ExecutionRejected) as rejected:
                async for chunk in routing.stream_chat(
                    [candidate(1, "primary"), candidate(2, "backup")], [HumanMessage("你好")]
                ):
                    received.append(chunk.text)
            assert rejected.value.code == "MODEL_STREAM_INTERRUPTED"
            assert rejected.value.__cause__ is not None
            assert type(rejected.value.__cause__).__name__ == "OpenAIConnectionError"
            assert rejected.value.__cause__.__cause__ is not None
            assert type(rejected.value.__cause__.__cause__).__name__ == "APIConnectionError"
            assert isinstance(rejected.value.__cause__.__cause__.__cause__, httpx.ReadError)
            assert received == ["部分正文"]
            assert called == ["primary"]

    asyncio.run(check())



@pytest.mark.parametrize("recover_by_key_change", [False, True], ids=["cooldown", "new-key"])
def test_provider_chain_recovers_primary(
    monkeypatch: pytest.MonkeyPatch, recover_by_key_change: bool
) -> None:
    primary = replace(candidate(1, "primary"), base_url="https://primary.example.test/v1")
    secondary = replace(candidate(2, "secondary"), base_url="https://secondary.example.test/v1")
    tertiary = replace(candidate(3, "tertiary"), base_url="https://tertiary.example.test/v1")
    models = [primary, secondary, tertiary]
    calls: list[tuple[str, str]] = []
    primary_healthy = False
    now = 100.0
    monkeypatch.setattr(gateway_routing, "monotonic", lambda: now)

    def respond(request: httpx.Request) -> httpx.Response:
        model = json.loads(request.content)["model"]
        calls.append((request.url.host, model))
        if request.url.host == "primary.example.test":
            if recover_by_key_change and request.headers["authorization"] != "Bearer replacement-key":
                return httpx.Response(401)
            if not primary_healthy:
                return httpx.Response(503)
        if request.url.host == "secondary.example.test":
            return httpx.Response(503)
        return httpx.Response(
            200,
            content=stream_data(model, model) + b"data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    async def check() -> None:
        nonlocal now, primary_healthy
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)

            async def ask() -> str:
                chunks = [chunk.text async for chunk in routing.stream_chat(models, [HumanMessage("Hello")])]
                return "".join(chunks)

            assert await ask() == "tertiary"
            assert calls == [
                ("primary.example.test", "primary"),
                ("secondary.example.test", "secondary"),
                ("tertiary.example.test", "tertiary"),
            ]

            primary_healthy = True
            calls.clear()
            assert await ask() == "tertiary"
            assert calls == [("tertiary.example.test", "tertiary")]

            if recover_by_key_change:
                models[0] = replace(
                    primary, provider_revision=1, api_key=SecretStr("replacement-key"),
                )
            else:
                now += MODEL_FAILURE_COOLDOWN

            calls.clear()
            assert await ask() == "primary"
            assert calls == [("primary.example.test", "primary")]

    asyncio.run(check())


@pytest.mark.parametrize("fields", [{}, {"embedding": None}])
def test_missing_embedding_is_protocol_failure(fields: dict) -> None:
    calls = []

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content)["model"])
        return httpx.Response(200, json={
            "object": "list", "model": "primary", "data": [{"object": "embedding", "index": 0, **fields}],
            "usage": {"prompt_tokens": 1, "total_tokens": 1},
        })

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            options = [replace(candidate(i, key), config={"dimensions": 2})
                       for i, key in enumerate(("primary", "fallback"), 1)]
            with pytest.raises(InvalidEmbedding, match="missing a vector"):
                await routing.embed(options, "text")
            assert calls == ["primary"]
            assert routing.available(options) == options

    asyncio.run(check())


@pytest.mark.parametrize("extra", [-1, 0, 1])
def test_context_boundary_in_utf8_bytes(extra: int) -> None:
    from langchain_core.messages import SystemMessage

    from app.workflow.chat_context import prepare_chat_candidates

    messages = [SystemMessage("中"), HumanMessage("x" * (32768 - 1024 - 96 - 3 + extra))]
    first = replace(candidate(1, "first"), config={"maxOutputTokens": 1024, "enableThink": True})
    second = replace(candidate(2, "second"), config={"maxOutputTokens": 1023})
    plans = prepare_chat_candidates([first, second], messages, None, False, False)
    assert [p.candidate for p in plans] == ([second] if extra == 1 else [first, second])
    assert all(p.enable_think is False and p.messages == messages for p in plans)


def test_over_limit_and_entry_cooldown_never_dispatch(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        async with httpx.AsyncClient() as http:
            routing = ModelRouting(http)
            model = candidate(1, "first")
            diagnostics = ExecutionDiagnostics()
            with pytest.raises(ExecutionRejected) as rejected:
                await anext(routing.stream_chat([model], [HumanMessage("中" * 12000)], diagnostics=diagnostics))
            assert (rejected.value.status, rejected.value.code) == (503, "MODEL_UNAVAILABLE")
            assert diagnostics.finish_reason == FinishReason.CONTEXT_LIMIT
            assert diagnostics.attempts == []
            available = routing.available

            def cool_after_selection(candidates):
                selected = available(candidates)
                routing._gateway.cool_down(model, TimeoutError())
                return selected

            monkeypatch.setattr(routing, "available", cool_after_selection)
            with pytest.raises(ExecutionRejected) as rejected:
                await anext(routing.stream_chat([model], [HumanMessage("ok")], diagnostics=diagnostics))
            assert (rejected.value.status, rejected.value.code) == (503, "MODEL_UNAVAILABLE")
            assert diagnostics.finish_reason == FinishReason.UNAVAILABLE
            assert diagnostics.attempts == []

    asyncio.run(check())

@pytest.mark.parametrize("tool_result", [True, False])
def test_eof_close_bills_once_and_only_tool_commits_before_yield(tool_result: bool) -> None:
    model = candidate(1, "fixture")
    reports = []
    diagnostics = ExecutionDiagnostics()

    async def check() -> None:
        def respond(_: httpx.Request) -> httpx.Response:
            routing._gateway.cool_down(model, TimeoutError())
            frames = search_frames('{"query":"x"}') if tool_result else (({"content": "短答"}, "stop"),)
            return chat_sse(*frames, usage=(5, 2), cached_tokens=0)

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            stream = routing.stream_chat([model], [HumanMessage("问")], reports.append,
                                         diagnostics=diagnostics, tool=SEARCH_TOOL)
            result = await anext(stream)
            assert bool(result.tool_call_chunks) == tool_result
            assert len(reports) == 1 and reports[0]["total_tokens"] == 7
            assert openai_compat.extract_cached_tokens(reports[0]) == 0
            assert diagnostics.finish_reason == (FinishReason.COMPLETED if tool_result else None)
            await stream.aclose()
            assert len(reports) == 1
            assert routing.available([model]) == ([model] if tool_result else [])
            assert diagnostics.attempts[-1].outcome == (FinishReason.COMPLETED if tool_result else 13)

    asyncio.run(check())


@pytest.mark.parametrize("stage", ["gate", "buffer", "paused"])
def test_expired_budget_only_bills_cancelled_active_read(stage: str, monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        waiting = asyncio.Event()
        calls = []

        async def upstream(*args, **kwargs):
            calls.append(1)
            yield AIMessageChunk(content="短答")
            waiting.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(openai_compat.ChatOpenAIWithThinkingProgress, "astream", upstream)
        diagnostics = ExecutionDiagnostics()
        diagnostics.stream_deadline = 0
        reports = []
        model = candidate(1, "fixture")
        async with httpx.AsyncClient() as http:
            routing = ModelRouting(http)
            stream = routing.stream_chat([model], [HumanMessage("问")], reports.append,
                                         diagnostics=diagnostics, tool=SEARCH_TOOL if stage == "buffer" else None)
            if stage == "gate":
                diagnostics.dispatch_deadline = 0
                with pytest.raises(asyncio.CancelledError):
                    await anext(stream)
                assert calls == [] and diagnostics.attempts == []
            elif stage == "buffer":
                task = asyncio.create_task(anext(stream))
                await asyncio.wait_for(waiting.wait(), 2)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert calls == [1] and diagnostics.attempts[-1].outcome == FinishReason.STREAM_INTERRUPTED
            else:
                assert (await anext(stream)).text == "短答"
                await stream.aclose()
                assert calls == [1] and diagnostics.attempts[-1].outcome == 13
            assert reports == ([None] if stage == "buffer" else [])
            assert routing.available([model]) == [model]

    asyncio.run(check())


@pytest.mark.parametrize(("signal", "expected"), [
    ("length", FinishReason.OUTPUT_LIMIT),
    ("content_filter", FinishReason.UPSTREAM_REJECTED),
    (None, FinishReason.STREAM_INTERRUPTED),
])
def test_timeout_after_text_preserves_explicit_signal(signal, expected, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []

    async def upstream(self, *args, **kwargs):
        calls.append(self.model_name)
        yield AIMessageChunk(content="正文", response_metadata={"finish_reason": signal})
        raise TimeoutError

    monkeypatch.setattr(openai_compat.ChatOpenAIWithThinkingProgress, "astream", upstream)

    async def check() -> None:
        models = [candidate(1, "first"), candidate(2, "backup")]
        diagnostics = ExecutionDiagnostics()
        async with httpx.AsyncClient() as http:
            routing = ModelRouting(http)
            stream = routing.stream_chat(models, [HumanMessage("问")], diagnostics=diagnostics)
            assert (await anext(stream)).text == "正文"
            with pytest.raises(ExecutionRejected) as rejected:
                await anext(stream)
            assert (rejected.value.status, rejected.value.code) == (503, "MODEL_STREAM_INTERRUPTED")
            assert isinstance(rejected.value.__cause__, TimeoutError)
            assert diagnostics.finish_reason == expected
            assert calls == ["first"] and routing.available(models) == models[1:]

    asyncio.run(check())


def test_second_beat_replans_after_cooldown() -> None:
    calls = []

    def respond(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append((body["model"], body["max_completion_tokens"], "tools" in body))
        if "tools" in body:
            return chat_sse(*search_frames('{"query":"x"}'))
        return chat_sse(({"content": "答"}, "stop"))

    async def check() -> None:
        models = [candidate(1, "first"), candidate(2, "backup")]
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            routing = ModelRouting(http)
            first = routing.stream_chat(models, [HumanMessage("问")], tool=SEARCH_TOOL, max_output_tokens=3072)
            assert (await anext(first)).tool_call_chunks
            assert await anext(first, None) is None
            routing._gateway.cool_down(models[0], TimeoutError())
            second = routing.stream_chat(models, [HumanMessage("检索结果")], max_output_tokens=1024)
            assert "".join([chunk.text async for chunk in second]) == "答"
            assert calls == [("first", 3072, True), ("backup", 1024, False)]

    asyncio.run(check())
