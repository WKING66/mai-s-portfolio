import random

import pytest

from app.workflow.chat_graph import HistoryEntry, align_citations, bounded_history
from app.workflow.citation_stream import MAX_LABEL_LOOKAHEAD, StreamingCitations


@pytest.mark.parametrize("protected", [
    "```py\n[cite:long-slug] [1]\n```",
    "  ~~~~\n~~~\n[cite:long-slug]\n  ~~~~~",
    "`[cite:long-slug] [1]`",
    "```[cite:long-slug] [1]```",
    "``https://example.com/[cite:long-slug]`[long-slug]``",
    r"\[cite:long-slug] \[long-slug] \[1]",
    "arr[long-slug] arr[1]",
    "[long-slug](url) [long-slug][1] [2]()",
    "[long-slug]: https://example.com/[cite:long-slug]",
    "[cite:long-slug](<https://example.com>)",
    "![cite:long-slug][image-ref]",
    "[see [cite:long-slug]](url \"title ) [cite:fake]\")",
    "[cite:long-slug]: url \"title [cite:fake]\"",
    "[image]: url \"title [cite:fake]\"",
    "https://example.com/[cite:long-slug]?a[1]",
    "<https://example.com/[cite:long-slug]>",
    "[in-progress] [推荐] [redis]",
])
def test_literal_markdown_is_preserved_across_every_boundary(protected: str) -> None:
    raw = f"{protected}\n正文[cite:long-slug]。"
    expected = f"{protected}\n正文[1]。"
    for chunks in ([raw], list(raw), *([raw[:index], raw[index:]] for index in range(len(raw)))):
        citations = StreamingCitations(["long-slug"])
        actual = "".join(citations.feed(chunk) for chunk in chunks) + citations.flush()
        assert actual == expected, chunks
        assert citations.sources == ["long-slug"]


@pytest.mark.parametrize(("raw", "expected", "sources"), [
    ("值得一读![cite:long-slug]", "值得一读![1]", ["long-slug"]),
    ("值得一读![1]", "值得一读!", []),
    ("![cite:long-slug](url)", "![cite:long-slug](url)", []),
    ("![cite:long-slug][ref]", "![cite:long-slug][ref]", []),
    ("![cite:long-slug][cite:other]", "![cite:long-slug][cite:other]", []),
    ("![1][2]", "![1][2]", []),
    ("[参考](https://example.com\n下一段推荐[cite:long-slug]", "[参考](https://example.com\n下一段推荐[1]", ["long-slug"]),
    ('[参考](url "title\n下一段推荐[cite:long-slug]', '[参考](url "title\n下一段推荐[1]', ["long-slug"]),
    ("[参考](url 'title\n下段[2] [cite:long-slug]", "[参考](url 'title\n下段 [1]", ["long-slug"]),
    ("[参考](url 'it's)\n下段[cite:long-slug]", "[参考](url 'it's)\n下段[1]", ["long-slug"]),
    ("[note `code\n` 下一段[cite:long-slug]", "[note `code\n` 下一段[1]", ["long-slug"]),
    ("[1][cite:long-slug]", "[1]", ["long-slug"]),
    ("[cite:long-slug][1]", "[1]", ["long-slug"]),
    ("[1][cite:other][2][cite:long-slug][3]", "[1][2]", ["other", "long-slug"]),
    ("[long-slug][1]，[文档][1]", "[long-slug][1]，[文档][1]", []),
    ("[[cite:long-slug]]", "[[1]]", ["long-slug"]),
    ("[前缀 [cite:long-slug]]", "[前缀 [1]]", ["long-slug"]),
    ("区间 [0, 1) 详见 [cite:long-slug] [99]", "区间 [0, 1) 详见 [1] ", ["long-slug"]),
    ("[标签 [cite:long-slug]](https://example.com)", "[标签 [cite:long-slug]](https://example.com)", []),
    ("[标签 [cite:long-slug]][ref]", "[标签 [cite:long-slug]][ref]", []),
    (r"[标签 [cite:long-slug] \] `]([1])`](url)", r"[标签 [cite:long-slug] \] `]([1])`](url)", []),
    ("[引用 [cite:long-slug]] [标签 [cite:other]](url)", "[引用 [1]] [标签 [cite:other]](url)", ["long-slug"]),
])
def test_citation_boundaries_match_across_chunks(raw: str, expected: str, sources: list[str]) -> None:
    chunkings = [[raw[:index], raw[index:]] for index in range(len(raw) + 1)]
    chunkings.extend([raw[index:index + step] for index in range(0, len(raw), step)] for step in (1, 2, 3, 5))
    for chunks in chunkings:
        citations = StreamingCitations(["long-slug", "other"])
        actual = "".join(citations.feed(chunk) for chunk in chunks) + citations.flush()
        assert (actual, citations.sources) == (expected, sources), chunks
        first_pass = align_citations(actual, citations.sources)
        assert first_pass == (expected, sources), chunks
        assert align_citations(*first_pass) == first_pass, chunks


