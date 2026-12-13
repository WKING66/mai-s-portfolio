"""保留 Markdown 的章节路径及适合作为检索证据的完整结构。"""

import re
from collections.abc import Iterator

from markdown_it import MarkdownIt
from markdown_it.rules_block import StateBlock
from markdown_it.token import Token

TARGET = 700
HARD_LIMIT = 1200
OVERLAP = 80
_MATH_OPEN = re.compile(r"^(\$\$|\\\[)")


def _math_block(state: StateBlock, start: int, end: int, silent: bool) -> bool:
    """让块级公式在段落、列表和引用中由 Markdown 解析器识别。"""
    # 仅识别 $$ 或 \[ 开头的非缩进代码块（缩进 >=4 交由 CommonMark 代码块规则处理）。
    first = state.src[state.bMarks[start] + state.tShift[start]:state.eMarks[start]]
    opener = _MATH_OPEN.match(first)
    if opener is None or state.sCount[start] - state.blkIndent >= 4:
        return False
    closing = "$$" if opener[0] == "$$" else r"\]"
    # 向后扫描配对的未转义闭合标记；若中途退出当前块级缩进边界则放弃匹配。
    for line in range(start, end):
        if not state.isEmpty(line) and state.sCount[line] < state.blkIndent:
            break
        value = first[len(opener[0]):] if line == start else state.src[
            state.bMarks[line] + state.tShift[line]:state.eMarks[line]
        ]
        if value.rstrip().endswith(closing) and not value.rstrip().endswith("\\" + closing):
            # silent 模式仅用于探查中断段落，非 silent 时正式压入 math_block token 并推进解析行号。
            if not silent:
                token = state.push("math_block", "math", 0)
                token.map = [start, line + 1]
                token.markup = opener[0]
                token.content = "\n".join(
                    [first[len(opener[0]):], *[
                        state.src[state.bMarks[i] + state.tShift[i]:state.eMarks[i]]
                        for i in range(start + 1, line + 1)
                    ]]
                ).rstrip()[:-len(closing)].strip("\n")
                state.line = line + 1
            return True
    return False


MARKDOWN = MarkdownIt("commonmark").enable("table")
MARKDOWN.block.ruler.before(
    "paragraph", "math_block", _math_block,
    {"alt": ["paragraph", "reference", "blockquote", "list"]},
)


def _wrapped_rows(rows: list[str], first: str, last: str, limit: int) -> Iterator[str]:
    """按行装箱；仅在单行自身超限时切其正文。"""
    if len(first) + len(last) >= limit:
        # 无法重复包装时，仍按原顺序保留包装行和正文。
        rows = [*first.splitlines(), *rows, *last.splitlines()]
        first = last = ""
    room = max(1, limit - len(first) - len(last))
    current = ""
    for row in rows:
        for offset in range(0, max(1, len(row)), room):
            piece = row[offset:offset + room]
            if current and len(current) + len(piece) + 1 > room:
                yield first + current[:-1] + last
                current = ""
            current += piece + "\n"
    if current:
        yield first + current[:-1] + last


def _table_cells(row: str) -> list[str]:
    return re.split(r"(?<!\\)\|", row.strip().removeprefix("|").removesuffix("|"))


