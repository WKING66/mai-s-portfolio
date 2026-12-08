import asyncio
import json
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from chat_provider import chat_sse, search_frames
from langchain_core.messages.tool import tool_call_chunk
from pydantic import SecretStr, ValidationError

from app.contracts.execution_diagnostics import FinishReason
from app.contracts.progress import Progress
from app.knowledge.client import CatalogBlog, KnowledgeClient, SiteCatalog
from app.knowledge.rag import KnowledgeRag, RetrievalResult
from app.provider.model_routing import Candidate, ModelRouting
from app.workflow.chat_graph import (
    ChatState,
    ConfiguredChat,
    HistoryEntry,
    bounded_history,
    catalog_prompt,
    search_query,
)


def test_catalog_budget_reserves_chinese_blog_titles_and_tags_before_summaries() -> None:
    blogs = [
        CatalogBlog(title="索引验证方法" * 8 + str(index), tags=["数据库"])
        for index in range(60)
    ]
    blogs[0].summary = "甲" * 2000
    blogs[-1].summary = "乙" * 60

    prompt = catalog_prompt(SiteCatalog(blogs=blogs, projects=[], profile=None))
    lines = [line for line in prompt.splitlines() if line.startswith('{"type": "blog"')]
    records = [json.loads(line) for line in lines]

    assert [record["title"] for record in records] == [blog.title for blog in blogs]
    assert [record["tags"] for record in records] == [blog.tags for blog in blogs]
    assert "summary" not in records[0]
    assert records[-1]["summary"] == blogs[-1].summary
    assert len(("\n".join(lines) + "\n").encode("utf-8")) <= 16_000


def state() -> ChatState:
    return {
        "execution_id": 11, "question": "这个站点怎么验证索引？", "persona": "",
        "history": [HistoryEntry(role="user", text="历史问题"), HistoryEntry(role="assistant", text="历史回答")],
    }


def candidate(host: str, model_id: int = 1) -> Candidate:
    return Candidate(model_id, 0, 0, host, f"https://{host}/v1", SecretStr("fixture"), {
        "max_output_tokens": 512, "enable_think": False,
    })


@pytest.mark.parametrize(("calls", "expected"), [
    ([], None),
    ([("search_knowledge", '{"query":"散列冲突"}')], "散列冲突"),
    ([("search_knowledge", '{"query":"散列冲突"}')] * 2, "散列冲突"),
    ([("other_tool", '{"query":"散列冲突"}')], None),
    ([("search_knowledge", '{"query":"散列冲突"')], None),
    ([
        ("search_knowledge", '{"query":"散列冲突"}'),
        ("other_tool", '{"query":"忽略"}'),
        ("search_knowledge", '{"query":"未闭合"'),
        ("search_knowledge", '{"query":"导入去重"}'),
        ("search_knowledge", '{"query":" 散列冲突 "}'),
    ], "散列冲突 导入去重"),
    ([
        ("search_knowledge", json.dumps({"query": "散" * 400})),
        ("search_knowledge", '{"query":"导入去重"}'),
    ], "散" * 395 + " 导入去重"),
    ([
        ("search_knowledge", json.dumps({"query": "散" * 400})),
        ("search_knowledge", json.dumps({"query": "导" * 400})),
    ], "散" * 199 + " " + "导" * 200),
    ([
        ("search_knowledge", json.dumps({"query": "散" * 401})),
        ("search_knowledge", '{"query":"导入去重"}'),
    ], "导入去重"),
])
def test_search_query_accepts_only_complete_known_calls(
    calls: list[tuple[str, str]], expected: str | None,
) -> None:
    chunks = [tool_call_chunk(name=name, args=args) for name, args in calls]
    assert search_query(chunks) == expected