def test_unclosed_label_stops_buffering_at_lookahead_limit() -> None:
    citations = StreamingCitations(["long-slug"])
    padding = "长" * MAX_LABEL_LOOKAHEAD
    assert citations.feed("[前缀 [cite:long-slug]") == ""
    assert citations.feed(padding) == "[前缀 "
    assert citations.feed("文") == "[1]" + padding + "文"
    assert citations.sources == ["long-slug"]
    assert citations.flush() == ""


WRAPPED_SLUGS = ["datastruct", "rate-limiter-token-bucket-math", "long-slug", "other"]
WRAPPED_CASES = [
    (
        "站里有一篇专升本时期的[数据结构与算法]([cite:datastruct])笔记",
        "站里有一篇专升本时期的数据结构与算法[1]笔记",
        ["datastruct"],
    ),
    (
        (
            "- [从令牌桶到滑动窗口：高并发网关限流算法的数学模型与 Redis Lua 实现]"
            "([cite:rate-limiter-token-bucket-math]) —— 五种限流算法的对比与 Redis Lua 原子实现"
        ),
        (
            "- 从令牌桶到滑动窗口：高并发网关限流算法的数学模型与 Redis Lua 实现[1]"
            " —— 五种限流算法的对比与 Redis Lua 原子实现"
        ),
        ["rate-limiter-token-bucket-math"],
    ),
    ("[《标题》]([cite:datastruct])", "《标题》[1]", ["datastruct"]),
    ("[Redis]([cite:long-slug])", "Redis [1]", ["long-slug"]),
    ("[foo [bar]]([cite:datastruct])", "foo [bar] [1]", ["datastruct"]),
    ("[**《标题》**]([cite:datastruct])", "**《标题》**[1]", ["datastruct"]),
    ("[]([cite:datastruct])", "[1]", ["datastruct"]),
    ("Redis[]([cite:datastruct])", "Redis [1]", ["datastruct"]),
    ("][]([cite:datastruct])", "] [1]", ["datastruct"]),
    ("[标题]([cite:fake])", "标题", []),
    ("[]([cite:fake])", "", []),
    ("[ \t]([cite:fake])", " \t", []),
    ("[标题]([cite:bad\n])。", "标题。", []),
    ("[标题]([cite:bad)。", "标题。", []),
    ("[标题]([cite:bad(paren)])。", "标题。", []),
    ("[标题]([cite:bad]])。", "标题。", []),
    ("[标题]([cite:bad", "标题", []),
    ("[标题]( \t[cite:long-slug]  )", "标题[1]", ["long-slug"]),
    ("[标题]( \t< [cite:long-slug] >  )", "标题[1]", ["long-slug"]),
    ("[标题](<[cite:long-slug])", "标题", []),
    ("[`[cite:other] [99]`]([cite:long-slug])", "`[cite:other] [99]`[1]", ["long-slug"]),
    (r"[标签 \[cite:other\] \]]([cite:long-slug])", r"标签 \[cite:other\] \] [1]", ["long-slug"]),
    ("[标签 [cite:other] [99]]([cite:long-slug])", "标签 [1] [2]", ["other", "long-slug"]),
    ("[[cite:other]]([cite:long-slug])", "[1] [2]", ["other", "long-slug"]),
    ("[[cite:other]]([cite:other])", "[1] [1]", ["other"]),
    ("[[cite:fake] [99]]([cite:other])", " [1]", ["other"]),
    ("[标签 [cite:other]]([cite:fake])", "标签 [1]", ["other"]),
    ("[标签[path]]([cite:long-slug])[cite:other]", "标签[path] [1][2]", ["long-slug", "other"]),
    ("[外层 [标题]([cite:other])]", "[外层 标题[1]]", ["other"]),
    ("[标题]([cite:other])(推荐)", "标题[1] (推荐)", ["other"]),
    ("[标题]([cite:other]): 推荐", "标题[1] : 推荐", ["other"]),
    ("[https://example.com/]([cite:other])", "https://example.com/ [1]", ["other"]),
    ("[标题](https://example.com)", "[标题](https://example.com)", []),
    ("[doc](readme)", "[doc](readme)", []),
    ("[doc]([cite:other]/readme)", "[doc]([cite:other]/readme)", []),
    ('[doc]([cite:other] "title")', '[doc]([cite:other] "title")', []),
    ("![alt](url) ![alt]([cite:long-slug])", "![alt](url) ![alt]([cite:long-slug])", []),
    ("`[标题]([cite:other])`", "`[标题]([cite:other])`", []),
    ("```md\n[标题]([cite:other])\n```", "```md\n[标题]([cite:other])\n```", []),
    ("[ref]: [标题]([cite:other])", "[ref]: [标题]([cite:other])", []),
    ("https://example.com/[标题]([cite:other])", "https://example.com/[标题]([cite:other])", []),
]

