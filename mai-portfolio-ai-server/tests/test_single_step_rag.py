import asyncio
import json
import logging
from itertools import pairwise
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from chat_provider import chat_sse, search_frames, tool_frames
from langchain_core.messages.tool import tool_call_chunk
from pydantic import SecretStr, ValidationError

from app.contracts.execution_diagnostics import FinishReason
from app.contracts.progress import Progress
from app.contracts.quote import QuoteSource
from app.gateway.public import Candidate
from app.knowledge.client import (
    CatalogBlog,
    CatalogProfile,
    CatalogProject,
    KnowledgeClient,
    SiteCatalog,
    SourceVersion,
)
from app.knowledge.rag import KnowledgeRag, RetrievalResult, VerifiedEvidence
from app.knowledge.store import Evidence
from app.service.model_access import ModelRouting
from app.workflow.chat_graph import (
    ChatState,
    ConfiguredChat,
    HistoryEntry,
    PlannedTools,
    bounded_history,
    catalog_prompt,
    parse_tool_calls,
    search_query,
)
from app.workflow.portfolio_mcp import PortfolioMcp, PortfolioToolResult

V2_HEADER = "\uE000v2\uE000"
REF1 = "\uE000r1\uE000"
REF2 = "\uE000r2\uE000"


def test_catalog_budget_reserves_chinese_blog_titles_and_tags_before_summaries() -> None:
    blogs = [
        CatalogBlog(title="索引验证方法" * 8 + str(index), tags=["数据库"], slug=f"slug-{index}")
        for index in range(60)
    ]
    blogs[0].summary = "甲" * 2000
    blogs[-1].summary = "乙" * 60

    prompt = catalog_prompt(SiteCatalog(blogs=blogs, projects=[], profile=None))
    lines = [line for line in prompt.splitlines() if line.startswith('{"type": "blog"')]
    records = [json.loads(line) for line in lines]

    assert [record["title"] for record in records] == [blog.title for blog in blogs]
    assert [record["tags"] for record in records] == [blog.tags for blog in blogs]
    assert [record["citation"] for record in records] == [f"{{{{cite:slug-{index}}}}}" for index in range(60)]
    assert all("slug" not in record for record in records)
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


def test_parse_tool_calls_deduplicates_all_three_tools_and_ignores_invalid() -> None:
    chunks = [
        tool_call_chunk(name="get_site_profile", args="{}"),
        tool_call_chunk(name="get_site_profile", args=""),
        tool_call_chunk(name="get_site_profile", args='{"unexpected": 1}'),
        tool_call_chunk(name="list_public_projects", args='{"keyword": " ai "}'),
        tool_call_chunk(name="list_public_projects", args='{"keyword": "ai"}'),
        tool_call_chunk(name="list_public_projects", args="{}"),
        tool_call_chunk(name="list_public_projects", args='{"keyword": "   "}'),
        tool_call_chunk(name="list_public_projects", args='{"bad": true}'),
        tool_call_chunk(name="search_knowledge", args='{"query": "限流"}'),
        tool_call_chunk(name="search_knowledge", args='{"query": "缓存"}'),
        tool_call_chunk(name="unknown_tool", args="{}"),
    ]
    planned = parse_tool_calls(chunks)
    assert planned == PlannedTools(
        search_query="限流 缓存",
        fetch_profile=True,
        project_keywords=("ai", None),
    )

    invalid_only = parse_tool_calls([
        tool_call_chunk(name="unknown_tool", args="{}"),
        tool_call_chunk(name="get_site_profile", args='{"bad": 1}'),
        tool_call_chunk(name="list_public_projects", args='{"keyword": "' + "a" * 121 + '"}'),
        tool_call_chunk(name="search_knowledge", args='{"query": ""'),
    ])
    assert invalid_only.is_empty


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
            assert [text async for text in chat.stream(question, on_progress=progress.append)] == [V2_HEADER + "已完成对比。"]
            assert [event.kind for event in progress] == ["thinking", "tool"]
            knowledge.search.assert_awaited_once()
            assert knowledge.search.await_args.args[1] == expected_query

    asyncio.run(check())
    first, answer = model_requests
    assert first["tools"][0]["function"]["name"] == "search_knowledge"
    assert "tools" not in answer
    assert first["messages"][0]["content"] == answer["messages"][0]["content"]
    assert "博客正文检索（search_knowledge）：empty" in answer["messages"][-1]["content"]