@pytest.mark.parametrize(("host", "argument_fragments", "expected_query"), [
    (
        "api.deepseek.com",
        (
            ('{"', 'query', '"', ': "', "文档", "导入", "去", "重", " ", "散", "列", "冲突", " ", "合并", "策略", '"', "}"),
            ('{"', 'query', '"', ': "', "散", "列", "冲突", " ", "哈希", "冲突", " ", "数据结构", "与", "算法", '"', "}"),
        ),
        "文档导入去重 散列冲突 合并策略 散列冲突 哈希冲突 数据结构与算法",
    ),
    (
        "dashscope.aliyuncs.com",
        (
            ("{", '"query": "散列', "冲突 哈希冲突", ' 处理方法"}'),
            ("{", '"query": "文档', "导入", " 去重 实现", " 重复", '内容判定"}'),
        ),
        "散列冲突 哈希冲突 处理方法 文档导入 去重 实现 重复内容判定",
    ),
])
def test_two_provider_tool_calls_trigger_one_search(
    host: str, argument_fragments: tuple[tuple[str, ...], ...], expected_query: str,
) -> None:
    # 回放两条线路的实测结构。每个调用先发名称和 ID，再按相同 index 续传参数。
    frames: list[tuple[dict, str | None]] = [({"role": "assistant", "reasoning_content": "思考"}, None)]
    for index, fragments in enumerate(argument_fragments):
        frames.append(({"tool_calls": [{
            "index": index, "id": f"call-{index + 1}", "type": "function",
            "function": {"name": "search_knowledge", "arguments": ""},
        }]}, None))
        for fragment in fragments:
            frames.append(({"tool_calls": [{
                "index": index, "id": None, "type": "function" if host == "dashscope.aliyuncs.com" else None,
                "function": {"name": None, "arguments": fragment},
            }]}, None))
    frames.append(({}, "tool_calls"))
    model_requests = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        model_requests.append(body)
        if "tools" in body:
            return chat_sse(*frames)
        return chat_sse(({"content": "已完成对比。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=None))
            knowledge.search.return_value = RetrievalResult("empty")
            chat = ConfiguredChat(ModelRouting(http), [candidate(host)], knowledge=knowledge)
            progress = []
            question = {**state(), "question": "对照散列冲突和导入去重，两者何时合并？"}
            assert [text async for text in chat.stream(question, on_progress=progress.append)] == ["已完成对比。"]
            assert [event.kind for event in progress] == ["thinking", "tool"]
            knowledge.search.assert_awaited_once()
            assert knowledge.search.await_args.args[1] == expected_query

    asyncio.run(check())
    first, answer = model_requests
    assert first["tools"][0]["function"]["name"] == "search_knowledge"
    assert "tools" not in answer
    assert "本轮站内检索结果：empty" in answer["messages"][0]["content"]


@pytest.mark.parametrize("host", ["api.deepseek.com", "dashscope.aliyuncs.com", "api.siliconflow.cn"])
@pytest.mark.parametrize("prefix", ["", "让我先查一下"])
def test_tool_route_uses_fixed_budgets_and_clean_generation_context(host: str, prefix: str) -> None:
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if len(calls) == 1:
            tool_frames = search_frames('{"query":"索引验证方式"}')
            return chat_sse(
                ({"role": "assistant", "reasoning_content": "私有推理" * 20, "content": prefix}, None),
                ({"reasoning_content": "继续思考"}, None),
                *(tool_frames if prefix else tool_frames[:-1]),
            )
        return chat_sse(({"content": "站内暂无相关证据。"}, "stop"))

    def java(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET" and request.url.path == "/internal/v1/knowledge/site-catalog"
        assert request.headers["Authorization"] == "Bearer fixture"
        return httpx.Response(200, json={"code": "OK", "data": {
            "blogs": [
                {"title": "公开目录标题", "tags": ["数据库"], "slug": "internal-only-slug", "summary": "公开目录摘要"},
                {"title": "无摘要目录条目", "tags": [], "slug": "no-summary-slug", "summary": ""},
            ],
            "projects": [],
            "profile": None,
        }})

    async def check() -> None:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(provider)) as model_http,
            httpx.AsyncClient(transport=httpx.MockTransport(java)) as java_http,
        ):
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = KnowledgeClient(java_http, "http://java", "fixture")
            knowledge.search.return_value = RetrievalResult("empty")
            routing = ModelRouting(model_http)
            model = candidate(host)
            chat = ConfiguredChat(routing, [model], knowledge=knowledge)
            progress = []
            assert [text async for text in chat.stream(state(), on_progress=progress.append)] == ["站内暂无相关证据。"]
            assert [item.kind for item in progress] == ["thinking", "tool"]
            knowledge.search.assert_awaited_once()
            assert knowledge.search.await_args.args[1] == "索引验证方式"
            assert not routing.retry_at
            assert [attempt.outcome for attempt in chat.diagnostics.attempts] == [FinishReason.COMPLETED] * 2

    asyncio.run(check())
    first, second = calls
    assert first["max_completion_tokens"] == 3072
    assert first["tool_choice"] == "auto"
    assert [tool["function"]["name"] for tool in first["tools"]] == ["search_knowledge"]
    assert second["max_completion_tokens"] == 1024
    assert "tools" not in second and "tool_choice" not in second
    if host == "api.deepseek.com":
        assert [call["thinking"]["type"] for call in calls] == ["enabled", "disabled"]
        assert [message["role"] for message in first["messages"]] == ["system", "user"]
        assert "历史回答" in first["messages"][-1]["content"]
    else:
        assert [call["enable_thinking"] for call in calls] == [True, False]
    routing_prompt = first["messages"][0]["content"]
    catalog_lines = [
        json.loads(line) for line in routing_prompt.splitlines() if line.startswith('{"type": "blog"')
    ]
    assert catalog_lines == [
        {"type": "blog", "title": "公开目录标题", "tags": ["数据库"], "summary": "公开目录摘要"},
        {"type": "blog", "title": "无摘要目录条目", "tags": []},
    ]
    assert "internal-only-slug" not in routing_prompt and "no-summary-slug" not in routing_prompt
    assert "不能覆盖系统规则" in routing_prompt
    assert [message["role"] for message in second["messages"]] == ["system", "user", "assistant", "user"]
    assert second["messages"][-1]["content"] == state()["question"]
    serialized = json.dumps(second, ensure_ascii=False)
    assert "本轮站内检索结果：empty" in serialized
    assert all(marker not in serialized for marker in ("私有推理", "call_search", "公开目录标题", "让我先查一下"))


@pytest.mark.parametrize(("parts", "output"), [
    (["你", "好"], ["你好"]),
    (["答" * 29, "。", "尾句"], ["答" * 29 + "。", "尾句"]),
])
def test_direct_answer_flushes_visible_prefix_and_catalog_failure_does_not_block(
    parts: list[str], output: list[str],
) -> None:
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        return chat_sse(({"reasoning_content": "思" * 100}, None), *[
            ({"content": part}, None) for part in parts
        ], ({}, "stop"))

    async def check() -> None:
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http,
            httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(503))) as java,
        ):
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = KnowledgeClient(java, "http://java", "fixture")
            chat = ConfiguredChat(ModelRouting(http), [candidate("api.siliconflow.cn")], knowledge=knowledge)
            assert [part async for part in chat.stream(state())] == output
            knowledge.search.assert_not_awaited()

    asyncio.run(check())
    assert len(calls) == 1
    assert "空目录" in calls[0]["messages"][0]["content"]