REVIEW_CASES = [
    ("[太强了!]([cite:fake])[数据结构]([cite:datastruct])", "太强了! 数据结构[1]", ["datastruct"]),
    ("[!]([cite:fake])[cite:other][cite:datastruct]", "! [1][2]", ["other", "datastruct"]),
    (f"[!]([cite:{'x' * 600}])[标题]([cite:other])", "! 标题[1]", ["other"]),
    ("[!]([cite:bad\n])[cite:other][cite:datastruct]", "! [1][2]", ["other", "datastruct"]),
    (
        "[[a](https://example.com/]([cite:other]) 后文[cite:long-slug]",
        "[a](https://example.com/ [1] 后文[2]",
        ["other", "long-slug"],
    ),
    ("[[a](https://example.com/]([cite:fake])正文[cite:other]", "[a](https://example.com/ 正文[1]", ["other"]),
    ("[[a](/]([cite:other]))", "[a](/ [1])", ["other"]),
    ("[`https://example.com/`]([cite:other])", "`https://example.com/`[1]", ["other"]),
    ("前文[标题]([cite:bad\n下一行推荐[cite:other]。", "前文标题\n下一行推荐[1]。", ["other"]),
    (
        "前文[标题]([cite:bad\n下一行正常内容。\n第三行[cite:other]",
        "前文标题\n下一行正常内容。\n第三行[1]",
        ["other"],
    ),
    ("[标题](\n\n[cite:other])", "[标题](\n\n[1])", ["other"]),
    ("[标题]([cite:bad\r\n\t])。", "标题。", []),
    ("[标题]([cite:bad\\\n后文[cite:other]。", "标题\n后文[1]。", ["other"]),
    ("[标题]([cite:bad\n\n])。", "标题\n\n])。", []),
    ("[标题]([cite:bad]\n后文[cite:other]。", "标题\n后文[1]。", ["other"]),
    ("[[a](b]([cite:other]) 后文[cite:long-slug]", "[a](b [1] 后文[2]", ["other", "long-slug"]),
    ("[[a](b]([cite:fake]) 后文[cite:long-slug]", "[a](b 后文[1]", ["long-slug"]),
    ('[[a](b "未闭合]([cite:other]) 后文[cite:long-slug]', '[a](b "未闭合[1] 后文[2]', ["other", "long-slug"]),
    ("[https://example.com/]([cite:fake])正文[cite:other]", "https://example.com/ 正文[1]", ["other"]),
    (
        "[https://example.com/` a`]([cite:other]) 后文[cite:long-slug]",
        "https://example.com/` a\\`[1] 后文[2]",
        ["other", "long-slug"],
    ),
    (
        "[https://example.com/` a`]([cite:other]) 后文[cite:long-slug]\n`[99]`",
        "https://example.com/` a\\`[1] 后文[2]\n`[99]`",
        ["other", "long-slug"],
    ),
    ("[[a](b` ) c`]([cite:other]) 后文[cite:long-slug]", "[a](b` ) c`[1] 后文[2]", ["other", "long-slug"]),
    (
        "[[a](b`) c`]([cite:other]) 后文[cite:long-slug]\n`[99]`",
        "[a](b`) c\\`[1] 后文[2]\n`[99]`",
        ["other", "long-slug"],
    ),
    ("[~~~foo]([cite:other])\n正文[cite:long-slug]", "\\~~~foo [1]\n正文[2]", ["other", "long-slug"]),
    ("  [~~~foo]([cite:other])\n正文[cite:long-slug]", "  \\~~~foo [1]\n正文[2]", ["other", "long-slug"]),
    ("\t[~~~foo]([cite:other])\n正文[cite:long-slug]", "\t\\~~~foo [1]\n正文[2]", ["other", "long-slug"]),
    ("正文 [~~~foo]([cite:other])", "正文 ~~~foo [1]", ["other"]),
    ("[[ref]: url]([cite:other]) 后文[cite:long-slug]", "\\[ref]: url [1] 后文[2]", ["other", "long-slug"]),
    ("[foo [bar]]([cite:fake])[cite:other]", "foo [bar] [1]", ["other"]),
    (f"[foo [bar]]([cite:{'x' * 600}])[cite:other]", "foo [bar] [1]", ["other"]),
    ("[标签 [cite:other]]([cite:fake])(推荐)", "标签 [1] (推荐)", ["other"]),
    ("[[cite:other]]([cite:fake]): 推荐", "[1] : 推荐", ["other"]),
    ("[!]([cite:other])[ref]", "![1] [ref]", ["other"]),
    ("[!]([cite:other])[cite:datastruct]", "![1] [2]", ["other", "datastruct"]),
]