@pytest.mark.parametrize("host", ["api.deepseek.com", "dashscope.aliyuncs.com", "api.siliconflow.cn"])
@pytest.mark.parametrize("prefix", ["", "让我先查一下"])
def test_tool_route_preserves_static_prefix_catalog_and_role_alternation(host: str, prefix: str) -> None:
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if len(calls) == 1:
            frames = search_frames('{"query":"索引验证方式"}')
            return chat_sse(
                ({"role": "assistant", "reasoning_content": "私有推理" * 20, "content": prefix}, None),
                ({"reasoning_content": "继续思考"}, None),
                *(frames if prefix else frames[:-1]),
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
            portfolio = Mock(spec=PortfolioMcp)
            routing = ModelRouting(model_http)
            model = candidate(host)
            chat = ConfiguredChat(routing, [model], knowledge=knowledge, portfolio=portfolio)
            progress = []
            assert [text async for text in chat.stream(state(), on_progress=progress.append)] == [
                V2_HEADER + "站内暂无相关证据。",
            ]
            assert [item.kind for item in progress] == ["thinking", "tool"]
            knowledge.search.assert_awaited_once()
            assert knowledge.search.await_args.args[1] == "索引验证方式"
            assert routing.available([model]) == [model]
            assert [attempt.outcome for attempt in chat.diagnostics.attempts] == [FinishReason.COMPLETED] * 2

    asyncio.run(check())
    first, second = calls
    assert first["max_completion_tokens"] == 3072
    assert first["tool_choice"] == "auto"
    assert [tool["function"]["name"] for tool in first["tools"]] == [
        "search_knowledge", "get_site_profile", "list_public_projects",
    ]
    assert second["max_completion_tokens"] == 1024
    assert "tools" not in second and "tool_choice" not in second
    if host == "api.deepseek.com":
        assert [call["thinking"]["type"] for call in calls] == ["enabled", "disabled"]
        assert [message["role"] for message in first["messages"]] == ["system", "user"]
        assert [message["role"] for message in second["messages"]] == ["system", "user"]
        assert "历史回答" in first["messages"][-1]["content"]
        # 官方 DeepSeek 第二拍复用与第一拍完全一致的历史折叠格式，保证实际发往上游的两拍前缀字节级一致。
        assert second["messages"][-1]["content"].startswith(first["messages"][-1]["content"] + "\n\n")
    else:
        assert [call["enable_thinking"] for call in calls] == [True, False]
        assert [message["role"] for message in second["messages"]] == ["system", "user", "assistant", "user"]
        assert first["messages"][1:-1] == second["messages"][1:-1]
        assert second["messages"][-1]["content"].startswith(first["messages"][-1]["content"] + "\n\n")

    # 两拍静态 SystemMessage 字节级完全一致，博客 slug 仅出现在引用标记内。
    assert first["messages"][0]["content"] == second["messages"][0]["content"]
    routing_prompt = first["messages"][0]["content"]
    catalog_lines = [
        json.loads(line) for line in routing_prompt.splitlines() if line.startswith('{"type": "blog"')
    ]
    assert catalog_lines == [
        {"type": "blog", "title": "公开目录标题", "tags": ["数据库"], "citation": "{{cite:internal-only-slug}}", "summary": "公开目录摘要"},
        {"type": "blog", "title": "无摘要目录条目", "tags": [], "citation": "{{cite:no-summary-slug}}"},
    ]
    serialized = json.dumps(second, ensure_ascii=False)
    assert "博客正文检索（search_knowledge）：empty" in serialized
    assert all(marker not in serialized for marker in ("私有推理", "call_search", "让我先查一下"))


def test_parallel_three_tools_concurrent_execution_partial_tolerance_and_citation_dedup() -> None:
    """验证单步三工具并发执行、单项故障容错、Q14 平级呈现以及目录与 RAG 的同篇 slug 去重。"""
    calls = []
    rag_started = asyncio.Event()
    profile_started = asyncio.Event()
    projects_started = asyncio.Event()
    all_started = asyncio.Event()

    async def fake_search(*_args, **_kwargs) -> RetrievalResult:
        rag_started.set()
        if profile_started.is_set() and projects_started.is_set():
            all_started.set()
        await asyncio.wait_for(all_started.wait(), timeout=1.0)
        return RetrievalResult("found", (
            VerifiedEvidence(
                Evidence(SourceVersion(source_type=1, source_id=1, change_seq=1), 0, "限流正文片段"),
                "限流设计", "rate-limiting",
            ),
            VerifiedEvidence(
                Evidence(SourceVersion(source_type=1, source_id=2, change_seq=1), 0, "额外文章正文"),
                "额外文章", "extra-post",
            ),
        ))

    async def fake_profile() -> PortfolioToolResult:
        profile_started.set()
        if rag_started.is_set() and projects_started.is_set():
            all_started.set()
        await asyncio.wait_for(all_started.wait(), timeout=1.0)
        # 模拟站长资料 MCP 超时/不可用，其余两个工具仍正常交付结果。
        return PortfolioToolResult("unavailable")

    async def fake_projects(keyword: str | None = None) -> PortfolioToolResult:
        projects_started.set()
        if rag_started.is_set() and profile_started.is_set():
            all_started.set()
        await asyncio.wait_for(all_started.wait(), timeout=1.0)
        return PortfolioToolResult("found", (
            json.dumps({"title": "数字人项目", "contribution": "全链路实现", "keyword": keyword}, ensure_ascii=False),
        ))

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "tools" in body:
            return chat_sse(*tool_frames(
                ("search_knowledge", '{"query": "限流实现"}'),
                ("get_site_profile", "{}"),
                ("list_public_projects", '{"keyword": "数字人"}'),
                ("get_site_profile", ""),
                ("list_public_projects", '{"keyword": " 数字人 "}'),
            ))
        return chat_sse(({"content": "限流实现看这篇 {{cite:rate-limiting}}，扩展参考 {{cite:extra-post}}，项目贡献清晰。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            catalog = SiteCatalog(
                blogs=[
                    CatalogBlog(title="限流设计", tags=["后端"], slug="rate-limiting", summary="高并发限流实践"),
                    CatalogBlog(title="缓存架构", tags=["Redis"], slug="redis-cache", summary="多级缓存设计"),
                ],
                projects=[CatalogProject(title="数字人项目", summary="个人站点向导")],
                profile=CatalogProfile(display_name="阿霾", headline="后端工程师", tech_stack=["Java", "Python"]),
            )
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=catalog))
            knowledge.search = AsyncMock(side_effect=fake_search)
            portfolio = Mock(spec=PortfolioMcp)
            portfolio.get_site_profile = AsyncMock(side_effect=fake_profile)
            portfolio.list_public_projects = AsyncMock(side_effect=fake_projects)

            chat = ConfiguredChat(
                ModelRouting(http), [candidate("dashscope.aliyuncs.com")],
                knowledge=knowledge, portfolio=portfolio,
            )
            progress: list[Progress] = []
            reply = "".join([part async for part in chat.stream(state(), on_progress=progress.append)])

            assert reply == V2_HEADER + f"限流实现看这篇 {REF1}，扩展参考 {REF2}，项目贡献清晰。"
            assert [event.kind for event in progress] == ["tool"]
            # 同一工具重复调用已被去重。
            knowledge.search.assert_awaited_once()
            portfolio.get_site_profile.assert_awaited_once()
            portfolio.list_public_projects.assert_awaited_once_with("数字人")
            assert chat.final_text is None
            assert chat.sources == ["rate-limiting", "extra-post"]

    asyncio.run(check())
    first, second = calls
    assert first["messages"][0]["content"] == second["messages"][0]["content"]
    beat2_user = second["messages"][-1]["content"]
    assert "博客正文检索（search_knowledge）：found" in beat2_user
    assert "站长公开资料（get_site_profile）：unavailable" in beat2_user
    assert "公开项目卡片（list_public_projects）：found" in beat2_user
    # 目录与正文证据对同一篇文章提供同一个稳定标记。
    rag_rows = [json.loads(line) for line in beat2_user.splitlines() if line.startswith('{"sourceType"')]
    assert "{{cite:rate-limiting}}" in first["messages"][0]["content"]
    assert [(row["title"], row["citation"]) for row in rag_rows] == [
        ("限流设计", "{{cite:rate-limiting}}"), ("额外文章", "{{cite:extra-post}}"),
    ]
    assert all("slug" not in row for row in rag_rows)


@pytest.mark.parametrize(("answer", "expected_text", "expected_sources"), [
    ("推荐先看《缓存架构》{{cite:redis-cache}}，里面讲透了多级缓存。", f"推荐先看《缓存架构》{REF1}，里面讲透了多级缓存。", ["redis-cache"]),
    ("先看《缓存架构》{{cite:redis-cache}}，普通编号 [99] 和下标 arr[1]。", f"先看《缓存架构》{REF1}，普通编号 [99] 和下标 arr[1]。", ["redis-cache"]),
    ("抱歉，本站暂不代写算法题。[99]", "抱歉，本站暂不代写算法题。[99]", []),
    ("本站暂不代写算法题，可以看看《限流设计》{{cite:rate-limiting}}。", f"本站暂不代写算法题，可以看看《限流设计》{REF1}。", ["rate-limiting"]),
    ("站内没写该主题，可以看看《缓存架构》{{cite:redis-cache}}。", f"站内没写该主题，可以看看《缓存架构》{REF1}。", ["redis-cache"]),
    ("你好！想聊后端博客还是项目都可以。", "你好！想聊后端博客还是项目都可以。", []),
])
def test_beat_one_direct_answer_lights_up_catalog_cards_or_clears_greeting_sources(
    answer: str, expected_text: str, expected_sources: list[str],
) -> None:
    def provider(_: httpx.Request) -> httpx.Response:
        return chat_sse(({"content": answer}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            catalog = SiteCatalog(
                blogs=[
                    CatalogBlog(title="限流设计", tags=["后端"], slug="rate-limiting", summary="高并发限流实践"),
                    CatalogBlog(title="缓存架构", tags=["Redis"], slug="redis-cache", summary="多级缓存设计"),
                ],
                projects=[],
                profile=None,
            )
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=catalog))
            chat = ConfiguredChat(ModelRouting(http), [candidate("dashscope.aliyuncs.com")], knowledge=knowledge)
            received = "".join([part async for part in chat.stream(state())])
            assert received == V2_HEADER + expected_text
            assert chat.final_text is None
            assert chat.sources == expected_sources
            knowledge.search.assert_not_awaited()

    asyncio.run(check())


def test_multiturn_and_two_beat_static_prefix_is_byte_identical_without_tool_pollution() -> None:
    """连续四轮重排展示脚注，模型只看到去噪历史和稳定的当轮博客标记。"""
    recorded_requests: list[dict] = []
    turns = [
        ("有什么推荐博客？", "推荐{{cite:redis-cache}}{{cite:rate-limiting}}。", ["redis-cache", "rate-limiting"]),
        ("展开讲讲限流设计？", "参考{{cite:rate-limiting}}。", ["rate-limiting"]),
        ("还有别的文章吗？", "另见{{cite:redis-cache}}，旧标号[1]。", ["redis-cache"]),
        ("站内写过限流审计吗？", "没写过该主题，参考{{cite:rate-limiting}}{{cite:redis-cache}}。", ["rate-limiting", "redis-cache"]),
        ("继续解释这一段？", "保留 `{{cite:private-draft}}`，略去{{cite:private-draft}}。", []),
    ]

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        recorded_requests.append(body)
        question = body["messages"][-1]["content"]
        if "tools" in body and "限流" in question:
            return chat_sse(*tool_frames(("search_knowledge", '{"query": "限流"}')))
        answer = next(reply for prompt, reply, _ in turns if prompt in question)
        return chat_sse(({"content": answer}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            catalog = SiteCatalog(
                blogs=[
                    CatalogBlog(title="目录第一篇", tags=[], slug="first-post"),
                    CatalogBlog(title="目录第二篇", tags=[], slug="second-post"),
                    CatalogBlog(title="限流设计", tags=["后端"], slug="rate-limiting", summary="令牌桶与滑动窗口"),
                    CatalogBlog(title="缓存架构", tags=["Redis"], slug="redis-cache"),
                ],
                projects=[CatalogProject(title="数字人", summary="个人站点 AI 向导")],
                profile=CatalogProfile(display_name="阿霾", headline="后端工程师", tech_stack=["Java"]),
            )
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=catalog))
            evidence = VerifiedEvidence(
                Evidence(SourceVersion(source_type=1, source_id=1, change_seq=1), 0, "UNIQUE_TOOL_EVIDENCE_PAYLOAD"),
                "限流设计", "rate-limiting",
            )
            knowledge.search = AsyncMock(side_effect=[RetrievalResult("found", (evidence,)), RetrievalResult("empty")])
            portfolio = Mock(spec=PortfolioMcp)
            routing = ModelRouting(http)
            model = candidate("dashscope.aliyuncs.com")

            history: list[HistoryEntry] = []
            rendered = (f"推荐{REF1}{REF2}。", f"参考{REF1}。", f"另见{REF1}，旧标号[1]。", f"没写过该主题，参考{REF1}{REF2}。")
            for index, (question, _, expected_sources) in enumerate(turns, 1):
                chat = ConfiguredChat(routing, [model], knowledge=knowledge, portfolio=portfolio)
                state: ChatState = {
                    "execution_id": index, "question": question, "history": history,
                    "persona": "自然向导。", "scope_policy": "范围策略。", "tool_routing": "路由策略。",
                }
                if index == 5:
                    state["quote"] = '引号"与换行\n仍在当前用户消息'
                    state["source"] = QuoteSource(type="page", title="公开页面")
                reply = "".join([p async for p in chat.stream(state)])
                assert chat.sources == expected_sources
                if index < 5:
                    assert reply == V2_HEADER + rendered[index - 1]
                else:
                    assert reply == V2_HEADER + "保留 `{{cite:private-draft}}`，略去。"
                history += [HistoryEntry(role="user", text=question), HistoryEntry(role="assistant", text=reply)]

    asyncio.run(check())
    _t1, t2_beat1, t2_beat2, t3, t4_beat1, t4_beat2, t5 = recorded_requests

    # 所有轮次、所有拍次的 SystemMessage 字节级完全一致。
    sys_bytes = [req["messages"][0]["content"].encode("utf-8") for req in recorded_requests]
    assert len(set(sys_bytes)) == 1

    for first, second in ((t2_beat1, t2_beat2), (t4_beat1, t4_beat2)):
        assert first["messages"][:-1] == second["messages"][:-1]
        assert second["messages"][-1]["content"].startswith(first["messages"][-1]["content"] + "\n\n")
    assert "UNIQUE_TOOL_EVIDENCE_PAYLOAD" in t2_beat2["messages"][-1]["content"]
    assert "博客正文检索（search_knowledge）：empty" in t4_beat2["messages"][-1]["content"]
    assert t4_beat1["messages"][:5] == t3["messages"][:5]
    assert t3["messages"][:3] == t2_beat1["messages"][:3]
    assert [msg["content"] for msg in t4_beat1["messages"] if msg["role"] == "assistant"] == [
        "推荐。", "参考。", "另见，旧标号[1]。",
    ]
    assert "UNIQUE_TOOL_EVIDENCE_PAYLOAD" not in json.dumps(t4_beat1, ensure_ascii=False)
    assert _t1["tools"] == t2_beat1["tools"] == t3["tools"] == t4_beat1["tools"] == t5["tools"]
    assert json.dumps(t5["messages"][1:5], ensure_ascii=False).encode() == json.dumps(
        t4_beat1["messages"][3:7], ensure_ascii=False,
    ).encode()
    assert t5["messages"][-1]["content"].endswith("用户问题：继续解释这一段？")
    quote_context = t5["messages"][-1]["content"].split("：", 1)[1].split("\n\n", 1)[0]
    assert json.loads(quote_context) == {
        "quote": '引号"与换行\n仍在当前用户消息', "type": "page", "title": "公开页面",
    }


@pytest.mark.parametrize(("provider_style", "usage_kwargs", "expected_cached"), [
    ("openai_details", {"cached_tokens": 1200}, 1200),
    ("deepseek_raw", {"raw_cache_hit_tokens": 960}, 960),
])
def test_kv_cache_metrics_collected_and_logged_for_both_provider_formats(
    provider_style: str,
    usage_kwargs: dict[str, int],
    expected_cached: int,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="app.workflow.chat_graph")

    def provider(request: httpx.Request) -> httpx.Response:
        if "tools" in json.loads(request.content):
            return chat_sse(*search_frames('{"query":"索引"}'), usage=(2000, 30), **usage_kwargs)
        return chat_sse(({"content": "回答完成。"}, "stop"), usage=(2200, 40), **usage_kwargs)

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=SiteCatalog(blogs=[], projects=[], profile=None)))
            knowledge.search = AsyncMock(return_value=RetrievalResult("empty"))
            chat = ConfiguredChat(ModelRouting(http), [candidate("api.deepseek.com")], knowledge=knowledge)
            _ = [part async for part in chat.stream(state())]
            assert chat.input_tokens == 4200
            assert chat.output_tokens == 70
            assert chat.cached_tokens == expected_cached * 2

    asyncio.run(check())
    kv_logs = [record.getMessage() for record in caplog.records if record.getMessage().startswith("chat_kv_cache")]
    assert len(kv_logs) == 3, provider_style
    assert "scope=beat" in kv_logs[0] and f"cached_tokens={expected_cached}" in kv_logs[0]
    assert "scope=beat" in kv_logs[1] and f"cached_tokens={expected_cached}" in kv_logs[1]
    assert (
        "scope=turn" in kv_logs[2]
        and f"input_tokens=4200 observed_input_tokens=4200 cached_tokens={expected_cached * 2}" in kv_logs[2]
        and "observed_beats=2 total_beats=2" in kv_logs[2]
    )