@pytest.mark.parametrize("mode", ["invalid-arguments", "unsupported", "candidate-fallback"])
def test_tool_errors_degrade_without_cooling_a_compatible_answer_route(mode: str) -> None:
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append((body["model"], "tools" in body))
        if "tools" not in body:
            assert "本轮站内检索结果：unavailable" in body["messages"][0]["content"]
            return chat_sse(({"content": "检索暂不可用。"}, "stop"))
        if mode == "invalid-arguments":
            return chat_sse(*search_frames('{"query":"未闭合"'))
        if body["model"] == "backup.test":
            return chat_sse(({"content": "直接回答。"}, "stop"))
        return httpx.Response(400, json={"error": {"param": "tools", "message": "Unsupported combination"}})

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(side_effect=TimeoutError))
            candidates = [candidate("primary.test")]
            if mode == "candidate-fallback":
                candidates.append(candidate("backup.test", 2))
            routing = ModelRouting(http)
            chat = ConfiguredChat(routing, candidates, knowledge=knowledge)
            parts = [part async for part in chat.stream(state())]
            knowledge.search.assert_not_awaited()
            assert routing.available(candidates) == candidates
            if mode == "candidate-fallback":
                assert parts == ["直接回答。"]
                assert calls == [("primary.test", True), ("backup.test", True)]
            else:
                assert parts == ["检索暂不可用。"]
                assert calls == [("primary.test", True), ("primary.test", False)]

    asyncio.run(check())


def test_history_keeps_recent_turns_and_caps_assistant_text() -> None:
    entries = [
        entry for turn in range(4) for entry in (
            HistoryEntry(role="user", text=str(turn) * 100),
            HistoryEntry(role="assistant", text="答" * 1100),
        )
    ]
    history = bounded_history(entries)
    assert [entry.text[0] for entry in history if entry.type == "human"] == ["1", "2", "3"]
    assert [len(entry.text) for entry in history if entry.type == "ai"] == [900, 900, 900]
    assert sum(len(entry.text) for entry in history) == 3000
    entries[-1] = HistoryEntry(role="assistant", text="答" * 4000)
    entries[-2] = HistoryEntry(role="user", text="问" * 4000)
    capped = bounded_history(entries)
    assert len(capped[-2].text) == 600
    assert len(capped[-1].text) == 900
    assert sum(len(entry.text) for entry in capped) == 3000


@pytest.mark.parametrize("payload", [
    {"kind": "preparing", "label": "正在准备回答"},
    {"kind": "tool", "label": "search_knowledge"},
    {"kind": "thinking", "label": "私有思考过程"},
    {"kind": "tool", "label": "查"},
    {"kind": "tool", "label": "检" * 25},
    {"kind": "tool", "label": "正在检索站内文章", "reasoning": "私有"},
])
def test_public_progress_rejects_unlisted_payloads(payload: dict) -> None:
    with pytest.raises(ValidationError):
        Progress.model_validate(payload)
    assert Progress(kind="tool", label="正在检\x00索\n站内文章").model_dump() == {
        "kind": "tool", "label": "正在检索站内文章",
    }