def _table_rows(rows: list[str], limit: int) -> Iterator[str]:
    for row in rows:
        if len(row) <= limit:
            yield row
            continue
        cells = [cell.strip() for cell in _table_cells(row)]
        width = max(1, (limit - 2 - 3 * len(cells)) // len(cells))
        for offset in range(0, max(1, max(map(len, cells))), width):
            yield "| " + " | ".join(cell[offset:offset + width] for cell in cells) + " |"


def _fenced_blocks(content: str, marker: str, info: str, limit: int) -> Iterator[str]:
    rows = content.removesuffix("\n").split("\n")
    if 2 * len(marker) + len(info) + 2 >= limit:
        # 短围栏须避开正文里的同类标记，包括超长行被切开后的片段。
        for char in ("~", "`"):
            if char == "`" and "`" in info:
                continue
            longest = max((len(match[0]) for match in re.finditer(re.escape(char) + "+", content)), default=0)
            marker_size = max(3, longest + 1)
            candidate_info = " " + info if info.startswith(char) else info
            if 2 * marker_size + len(candidate_info) + 2 < limit:
                marker, info = char * marker_size, candidate_info
                break
        else:
            # 两种围栏都装不下时，用缩进代码保留正文字符。
            for row in rows:
                for offset in range(0, max(1, len(row)), limit - 4):
                    yield "    " + row[offset:offset + limit - 4]
            return
    yield from _wrapped_rows(rows, f"{marker}{info}\n", f"\n{marker}", limit)


def _table_blocks(rows: list[str], limit: int) -> Iterator[str]:
    table = "\n".join(rows)
    if len(table) <= limit:
        yield table
        return

    delimiter_cells = [cell.strip() for cell in _table_cells(rows[1])]
    # 列分隔符本身也占预算。极宽表格分列，给每组的表头和正文都留出空间。
    column_limit = max(1, (limit // 2 - 8) // 16)
    if len(delimiter_cells) > column_limit:
        cells = [_table_cells(row) for row in rows]
        for start in range(0, len(delimiter_cells), column_limit):
            yield from _table_blocks([
                "|" + "|".join(row[start:start + column_limit]) + "|" for row in cells
            ], limit)
        return

    head = "\n".join(rows[:2]).strip() + "\n"
    if len(head) + 5 * len(delimiter_cells) + 4 >= limit:
        delimiter = "|" + "|".join(
            f"{':' if cell.startswith(':') else ''}---{':' if cell.endswith(':') else ''}"
            for cell in delimiter_cells
        ) + "|"
        header_fragments = list(_table_rows(rows[:1], limit // 2 - len(delimiter) - 1))
        for heading in header_fragments:
            yield f"{heading}\n{delimiter}"
        head = f"{header_fragments[0]}\n{delimiter}\n"
    yield from _wrapped_rows(list(_table_rows(rows[2:], limit - len(head) - 1)), head, "", limit)


def _blocks(markdown: str, title: str) -> Iterator[tuple[str, bool, str]]:
    """按解析器的行范围恢复 Markdown，标题只取文档顶层。"""
    lines = markdown.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    tokens = MARKDOWN.parse(markdown)
    headings: dict[str, str] = {"h1": title} if title else {}
    prefix = f"# {title[:200]}\n\n" if title else ""
    cursor = 0
    for index, token in enumerate(tokens):
        if token.map is None or token.map[0] < cursor:
            continue
        start, end = token.map
        cursor = end
        if token.type == "heading_open" and token.level == 0:
            headings = {level: value for level, value in headings.items() if level < token.tag}
            headings[token.tag] = " ".join(tokens[index + 1].content.split())
            prefix = " > ".join(f"{'#' * int(level[1])} {value[:100]}" for level, value in headings.items())
            prefix += "\n\n"
            continue

        rows = lines[start:end]
        raw = "\n".join(rows).strip("\n")
        limit = HARD_LIMIT - len(prefix)
        if token.type in {"bullet_list_open", "ordered_list_open", "list_item_open", "blockquote_open"} and len(raw) > limit:
            # 让内部语法节点各自处理长块，避免在任意字符处拆断内嵌原子块。
            cursor = start
            continue
        yield from _token_blocks(token, rows, raw, prefix, limit)


def _token_blocks(
    token: Token, rows: list[str], raw: str, prefix: str, limit: int,
) -> Iterator[tuple[str, bool, str]]:
    if token.type in {"fence", "code_block"}:
        marker = token.markup or "```"
        # 保留语法标识及围栏，超长代码按行组成可单独解析的续块。
        info = token.info.rstrip()[:200]
        yield from ((prefix, False, value) for value in _fenced_blocks(token.content, marker, info, limit))
    elif token.type == "math_block" and (len(raw) > limit or token.level > 0):
        closing = "$$" if token.markup == "$$" else r"\]"
        yield from ((prefix, False, value) for value in _wrapped_rows(
            token.content.split("\n"), token.markup + "\n", "\n" + closing, limit,
        ))
    elif token.type == "table_open" and (len(raw) > limit or token.level > 0):
        rows = [re.sub(r"^\s*(?:>\s*)+", "", line).lstrip() for line in rows]
        yield from ((prefix, False, value) for value in _table_blocks(rows, limit))
    elif token.type == "paragraph_open":
        yield from _paragraph_blocks(raw, prefix)
    elif len(raw) > limit:
        yield from ((prefix, False, value) for value in _wrapped_rows(raw.split("\n"), "", "", limit))
    elif raw:
        yield prefix, False, raw


def _paragraph_blocks(raw: str, prefix: str) -> Iterator[tuple[str, bool, str]]:
    width = max(160, TARGET - len(prefix) - OVERLAP - 2)
    for offset in range(0, len(raw), width):
        piece = raw[offset:offset + width].strip()
        if piece:
            yield prefix, True, piece


def markdown_chunks(markdown: str, title: str = "") -> Iterator[str]:
    """按章节打包，超长原子块保留可独立解析的围栏或表头。"""
    prefix = ""
    pending: list[str] = []
    overlap = ""
    for current_prefix, prose, value in _blocks(markdown, title):
        # 章节路径变化时强制结算当前切块并清空重叠，避免跨章节混拼上下文。
        if pending and current_prefix != prefix:
            yield prefix + "\n\n".join(pending)
            pending.clear()
            overlap = ""
        prefix = current_prefix
        size = len(prefix) + sum(len(text) + 2 for text in pending)
        # 追加当前块会超出目标字数时先结算；仅散文段落在空间允许时携带尾部重叠衔接语义。
        if pending and size + len(value) > TARGET:
            yield prefix + "\n\n".join(pending)
            pending.clear()
            if prose and overlap and len(prefix) + len(overlap) + len(value) + 2 <= TARGET:
                pending.append(overlap)
        pending.append(value)
        overlap = value[-OVERLAP:] if prose else ""
    if pending:
        yield prefix + "\n\n".join(pending)