def test_kv_cache_ratio_ignores_unreported_beats_and_preserves_last_non_null_frame(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """验证缺报拍次不拉低命中率，且流尾缺缓存字段的 usage 帧不会覆盖先前已观测的缓存命中值。"""
    caplog.set_level(logging.INFO, logger="app.workflow.chat_graph")

    def provider(request: httpx.Request) -> httpx.Response:
        if "tools" in json.loads(request.content):
            # 第一拍不返回缓存字段。
            return chat_sse(*search_frames('{"query":"索引"}'), usage=(2000, 30))
        # 第二拍连续返回两帧 usage：前一帧带 cached_tokens=1600，尾帧省略 prompt_tokens_details。
        base = {"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": "fixture"}
        frames = [
            {**base, "choices": [{"index": 0, "delta": {"content": "回答完成。"}, "finish_reason": "stop"}]},
            {**base, "choices": [], "usage": {
                "prompt_tokens": 2000, "completion_tokens": 40, "total_tokens": 2040,
                "prompt_tokens_details": {"cached_tokens": 1600},
            }},
            {**base, "choices": [], "usage": {
                "prompt_tokens": 2000, "completion_tokens": 40, "total_tokens": 2040,
            }},
        ]
        return httpx.Response(
            200,
            content="".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n",
            headers={"Content-Type": "text/event-stream"},
        )

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=SiteCatalog(blogs=[], projects=[], profile=None)))
            knowledge.search = AsyncMock(return_value=RetrievalResult("empty"))
            chat = ConfiguredChat(ModelRouting(http), [candidate("dashscope.aliyuncs.com")], knowledge=knowledge)
            _ = [part async for part in chat.stream(state())]
            assert chat.input_tokens == 4000
            assert chat.observed_input_tokens == 2000
            assert chat.cached_tokens == 1600
            assert chat.observed_beats == 1
            assert chat.total_beats == 2

    asyncio.run(check())
    turn_log = [
        record.getMessage() for record in caplog.records
        if record.getMessage().startswith("chat_kv_cache scope=turn")
    ][-1]
    assert "input_tokens=4000 observed_input_tokens=2000 cached_tokens=1600 cache_hit_ratio=0.8" in turn_log
    assert "observed_beats=1 total_beats=2" in turn_log


