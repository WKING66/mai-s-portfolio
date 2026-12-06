import json
import statistics
from itertools import pairwise
from pathlib import Path

import pytest

from app.knowledge.chunking import HARD_LIMIT, MARKDOWN, markdown_chunks

ROOT = Path(__file__).resolve().parents[2]
MATH_CASES = json.loads((ROOT / "resources/contracts/markdown-math.json").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", MATH_CASES, ids=lambda case: case["id"])
def test_math_contract_source_survives_chunking(case: dict) -> None:
    source = case["source"]
    if case["id"] in {"fenced-code", "mermaid"}:
        # 公式标记在源代码中必须保持文字，不能打开公式块。
        assert [token.type for token in MARKDOWN.parse(source)] == ["fence"]
    chunks = list(markdown_chunks("# 数学\n\n" + source))
    body = "\n\n".join(chunk.removeprefix("# 数学\n\n") for chunk in chunks)
    expected = source.split("\n\n[m]:")[0] if case["id"] in {"reference-in-math", "shared-reference"} else source
    assert expected in body
    if case["id"] in {"dollar-block-image", "brackets-image", "quoted-formula",
                      "list-block", "list-block-empty-line", "definition-inside-block"}:
        assert sum(token.type == "math_block" for token in MARKDOWN.parse(body)) == 1


def test_markdown_reading_sample_remains_structured() -> None:
    fixture = (ROOT / "mai-portfolio-frontend/tests/fixtures/markdownReading.ts").read_text(encoding="utf-8")
    source = json.loads(fixture.split(" = ", 1)[1])
    chunks = list(markdown_chunks(source))
    assert all(chunk.startswith("# 让内容成为界面的主角") and len(chunk) <= HARD_LIMIT for chunk in chunks)
    assert any("> ##### 五级标题 · Note > ###### 六级标题 · Caption" in chunk for chunk in chunks)
    assert any("| --- | --- | --- |" in chunk and "| 代码 |" in chunk for chunk in chunks)
    fences = [token for chunk in chunks for token in MARKDOWN.parse(chunk) if token.type == "fence"]
    assert [token.info.split()[0] if token.info else "" for token in fences] == [
        "java", "python", "typescript", "javascript", "json", "sql", "bash", "", "unknown-language"
    ]


def test_heading_stack_isolates_nested_syntax_and_caps_prose_with_overlap() -> None:
    prose = "".join(f"段落文字编号{i:03}。" for i in range(200))
    source = "# H1\n\n## H2\n\n> # 引用\n\n```py\n# 注释\n```\n\n" + prose + "\n\n## Sibling\n\n后文"
    chunks = list(markdown_chunks(source))
    assert chunks[-1].splitlines()[0] == "# H1 > ## Sibling"
    assert all(chunk.startswith("# H1 > ## H2\n\n") for chunk in chunks[:-1])
    bodies = [chunk.split("\n\n", 1)[1] for chunk in chunks]
    assert any("# 注释" in body and "```py" in body for body in bodies)
    assert any("> # 引用" in body for body in bodies)
    assert any(left[-80:] == right[:80] for left, right in pairwise(bodies))
    assert 400 <= statistics.median(map(len, chunks)) <= 700


def test_oversized_table_code_and_math_each_keep_syntax() -> None:
    header = "| 名称 | 值 |\n|---|---|"
    rows = [f"| row-{i:02} | {'表' * 105} |" for i in range(25)]
    code = [f"# code-{i:02} " + "x" * 100 for i in range(25)]
    math = [r"\text{" + "y" * 105 + "}" for _ in range(25)]
    source = ("# H1\n\n" + header + "\n" + "\n".join(rows)
              + "\n\n```python\n" + "\n".join(code) + "\n```\n\n$$\n" + "\n".join(math) + "\n$$")
    chunks = list(markdown_chunks(source))
    assert all(0 < len(chunk) <= HARD_LIMIT for chunk in chunks)
    table_chunks = [chunk for chunk in chunks if header in chunk]
    assert len(table_chunks) > 1
    assert [line for chunk in table_chunks for line in chunk.splitlines() if line.startswith("| row-")] == rows
    code_chunks = [token for chunk in chunks for token in MARKDOWN.parse(chunk) if token.type == "fence"]
    assert len(code_chunks) > 1 and all(token.info == "python" for token in code_chunks)
    assert [line for token in code_chunks for line in token.content.splitlines()] == code
    math_chunks = [token for chunk in chunks for token in MARKDOWN.parse(chunk) if token.type == "math_block"]
    assert len(math_chunks) > 1
    assert [line for token in math_chunks for line in token.content.splitlines()] == math


def test_single_oversized_table_header_or_row_keeps_a_valid_table() -> None:
    long_header = "标题" * 690
    long_cell = "数据" * 850
    source = f"# 表格\n\n| {long_header} | 短列 |\n|---|---|\n| {long_cell} | 单元 |\n\n## 后续\n\n正文"
    *chunks, following = markdown_chunks(source)
    assert following == "# 表格 > ## 后续\n\n正文"
    assert len(chunks) >= 3
    assert all(len(chunk) <= HARD_LIMIT for chunk in chunks)
    tokens = [MARKDOWN.parse(chunk.split("\n\n", 1)[1]) for chunk in chunks]
    assert all(any(token.type == "table_open" for token in block) for block in tokens)
    assert sum(chunk.count("数据") for chunk in chunks) >= 840
    assert any("单元" in chunk for chunk in chunks)


def test_oversized_list_item_keeps_nested_code_table_and_formula() -> None:
    code = [f"# line {i} " + "x" * 75 for i in range(20)]
    rows = [f"| row-{i} | {'表' * 75} |" for i in range(20)]
    indent = "\n  "
    source = (
        "# 列表\n\n- " + "列表说明。" * 320
        + "\n\n  ```py" + indent + indent.join(code) + indent + "```"
        + "\n\n  | Name | Value |\n  |---|---|" + indent + indent.join(rows)
        + "\n\n  $$\n  a + b\n  $$"
    )
    chunks = list(markdown_chunks(source))
    assert all(0 < len(chunk) <= HARD_LIMIT for chunk in chunks)
    tokens = [token for chunk in chunks for token in MARKDOWN.parse(chunk)]
    fences = [token for token in tokens if token.type == "fence"]
    assert len(fences) > 1 and all(token.info == "py" for token in fences)
    assert [line for token in fences for line in token.content.splitlines()] == code
    assert [line.lstrip() for chunk in chunks for line in chunk.splitlines() if "| row-" in line] == rows
    assert sum(token.type == "table_open" for token in tokens) > 1
    assert [token.content for token in tokens if token.type == "math_block"] == ["a + b"]


def test_oversized_html_block_preserves_all_payload() -> None:
    source = "<div>\n" + "x" * 2750 + "\n</div>"
    assert MARKDOWN.parse(source)[0].type == "html_block"
    chunks = list(markdown_chunks(source))
    assert all(0 < len(chunk) <= HARD_LIMIT for chunk in chunks)
    assert "".join(chunks).replace("\n", "") == source.replace("\n", "")


def test_deep_heading_and_oversized_fence_keep_all_code() -> None:
    headings = "\n\n".join("#" * level + " " + "段" * 100 for level in range(1, 7))
    fence = chr(96) * 900
    code = [chr(96) * 3, *(f"line-{i} " + "x" * 78 for i in range(20))]
    source = headings + f"\n\n{fence}python\n" + "\n".join(code) + f"\n{fence}"
    chunks = list(markdown_chunks(source))
    assert all(0 < len(chunk) <= HARD_LIMIT for chunk in chunks)
    fences = [token for chunk in chunks for token in MARKDOWN.parse(chunk) if token.type == "fence"]
    assert len(fences) > 1 and all(token.info == "python" for token in fences)
    assert [line for token in fences for line in token.content.splitlines()] == code


@pytest.mark.parametrize("with_values", [True, False], ids=["with-rows", "header-only"])
def test_deep_heading_and_very_wide_table_keep_all_columns(with_values: bool) -> None:
    headings = "\n\n".join("#" * level + " " + "段" * 100 for level in range(1, 7))
    headers = [f"heading-{i:03}" for i in range(200)]
    values = [f"value-{i:03}" for i in range(200)]
    rows = [headers, ["---"] * len(headers)]
    if with_values:
        rows.append(values)
    table = "\n".join("| " + " | ".join(cells) + " |" for cells in rows)
    chunks = list(markdown_chunks(headings + "\n\n" + table))
    assert all(0 < len(chunk) <= HARD_LIMIT for chunk in chunks)
    cells = [
        token.content
        for chunk in chunks
        for token in MARKDOWN.parse(chunk.split("\n\n", 1)[1])
        if token.type == "inline"
    ]
    assert {cell for cell in cells if cell.startswith("heading-")} == set(headers)
    assert [cell for cell in cells if cell.startswith("value-")] == (values if with_values else [])
