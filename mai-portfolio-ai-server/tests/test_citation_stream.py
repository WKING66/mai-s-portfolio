from itertools import pairwise
from random import Random

import pytest

from app.workflow.chat_graph import HistoryEntry, align_citations, bounded_history
from app.workflow.citation_protocol import CitationProtocol
from app.workflow.citation_stream import StreamingCitations

HEADER = "\uE000v2\uE000"
REF1 = "\uE000r1\uE000"
REF2 = "\uE000r2\uE000"


def test_three_recommendations_are_chunk_independent_and_literals_are_reversible() -> None:
    literal = (
        "arr[1] [2] {{ref:1}} {{name}} [cite:alpha] [alpha] \uE000 \uE000r1\uE000\n"
        "![图](https://example.com/a[1]) 和 `HashMap {{cite:alpha}}`\n"
        "  ````py\n```\n{{cite:beta}}\n    ````\n"
        "  ````` \t\r\n"
        "   ~~~\n{{cite:alpha}}\n~~~不关闭\n{{cite:beta}}\n  ~~~~\n"
        "`` 等长前保留 ` {{cite:alpha}}\n依旧保留 {{cite:beta}}``\n"
    )
    raw = literal + "第一条。{{cite:alpha}}\n第二条。{{cite:beta}}\n第三条。{{cite:alpha}}"
    expected = (
        HEADER + literal.replace("\uE000", "\uE000\uE000")
        + f"第一条。{REF1}\n第二条。{REF2}\n第三条。{REF1}"
    )
    rng = Random(7)
    edges = list(range(1, len(raw)))
    chunkings = [[0, point, len(raw)] for point in edges]
    chunkings += [list(range(0, len(raw), step)) + [len(raw)] for step in (1, 2, 3, 5, 13)]
    chunkings += [[0, *sorted(rng.sample(edges, k)), len(raw)] for k in range(2, 35)]
    for points in chunkings:
        stream = StreamingCitations(["alpha", "beta"])
        actual = "".join(stream.feed(raw[a:b]) for a, b in pairwise(points)) + stream.flush()
        assert actual == expected, points
        assert stream.sources == ["alpha", "beta"]
        assert align_citations(actual, stream.sources) == (expected, ["alpha", "beta"])
    assert CitationProtocol.strip_for_history(expected) == literal + "第一条。\n第二条。\n第三条。"


@pytest.mark.parametrize("prefix", [r"\`", "`\\`", r"\\`代码`"])
def test_escaped_backtick_opens_no_code_and_code_backslash_does_not_block_closing(prefix: str) -> None:
    raw = prefix + "{{cite:alpha}}"
    chunkings = [list(raw), *([raw[:point], raw[point:]] for point in range(len(raw) + 1))]
    for chunks in chunkings:
        stream = StreamingCitations(["alpha"])
        assert "".join(stream.feed(chunk) for chunk in chunks) + stream.flush() == HEADER + prefix + REF1
        assert stream.sources == ["alpha"]


def test_plain_markdown_and_completed_markers_are_emitted_immediately() -> None:
    stream = StreamingCitations(["alpha", "123"])
    assert stream.feed("[前缀 [1] [123] arr[1] https://example.com/a") == HEADER + (
        "[前缀 [1] [123] arr[1] https://example.com/a"
    )
    assert stream.feed(" ![图](url) `HashMap` {{ci") == " ![图](url) `HashMap` "
    assert stream.feed("te:alpha}") == ""
    assert stream.sources == []
    assert stream.feed("}") == REF1
    assert stream.feed("[标题]({{cite:123}}) [见 {{cite:alpha}}](url)") == f"[标题]({REF2}) [见 {REF1}](url)"
    assert stream.feed("{{cite:fake}}[01][0]") == "[01][0]"
    assert stream.sources == ["alpha", "123"]
    assert stream.flush() == ""


@pytest.mark.parametrize(("raw", "expected"), [
    ("{{cite:alpha}后续。{{cite:alpha}}", f"后续。{REF1}"),
    ("{{cite:alpha\n下一句{{cite:alpha}}", f"\n下一句{REF1}"),
    ("{{cite:bad!正常文案{{cite:alpha}}", f"!正常文案{REF1}"),
    ("{{cite:bad-}后续。{{cite:alpha}}", f"}}后续。{REF1}"),
    ("{{cite:" + "x" * 160 + "后续。{{cite:alpha}}", f"后续。{REF1}"),
    ("{{cite:" + "x" * 161 + "后续。{{cite:alpha}}", f"x后续。{REF1}"),
    ("{{name}} {{{cite:alpha}} {{cite:broken{{cite:alpha}}", f"{{{{name}}}} {{{REF1} {REF1}"),
])
def test_rejected_marker_reprocesses_the_first_ordinary_character(raw: str, expected: str) -> None:
    for chunks in ([raw], list(raw)):
        stream = StreamingCitations(["alpha"])
        assert "".join(stream.feed(chunk) for chunk in chunks) + stream.flush() == HEADER + expected
        assert stream.sources == ["alpha"]