def render_wrapped_chunks(chunks: list[str], *, interrupted: bool = False) -> tuple[str, list[str]]:
    citations = StreamingCitations(WRAPPED_SLUGS)
    body = "".join(citations.feed(chunk) for chunk in chunks) + citations.flush(interrupted=interrupted)
    return body, citations.sources


def wrapped_chunkings(raw: str) -> list[list[str]]:
    chunkings = [[raw[:index], raw[index:]] for index in range(len(raw) + 1)]
    chunkings.extend([raw[index:index + step] for index in range(0, len(raw), step)] for step in (1, 2, 3, 5, 13))
    return chunkings


@pytest.mark.parametrize(("raw", "expected", "sources"), [*WRAPPED_CASES, *REVIEW_CASES])
def test_markdown_wrapped_citation(raw: str, expected: str, sources: list[str]) -> None:
    for chunks in wrapped_chunkings(raw):
        result = render_wrapped_chunks(chunks)
        assert result == (expected, sources), chunks
        aligned = align_citations(*result)
        assert aligned == result, chunks
        assert align_citations(*aligned) == aligned, chunks


@pytest.mark.parametrize("raw", [case[0] for case in REVIEW_CASES])
def test_review_cases_do_not_leak_protocol_when_interrupted(raw: str) -> None:
    partial_marker_end = raw.index("[cite:") + len("[cite:")
    for prefix in (raw[:partial_marker_end], raw[:partial_marker_end + 1], raw):
        expected = render_wrapped_chunks([prefix], interrupted=True)
        assert "[cite:" not in expected[0]
        assert align_citations(*expected) == expected
        for chunks in wrapped_chunkings(prefix):
            assert render_wrapped_chunks(chunks, interrupted=True) == expected, chunks


def test_random_wrapped_citation_chunks() -> None:
    rng = random.Random(152)
    for _ in range(300):
        raw = "\n".join(rng.choice([*WRAPPED_CASES, *REVIEW_CASES])[0] for _ in range(rng.randint(1, 8)))
        expected = render_wrapped_chunks([raw])
        boundaries = sorted(rng.sample(range(1, len(raw)), rng.randrange(len(raw))))
        chunks = [raw[left:right] for left, right in zip([0, *boundaries], [*boundaries, len(raw)])]
        assert render_wrapped_chunks(chunks) == expected, chunks
        assert align_citations(*expected) == expected, chunks


@pytest.mark.parametrize("target", ["(", "([ci", "([cite:", "( <[cite:long", "([cite:long-slug]", "( <[cite:other]>  "])
def test_interrupted_markdown_wrapped_citation_keeps_only_emitted_body(target: str) -> None:
    raw = "正文[cite:datastruct]。推荐[标题]" + target
    for chunks in ([raw], list(raw), *([raw[:index], raw[index:]] for index in range(len(raw)))):
        assert render_wrapped_chunks(chunks, interrupted=True) == ("正文[1]。推荐", ["datastruct"]), chunks


def test_oversized_wrapped_destination_is_discarded_without_buffering_its_tail() -> None:
    citations = StreamingCitations(WRAPPED_SLUGS)
    assert citations.feed("[标题]([cite:" + "长" * MAX_LABEL_LOOKAHEAD) == "标题"
    assert citations.feed("长" * MAX_LABEL_LOOKAHEAD) == ""
    assert citations.feed("])后文[cite:other]。") == "后文[1]。"
    assert citations.flush() == ""
    assert citations.sources == ["other"]


