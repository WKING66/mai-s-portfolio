import pytest

from app.workflow.chat_graph import HistoryEntry, align_citations, bounded_history
from app.workflow.citation_stream import StreamingCitations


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


def test_footnotes_are_emitted_in_order_without_waiting_for_eof() -> None:
    citations = StreamingCitations(["first-post", "second-post"])
    assert citations.feed("普通 [推") == "普通 [推"
    assert citations.feed("荐]。") == "荐]。"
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