@pytest.mark.parametrize(("tail", "completed"), [
    ("{", "{"), ("{{ci", "{{ci"), ("{{na", ""), ("{{cite:alpha", ""), ("{{cite:alpha}", ""),
])
@pytest.mark.parametrize("interrupted", [False, True])
def test_eof_flush_decides_only_the_pending_suffix(tail: str, completed: str, interrupted: bool) -> None:
    stream = StreamingCitations(["alpha"])
    expected_prefix = "正文{{na" if tail == "{{na" else "正文"
    assert stream.feed("正文" + tail) == HEADER + expected_prefix
    assert stream.flush(interrupted=interrupted) == ("" if interrupted else completed)
    assert stream.sources == []


def test_allow_replaces_current_grant_but_keeps_already_issued_numbers() -> None:
    maximum = "a" * 160
    stream = StreamingCitations(["alpha", "not-retained"])
    assert stream.feed("首{{cite:alpha}}") == HEADER + f"首{REF1}"
    stream.allow(["beta", maximum])
    assert stream.feed(f"次{{{{cite:alpha}}}}{{{{cite:not-retained}}}}{{{{cite:beta}}}}{{{{cite:{maximum}}}}}") == (
        f"次{REF2}\uE000r3\uE000"
    )
    stream.allow(["alpha"])
    assert stream.feed("末{{cite:alpha}}") == f"末{REF1}"
    assert stream.sources == ["alpha", "beta", maximum]


def test_zero_references_still_emit_a_header_but_empty_answers_do_not() -> None:
    stream = StreamingCitations()
    assert stream.feed("") == ""
    assert stream.feed("{{cite:unknown}}") == ""
    assert stream.flush() == ""
    assert stream.feed("普通 [1]") == HEADER + "普通 [1]"
    assert stream.feed("续") == "续"
    assert stream.sources == []
    stream = StreamingCitations()
    assert stream.feed("{") == ""
    assert stream.flush() == HEADER + "{"


def test_align_v2_compacts_persisted_reference_numbers_without_reauthorizing() -> None:
    literal = "[1] arr[1] {{ref:1}} \uE000\uE000r2\uE000\uE000"
    raw = HEADER + literal + REF2 + "\uE000r99\uE000\uE000r01\uE000" + REF1 + REF2
    expected = HEADER + literal + REF1 + REF2 + REF1
    once = align_citations(raw, ["first", "second", "unused"])
    assert once == (expected, ["second", "first"])
    assert align_citations(*once) == once
    assert align_citations(HEADER + REF2, ["first"]) == ("", [])
    assert align_citations(HEADER + "[1]" + REF1, []) == (HEADER + "[1]", [])


@pytest.mark.parametrize(("marked", "expected"), [
    ("参考[1][2]。 `a[1]` arr[2] [2]() \\[9] ", "参考。 `a[1]` arr[2] [2]() \\[9] "),
    (HEADER + f"参考{REF1}{REF2}。 [1] arr[2] \uE000\uE000 ", "参考。 [1] arr[2] \uE000 "),
])
def test_bounded_history_cleans_only_assistant_text_before_char_budget(marked: str, expected: str) -> None:
    original = marked + "字" * 900
    entries = [HistoryEntry(role="user", text=marked), HistoryEntry(role="assistant", text=original)]
    result = bounded_history(entries)
    assert result[0].text == marked
    assert result[1].text == (expected + "字" * 900)[:900]
    assert entries[1].text == original


def test_history_with_a_truncated_wire_marker_drops_the_partial_payload() -> None:
    assert CitationProtocol.strip_for_history(HEADER + "普通 [1] \uE000r1") == "普通 [1] "


def test_mermaid_fenced_blocks_stream_verbatim_and_citations_outside_still_issue() -> None:
    mermaid_backtick = (
        "```mermaid\n"
        "flowchart TD\n"
        "  A[访客提问] --> B{是否命中缓存}\n"
        "  B -->|是| C[\"直接返回 {{cite:alpha}}\"]\n"
        "  B -->|否| D[检索原文]\n"
        "```\n"
    )
    mermaid_tilde = (
        "~~~mermaid\n"
        "sequenceDiagram\n"
        "  User->>API: 发起请求\n"
        "  API-->>User: 返回图表 [1] {{cite:beta}}\n"
        "~~~\n"
    )
    raw = f"先看总流程：\n{mermaid_backtick}细节说明。{{{{cite:alpha}}}}\n{mermaid_tilde}补充阅读。{{{{cite:beta}}}}"
    expected = (
        HEADER
        + f"先看总流程：\n{mermaid_backtick}细节说明。{REF1}\n{mermaid_tilde}补充阅读。{REF2}"
    )
    for chunk_size in (1, 3, 7, 19, len(raw)):
        stream = StreamingCitations(["alpha", "beta"])
        chunks = [raw[index:index + chunk_size] for index in range(0, len(raw), chunk_size)]
        actual = "".join(stream.feed(chunk) for chunk in chunks) + stream.flush()
        assert actual == expected
        assert stream.sources == ["alpha", "beta"]
        assert align_citations(actual, stream.sources) == (expected, ["alpha", "beta"])