@pytest.mark.parametrize(("prefix", "expected", "sources"), [
    ("", " [1]", ["other"]),
    ("!", "([cite:other])", []),
])
def test_wrapped_destination_with_already_emitted_long_label(
    prefix: str, expected: str, sources: list[str],
) -> None:
    label = prefix + "[" + "长" * (MAX_LABEL_LOOKAHEAD + 1) + "]"
    raw = label + "([cite:other])"
    chunkings = [[raw[:index], raw[index:]] for index in range(len(raw) + 1)]
    chunkings.extend([raw[index:index + step] for index in range(0, len(raw), step)] for step in (1, 2, 5, 13))
    for chunks in chunkings:
        result = render_wrapped_chunks(chunks)
        assert result == (label + expected, sources)
        assert align_citations(*result) == result

    if not prefix:
        assert render_wrapped_chunks([label, "([cite:ot"], interrupted=True) == (label, [])


@pytest.mark.parametrize(("parts", "output"), [
    (("正文", "[标题]", "。"), ("正文", "", "[标题]。")),
    (("正文", "[未闭合", "\n后文"), ("正文", "", "[未闭合\n后文")),
    (("正文", "[标题]( <[ci", "blem>"), ("正文", "", "[标题]( <[ciblem>")),
    (("正文", "[标题](https", "://example.com)"), ("正文", "[标题](https", "://example.com)")),
    (("正文", "[Redis]([cite:other])", "。"), ("正文", "", "Redis [1]。")),
    (("正文", "[标题]([cite:bad\n", "下一行"), ("正文", "", "标题\n下一行")),
    (("正文", "[标题](\n", "\n后文"), ("正文", "[标题](\n", "\n后文")),
])
def test_wrapped_citation_lookahead_releases_text_as_soon_as_determined(
    parts: tuple[str, ...], output: tuple[str, ...],
) -> None:
    citations = StreamingCitations(WRAPPED_SLUGS)
    assert tuple(citations.feed(part) for part in parts) == output
    assert citations.flush() == ""


def test_footnotes_are_emitted_in_order_without_waiting_for_eof() -> None:
    citations = StreamingCitations(["first-post", "second-post"])
    assert citations.feed("普通 [推") == "普通 "
    assert citations.feed("荐]。") == "[推荐]。"
    for char in "[cite:second-post]":
        assert citations.feed(char) == ""
        assert citations.sources == []
    assert citations.feed("，") == "[1]，"
    assert citations.sources == ["second-post"]
    assert citations.feed("[first-post]") == ""
    assert citations.feed("！[cite:second-post][cite:first-post]。") == "[2]！[1][2]。"
    assert citations.sources == ["second-post", "first-post"]
    assert citations.feed("[cite:fake] [1] [2][20] [01] [0]。") == "   [01] [0]。"
    assert citations.feed("最后 [second-post]") == "最后 "
    assert citations.flush() == "[1]"
    assert align_citations("首[1][2]。末[1]", citations.sources) == ("首[1][2]。末[1]", citations.sources)


def test_numeric_slug_requires_explicit_protocol() -> None:
    citations = StreamingCitations(["123", "second-post"])
    assert citations.feed("旧脚注[123]，Redis[cite:second-post]、另一篇[cite:123]。") == "旧脚注，Redis [1]、另一篇[2]。"
    assert citations.sources == ["second-post", "123"]


@pytest.mark.parametrize("interrupted", [False, True])
def test_partial_or_oversized_explicit_markers_are_not_released(interrupted: bool) -> None:
    citations = StreamingCitations(["public-blog"])
    assert citations.feed("正文 [cite:" + "x" * 3000) == "正文 "
    assert citations.feed("]保留 [cite:public-blog]。半截[cite:pub") == "保留 [1]。半截"
    assert citations.flush(interrupted=interrupted) == ""
    assert citations.sources == ["public-blog"]


def test_bounded_history_removes_rendered_footnotes_before_char_budget() -> None:
    marked = "参考[1][2]。`a[1]` arr[2] [2]() \\[9] " + "字" * 900
    entries = [HistoryEntry(role="user", text="我说的是 [2]"), HistoryEntry(role="assistant", text=marked)]
    result = bounded_history(entries)
    assert result[0].text == "我说的是 [2]"
    assert result[1].text == ("参考。`a[1]` arr[2] [2]() \\[9] " + "字" * 900)[:900]
    assert entries[1].text == marked