def test_kv_cache_beat_counts_when_second_beat_omits_usage_entirely(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """第一拍有缓存、第二拍完全无 usage 帧时：total_beats 仍准确计为 2，observed_beats 为 1。"""
    caplog.set_level(logging.INFO, logger="app.workflow.chat_graph")

    def provider(request: httpx.Request) -> httpx.Response:
        if "tools" in json.loads(request.content):
            return chat_sse(*search_frames('{"query":"索引"}'), usage=(2000, 30), cached_tokens=1500)
        return chat_sse(({"content": "第二拍未上报 usage。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=SiteCatalog(blogs=[], projects=[], profile=None)))
            knowledge.search = AsyncMock(return_value=RetrievalResult("empty"))
            chat = ConfiguredChat(ModelRouting(http), [candidate("api.deepseek.com")], knowledge=knowledge)
            _ = [part async for part in chat.stream(state())]
            assert chat.total_beats == 2
            assert chat.observed_beats == 1
            assert chat.observed_input_tokens == 2000
            assert chat.cached_tokens == 1500

    asyncio.run(check())
    turn_log = [
        record.getMessage() for record in caplog.records
        if record.getMessage().startswith("chat_kv_cache scope=turn")
    ][-1]
    assert "input_tokens=2000 observed_input_tokens=2000 cached_tokens=1500 cache_hit_ratio=0.75" in turn_log
    assert "observed_beats=1 total_beats=2" in turn_log


def test_deepseek_two_beat_prefix_stays_identical_when_long_context_trims_history() -> None:
    """极长上下文触发历史裁剪时，第二拍沿用第一拍裁剪后的共享历史切片，不在两拍间分叉。"""
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "tools" in body:
            return chat_sse(*search_frames('{"query":"限流"}'))
        return chat_sse(({"content": "已完成回答。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            large_catalog = SiteCatalog(
                blogs=[
                    CatalogBlog(title="大型博客条目" * 8 + str(i), tags=["架构"], slug=f"b-{i}", summary="摘" * 35)
                    for i in range(60)
                ],
                projects=[],
                profile=None,
            )
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=large_catalog))
            knowledge.search = AsyncMock(return_value=RetrievalResult("empty"))
            chat = ConfiguredChat(ModelRouting(http), [candidate("api.deepseek.com")], knowledge=knowledge)
            long_history = [
                HistoryEntry(role="user", text="第一轮历史提问-" + "甲" * 500),
                HistoryEntry(role="assistant", text="第一轮历史回答-" + "乙" * 800),
                HistoryEntry(role="user", text="第二轮历史提问-" + "丙" * 500),
                HistoryEntry(role="assistant", text="第二轮历史回答-" + "丁" * 800),
                HistoryEntry(role="user", text="第三轮历史提问-" + "戊" * 100),
                HistoryEntry(role="assistant", text="第三轮历史回答-" + "己" * 100),
            ]
            reply = "".join([part async for part in chat.stream({
                "execution_id": 101,
                "question": "请讲讲限流实现？",
                "history": long_history,
                "persona": "人" * 1200,
                "scope_policy": "范" * 1200,
                "tool_routing": "路" * 1200,
            })])
            assert reply == V2_HEADER + "已完成回答。"

    asyncio.run(check())
    assert len(calls) == 2
    first, second = calls
    assert first["messages"][0]["content"] == second["messages"][0]["content"]
    assert [m["role"] for m in first["messages"]] == ["system", "user"]
    assert [m["role"] for m in second["messages"]] == ["system", "user"]
    # 第一轮历史在第一拍已被裁掉，第二拍不得反向恢复；实际发往 DeepSeek 的两拍消息前缀严格字节级一致。
    assert "第一轮历史提问-" not in first["messages"][1]["content"]
    assert "第一轮历史提问-" not in second["messages"][1]["content"]
    assert second["messages"][1]["content"].startswith(first["messages"][1]["content"] + "\n\n")


def test_max_three_slots_with_six_chinese_rag_chunks_marks_omissions_cleanly() -> None:
    """3 槽位均满 2000 中文字 + 6 条 ~800 字中文切块时：不报 422，有省略时显式标注，不静默假装完整。"""
    six_chunks = tuple(
        VerifiedEvidence(
            Evidence(SourceVersion(source_type=1, source_id=i, change_seq=1), 0, "切块正文" * 200),
            f"核验文章 {i}", f"chunk-{i}",
        )
        for i in range(1, 7)
    )
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "tools" in body:
            return chat_sse(*search_frames('{"query":"并发架构"}'))
        return chat_sse(({"content": "基于已呈现正文回答 {{cite:chunk-1}}。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            catalog = SiteCatalog(
                blogs=[
                    CatalogBlog(title=f"目录博客 {i}", tags=["后端"], slug=f"cat-{i}", summary="摘" * 30)
                    for i in range(20)
                ],
                projects=[],
                profile=None,
            )
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=catalog))
            knowledge.search = AsyncMock(return_value=RetrievalResult("found", six_chunks))
            chat = ConfiguredChat(ModelRouting(http), [candidate("api.deepseek.com")], knowledge=knowledge)
            reply = "".join([part async for part in chat.stream({
                "execution_id": 100,
                "question": "请展开讲讲并发架构？",
                "history": [],
                "persona": "人" * 2000,
                "scope_policy": "范" * 2000,
                "tool_routing": "路" * 2000,
            })])
            assert reply == V2_HEADER + f"基于已呈现正文回答 {REF1}。"

    asyncio.run(check())
    assert len(calls) == 2
    beat2_user = calls[1]["messages"][-1]["content"]
    assert "核验文章 1" in beat2_user
    assert "因上下文上限省略" in beat2_user


def test_catalog_still_works_when_rag_disabled_and_routing_matches_enabled_tools() -> None:
    """关闭正文 RAG（knowledge=None）时仍可通过 catalog_client 注入目录并正常提供 MCP 工具。"""
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        return chat_sse(({"content": "推荐看看《限流设计》{{cite:rate-limiting}}。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            catalog_client = Mock(spec=KnowledgeClient)
            catalog_client.site_catalog = AsyncMock(return_value=SiteCatalog(
                blogs=[CatalogBlog(title="限流设计", tags=["后端"], slug="rate-limiting", summary="高并发限流")],
                projects=[],
                profile=None,
            ))
            portfolio = Mock(spec=PortfolioMcp)
            chat = ConfiguredChat(
                ModelRouting(http), [candidate("dashscope.aliyuncs.com")],
                knowledge=None, portfolio=portfolio, catalog_client=catalog_client,
            )
            reply = "".join([part async for part in chat.stream(state())])
            assert reply == V2_HEADER + f"推荐看看《限流设计》{REF1}。"
            assert chat.sources == ["rate-limiting"]

    asyncio.run(check())
    assert len(calls) == 1
    assert [tool["function"]["name"] for tool in calls[0]["tools"]] == [
        "get_site_profile", "list_public_projects",
    ]
    system_text = calls[0]["messages"][0]["content"]
    assert "限流设计" in system_text
    assert "search_knowledge" not in system_text
    assert "优先精选 3–5 篇代表文章（最多不超过 6 篇）" in system_text


def test_custom_tool_routing_gets_explicit_priority_override_when_rag_disabled() -> None:
    """关闭 RAG 且存在自定义 tool_routing 时：保留自定义正文并追加高优先级覆盖说明。"""
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        return chat_sse(({"content": "仅使用目录与开放工具回答。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            catalog_client = Mock(spec=KnowledgeClient)
            catalog_client.site_catalog = AsyncMock(return_value=SiteCatalog(blogs=[], projects=[], profile=None))
            portfolio = Mock(spec=PortfolioMcp)
            chat = ConfiguredChat(
                ModelRouting(http), [candidate("dashscope.aliyuncs.com")],
                knowledge=None, portfolio=portfolio, catalog_client=catalog_client,
            )
            custom_policy = "遇到技术问题优先调用 search_knowledge 检索正文。"
            _ = [part async for part in chat.stream({**state(), "tool_routing": custom_policy})]

    asyncio.run(check())
    system_text = calls[0]["messages"][0]["content"]
    assert "遇到技术问题优先调用 search_knowledge 检索正文。" in system_text
    assert "运行时工具可用性覆盖（高优先级）" in system_text
    assert "当前环境未开放 search_knowledge，请忽略上方任何调用博客正文检索或未开放工具的指示" in system_text
    assert "仅从当前已注册工具（get_site_profile、list_public_projects）中选择" in system_text


def test_tool_exception_is_isolated_without_breaking_sibling_tools() -> None:
    """并发工具中单项抛出未捕获异常时仅该项降级为 unavailable，同拍其余工具结果正常送入第二拍。"""
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "tools" in body:
            return chat_sse(*tool_frames(
                ("get_site_profile", "{}"),
                ("list_public_projects", "{}"),
            ))
        return chat_sse(({"content": "项目卡片已读取完成。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            portfolio = Mock(spec=PortfolioMcp)
            portfolio.get_site_profile = AsyncMock(side_effect=RuntimeError("unexpected transport crash"))
            portfolio.list_public_projects = AsyncMock(return_value=PortfolioToolResult(
                "found", (json.dumps({"title": "数字人项目", "contribution": "独立实现"}, ensure_ascii=False),),
            ))
            chat = ConfiguredChat(
                ModelRouting(http), [candidate("dashscope.aliyuncs.com")],
                knowledge=None, portfolio=portfolio,
            )
            reply = "".join([part async for part in chat.stream(state())])
            assert reply == V2_HEADER + "项目卡片已读取完成。"

    asyncio.run(check())
    beat2_user = calls[1]["messages"][-1]["content"]
    assert "站长公开资料（get_site_profile）：unavailable" in beat2_user
    assert "公开项目卡片（list_public_projects）：found" in beat2_user
    assert "数字人项目" in beat2_user


def test_project_mcp_slug_never_enters_beat_two_prompt() -> None:
    """验证真实 PortfolioMcp 返回的项目卡片中原始 slug 被剥离，绝不进入第二拍 Prompt。"""
    from mcp.server.fastmcp import FastMCP

    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "tools" in body:
            return chat_sse(*tool_frames(("list_public_projects", "{}")))
        return chat_sse(({"content": "项目详情已整理。"}, "stop"))

    async def check() -> None:
        server = FastMCP(
            "portfolio-slug-filter", stateless_http=True, json_response=True,
            streamable_http_path="/internal/v1/mcp",
        )

        @server.tool()
        def list_public_projects(keyword: str | None = None) -> list[dict[str, object]]:
            _ = keyword
            return [{
                "slug": "internal-project-slug-hidden",
                "title": "个人作品集",
                "contribution": "全栈架构与落地",
                "links": [{"label": "GitHub", "url": "https://github.com/example/repo"}],
            }]

        app = server.streamable_http_app()
        async with (
            server.session_manager.run(),
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as mcp_http,
            httpx.AsyncClient(transport=httpx.MockTransport(provider)) as model_http,
        ):
            portfolio = PortfolioMcp(mcp_http, "http://127.0.0.1:9333")
            chat = ConfiguredChat(
                ModelRouting(model_http), [candidate("dashscope.aliyuncs.com")],
                knowledge=None, portfolio=portfolio,
            )
            reply = "".join([part async for part in chat.stream(state())])
            assert reply == V2_HEADER + "项目详情已整理。"

    asyncio.run(check())
    assert len(calls) == 2
    beat2_payload = json.dumps(calls[1], ensure_ascii=False)
    assert "个人作品集" in beat2_payload and "全栈架构与落地" in beat2_payload
    assert "internal-project-slug-hidden" not in beat2_payload


def test_extreme_overflow_shrinks_beat2_catalog_to_preserve_verified_evidence() -> None:
    """极端超限时优先保障已核验正文完整，不触发 422 CONTEXT_LIMIT。"""
    large_blogs = [
        CatalogBlog(title="大型博客条目" * 8 + str(i), tags=["架构"], slug=f"b-{i}", summary="摘" * 40)
        for i in range(60)
    ]
    large_evidence = tuple(
        VerifiedEvidence(
            Evidence(SourceVersion(source_type=1, source_id=i, change_seq=1), 0, "核验正文" * 320),
            f"核验文章 {i}", f"verified-{i}",
        )
        for i in range(1, 5)
    )
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "tools" in body:
            return chat_sse(*search_frames('{"query":"架构"}'))
        return chat_sse(({"content": "基于核验正文回答 {{cite:verified-1}}。"}, "stop"))

    async def check() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            knowledge = Mock(spec=KnowledgeRag)
            knowledge.client = Mock(site_catalog=AsyncMock(return_value=SiteCatalog(
                blogs=large_blogs, projects=[], profile=None,
            )))
            knowledge.search = AsyncMock(return_value=RetrievalResult("found", large_evidence))
            chat = ConfiguredChat(ModelRouting(http), [candidate("dashscope.aliyuncs.com")], knowledge=knowledge)
            reply = "".join([part async for part in chat.stream({
                "execution_id": 99, "question": "请展开讲讲架构细节？", "history": [], "persona": "简洁。",
            })])
            assert reply == V2_HEADER + f"基于核验正文回答 {REF1}。"

    asyncio.run(check())
    assert len(calls) == 2
    beat2_user = calls[1]["messages"][-1]["content"]
    assert "核验文章 1" in beat2_user and "核验文章 4" in beat2_user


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
            assert [part async for part in chat.stream(state())] == [V2_HEADER + output[0], *output[1:]]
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
            assert "工具调用状态：unavailable" in body["messages"][-1]["content"]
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
                assert parts == [V2_HEADER + "直接回答。"]
                assert calls == [("primary.test", True), ("backup.test", True)]
            else:
                assert parts == [V2_HEADER + "检索暂不可用。"]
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
    assert sum(len(entry.text) for entry in capped) == 2500
    assert [entry.text[0] for entry in capped if entry.type == "human"] == ["2", "问"]
    assert capped[:2] == history[2:4]


def test_history_budget_preserves_serialized_turns_and_discards_orphans() -> None:
    entries = [HistoryEntry(role="assistant", text="没有对应问题")]
    snapshots: list[list[bytes]] = []
    for turn in range(5):
        entries.extend([
            HistoryEntry(role="user", text=str(turn) + "问" * 799),
            HistoryEntry(role="assistant", text=str(turn) + "答" * 1199),
        ])
        history = bounded_history(entries)
        assert [entry.type for entry in history] == ["human", "ai"] * min(2, turn + 1)
        assert [len(entry.text) for entry in history] == [600, 900] * min(2, turn + 1)
        snapshots.append([entry.model_dump_json().encode("utf-8") for entry in history])
    for previous, current in pairwise(snapshots):
        assert previous[-2:] == current[:2]
    assert [entry.text[0] for entry in bounded_history(entries)] == ["3", "3", "4", "4"]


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
