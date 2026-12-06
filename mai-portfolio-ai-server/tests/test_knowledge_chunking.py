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
