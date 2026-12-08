"""将模型引用标记转成正文脚注，并在输出脚注前登记公开来源。"""

import re
import string
from collections.abc import Iterable

CITE_PREFIX = "[cite:"
# 公开博客 slug 最长 120 字符。额外空间覆盖协议前后缀和短后瞻。
MAX_MARKER = 160
# 外层链接标签可能在引用之后才闭合。只后瞻同一行的有限字符。
MAX_LABEL_LOOKAHEAD = 512
ASCII_WORD = frozenset(string.ascii_letters + string.digits + "_")
URL_END = frozenset("<>'\"") | frozenset(chr(i) for i in range(0x3000, 0x3040))
DESTINATION_DELIMITER = re.compile(r"\\[^\r\n]|\r\n?|[\n()\]]")
DESTINATION_DISCARD_END = re.compile(r"[)\r\n]")
LABEL_BLOCK_MARKER = re.compile(r"[ \t]{0,3}(?P<marker>`{3,}[^`]*$|~{3,}|\[[^\]\r\n]+\]:)")
MARKDOWN_LINK_LABEL = r"(?:\\.|[^\\\[\]\r\n]|\[[^\[\]\r\n]*\])*"
MARKDOWN_INLINE_LITERAL = rf"""
      (?<!`) (?P<ticks>`+) (?!`) (?s:.*?) (?<!`) (?P=ticks) (?!`)
    | \\ [\s\S]
    | !? \[ {MARKDOWN_LINK_LABEL} \] \( [^)\s]* (?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))? \)
"""
MARKDOWN_URL = r"""
      <(?i:https?)://[^>]+>
    | (?<![A-Za-z0-9_]) (?i:https?)://[^\s<>'"\u3000-\u303f\uff00-\uffef]+
"""
LABEL_LITERALS = re.compile(rf"{MARKDOWN_INLINE_LITERAL} | (?P<url>{MARKDOWN_URL}) | (?P<orphan>`+)", re.VERBOSE)


def _ends_url(char: str) -> bool:
    return char.isspace() or char in URL_END or "\uff00" <= char <= "\uffef"


def _positive_number(value: str) -> bool:
    return bool(value) and value[0] in "123456789" and value.isascii() and value.isdecimal()


def _adjacent_citation(tail: str, *, eof: bool) -> bool | None:
    """区分相邻的模型引用标记与普通 Markdown 引用标签。"""
    if tail.startswith(CITE_PREFIX):
        return True
    end = tail.find("]")
    if end != -1:
        return _positive_number(tail[1:end])
    if not eof and len(tail) <= MAX_MARKER and (CITE_PREFIX.startswith(tail) or _positive_number(tail[1:])):
        return None
    return False


class StreamingCitations:
    """仅暂存可能改写的标记，保护 Markdown 字面内容并按首次引用顺序编号。"""

    def __init__(self, allowed_slugs: Iterable[str] = ()) -> None:
        self.allow(allowed_slugs)
        self.sources: list[str] = []
        self._numbers: dict[str, int] = {}
        self._pending = ""
        self._previous = ""
        self._line_indent = 0
        self._run_marker = ""
        self._run_length = 0
        self._run_at_line_start = False
        self._inline_ticks = 0
        self._fence_marker = ""
        self._fence_length = 0
        self._fence_open_line = False
        self._fence_tail = False
        self._squares = 0
        self._label_at_line_start = False
        self._label_is_image = False
        self._after_label = False
        self._destination = 0
        self._destination_quote = ""
        self._definition = False
        self._escaped = False
        self._url = False
        self._url_prefix = ""
        self._discard_marker = False
        # 超长目标流式丢弃期间，只保留标签末尾是否为裸 URL。
        self._discard_destination_ends_url: bool | None = None

    def allow(self, slugs: Iterable[str]) -> None:
        """替换为当前模型请求实际看到的目录和证据，保留已发出的脚注编号。"""
        self._allowed = frozenset(slugs)
        self._prefixes = {slug[:length] for slug in self._allowed for length in range(len(slug) + 1)}

    def feed(self, chunk: str) -> str:
        return self._consume(self._pending + chunk, eof=False)

    def flush(self, *, interrupted: bool = False) -> str:
        """正常 EOF 结算完整脚注。中断时仅保留已经发出的正文与来源。"""
        pending, self._pending = self._pending, ""
        return "" if interrupted else self._consume(pending, eof=True)

    def _consume(self, text: str, *, eof: bool) -> str:
        output: list[str] = []
        index = 0
        while index < len(text):
            char = text[index]
            if self._discard_destination_ends_url is not None:
                boundary = DESTINATION_DISCARD_END.search(text, index)
                if not boundary:
                    index = len(text)
                    break
                index = boundary.end() if boundary[0] == ")" else boundary.start()
                if index == len(text) and not eof:
                    # 目标已丢弃，只暂存右括号以判断下一片是否需要分隔。
                    index = boundary.start()
                    break
                output.append(self._separate_label(text[index:index + 1], ends_url=self._discard_destination_ends_url))
                self._discard_destination_ends_url = None
                continue
            if self._discard_marker and char not in "]\r\n":
                index += 1
                continue
            if self._discard_marker:
                self._discard_marker = False
                if char == "]":
                    index += 1
                    continue

            # 代码分隔符可以直接发送，跨分块仅累计长度，遇到下一个字符时再确定作用。
            if self._run_length and char != self._run_marker:
                self._finish_code_delimiter()
            if self._run_length:
                self._run_length += 1
                output.append(char)
                index += 1
                continue
            if (char == "`" or (char == "~" and self._line_indent <= 3)) and not (
                self._url or self._escaped or self._definition or self._destination
            ):
                self._run_marker = char
                self._run_length = 1
                self._run_at_line_start = self._line_indent <= 3

            opens_label = char == "[" and not self._protected()
            opens_destination = char == "(" and self._after_label and not self._label_is_image
            if opens_label or opens_destination:
                result = self._wrapped_citation(text, index, eof=eof)
                if opens_label and result is not None and result[0] == index:
                    result = self._marker(text, index, eof=eof)
                if result is None:
                    break
                end, replacement = result
                if end > index:
                    output.append(replacement)
                    index = end
                    continue

            output.append(char)
            self._literal(char)
            index += 1
        self._pending = text[index:]
        return "".join(output)

    def _finish_code_delimiter(self) -> None:
        length, self._run_length = self._run_length, 0
        marker = self._run_marker
        if self._fence_open_line and self._fence_marker == marker == "`":
            # 反引号不能出现在反引号围栏的信息行中，这一行按行内代码分隔符继续处理。
            self._inline_ticks = self._fence_length
            self._fence_length = 0
            self._fence_open_line = False
        if self._fence_length:
            self._fence_tail = self._run_at_line_start and marker == self._fence_marker and length >= self._fence_length
        elif self._run_at_line_start and length >= 3:
            self._fence_marker, self._fence_length = marker, length
            self._fence_open_line = True
            self._inline_ticks = 0
        elif marker == "`":
            if not self._inline_ticks:
                self._inline_ticks = length
            elif self._inline_ticks == length:
                self._inline_ticks = 0

    def _protected(self) -> bool:
        return bool(
            self._fence_length or self._inline_ticks or self._escaped or self._url or self._destination
            or self._definition or self._after_label
        )

    def _literal(self, char: str) -> None:
        after_label, self._after_label = self._after_label, False
        at_line_start = self._line_indent <= 3
        if char == "\n":
            self._squares = self._destination = 0
            self._destination_quote = ""
            if self._fence_tail:
                self._fence_length = 0
            self._fence_tail = self._definition = self._url = self._escaped = False
            self._fence_open_line = False
            self._line_indent = 0
        elif self._line_indent <= 3:
            self._line_indent += 1 if char in " \t" else 4
        if self._fence_tail and char not in " \t\r\n":
            self._fence_tail = False

        if self._escaped:
            self._escaped = False
        elif self._url:
            self._url = not _ends_url(char)
        elif not (self._fence_length or self._inline_ticks or self._definition):
            if char == "\\":
                self._escaped = True
            elif self._destination or (after_label and char == "("):
                if self._destination_quote:
                    if char == self._destination_quote:
                        self._destination_quote = ""
                elif char in "\"'<" and self._previous.isspace():
                    self._destination_quote = ">" if char == "<" else char
                elif char == "<" and self._previous == "(":
                    self._destination_quote = ">"
                else:
                    self._destination += (char == "(") - (char == ")")
            elif after_label and char == ":" and self._label_at_line_start:
                self._definition = True
            elif char == "[":
                if not self._squares:
                    self._label_at_line_start = at_line_start
                    self._label_is_image = self._previous == "!"
                self._squares += 1
            elif char == "]" and self._squares:
                self._squares -= 1
                self._after_label = self._squares == 0

        # URL 前缀随正文发送，识别 scheme 后才关闭对方括号的处理。
        if not self._protected():
            self._url_prefix = (self._url_prefix + char.lower())[-8:]
            self._url = self._url_prefix.endswith(("http://", "https://"))
        else:
            self._url_prefix = ""
        self._previous = char

    @staticmethod
    def _label_end(tail: str, depth: int, *, eof: bool) -> int | None:
        """在单行限制内定位标签右括号。None 等待下一片，-1 表示放弃后瞻。"""
        ticks = 0
        index = 0
        limit = min(len(tail), MAX_LABEL_LOOKAHEAD)
        while index < limit:
            char = tail[index]
            index += 1
            if char in "\r\n":
                return -1
            if char == "`":
                start = index - 1
                while index < limit and tail[index] == "`":
                    index += 1
                run_length = index - start
                if not ticks:
                    ticks = run_length
                elif run_length == ticks:
                    ticks = 0
            elif not ticks:
                if char == "\\" and tail[index:index + 1] not in {"\r", "\n"}:
                    index += 1
                elif char == "[":
                    depth += 1
                elif char == "]":
                    depth -= 1
                    if depth == 0:
                        return index - 1
        return None if not eof and len(tail) <= MAX_LABEL_LOOKAHEAD else -1

    def _within_link_label(self, tail: str, *, eof: bool) -> bool | None:
        """仅当外层方括号闭合并紧跟链接语法时，保留标签里的引用原文。"""
        end = self._label_end(tail, self._squares, eof=eof)
        if end is None:
            return None
        if end < 0:
            return False
        following = tail[end + 1:end + 2]
        if not following and not eof:
            return None
        return following in {"(", "["} or (following == ":" and self._label_at_line_start)

    def _wrapped_citation(self, text: str, index: int, *, eof: bool) -> tuple[int, str] | None:
        """只解包普通链接标签及其显式引用目标，其他链接交回原有解析。"""
        stop = index
        if text[index] == "[":
            if self._previous == "!":
                return index, ""
            label_tail = text[index + 1:index + MAX_LABEL_LOOKAHEAD + 2]
            label_end = self._label_end(label_tail, 1, eof=eof)
            if label_end is None:
                return None
            if label_end < 0:
                return index, ""
            stop = index + 2 + label_end
            if stop == len(text) and not eof:
                return None
            if text[stop:stop + 1] != "(":
                return index, ""

        destination = self._citation_destination(text, stop + 1, eof=eof)
        if destination is None:
            return None
        end, payload = destination
        if end == stop + 1:
            return index, ""
        if self._squares:
            within_link = self._within_link_label(text[end:end + MAX_LABEL_LOOKAHEAD + 1], eof=eof)
            if within_link is None:
                return None
            if within_link:
                return index, ""

        if payload is not None and end == len(text) and not eof:
            # 下一字符可能和标签或脚注重新组成链接、图片或引用定义。
            return None

        # 标签超过后瞻上限时已按字面发送。此时只净化剩余目标并用空格隔开脚注。
        label, ends_url, open_bare_destination = (
            self._render_label(text[index + 1:stop - 1]) if stop > index else ("", False, False)
        )
        self._after_label = False
        if payload is None:
            self._discard_destination_ends_url = ends_url
            return end, label
        following = text[end:end + 1]
        if payload not in self._allowed:
            return end, label + self._separate_label(following, ends_url=ends_url)
        # 脚注需要与裸 URL、未闭合的链接目标和引用式链接标签隔开。
        separates_image = self._previous == "!" and following == "["
        separates_label = self._previous == "]" or ends_url or open_bare_destination
        footnote = self._footnote(payload, space=separates_label and not self._previous.isspace())
        if separates_image or following in {"(", ":"}:
            self._literal(" ")
            footnote += " "
        return end, label + footnote

    def _render_label(self, raw: str) -> tuple[str, bool, bool]:
        """标签独立解析，共用白名单和编号，保护状态在标签边界结束。"""
        inline = StreamingCitations()
        inline._allowed, inline._prefixes = self._allowed, self._prefixes
        inline.sources, inline._numbers = self.sources, self._numbers
        inline._previous = self._previous
        inline._line_indent = 4
        label = inline._consume(raw, eof=True)
        ends_url = False

        def normalize_literal(match: re.Match[str]) -> str:
            nonlocal ends_url
            if match["url"] and match.end() == len(label):
                ends_url = not _ends_url(label[-1])
            return "\\`" * len(match[0]) if match["orphan"] else match[0]

        if "`" in label or "://" in label:
            # 按最终清洗的规则识别标签尾部的裸 URL，不受标签内未闭合目标影响。
            label = LABEL_LITERALS.sub(normalize_literal, label)
        if label and self._line_indent <= 3:
            block_marker = LABEL_BLOCK_MARKER.match(label)
            if block_marker and self._line_indent + block_marker.start("marker") <= 3:
                marker_start = block_marker.start("marker")
                label = label[:marker_start] + "\\" + label[marker_start:]
            self._line_indent = self._line_indent + len(label) if not label.strip(" \t") else 4
        if label:
            self._previous = label[-1]
            self._url_prefix = ""
        return label, ends_url, inline._destination > 0 and not inline._destination_quote

    def _separate_label(self, following: str, *, ends_url: bool) -> str:
        """目标被剥离后保留可见边界，防止标签与后文组成链接语法。"""
        if (
            (self._previous == "]" and following in {"[", "(", ":"})
            or (self._previous == "!" and following == "[")
            or (ends_url and following and not _ends_url(following))
        ):
            self._literal(" ")
            return " "
        return ""

    @staticmethod
    def _citation_destination(text: str, start: int, *, eof: bool) -> tuple[int, str | None] | None:
        """目标前缀不匹配时立即放行，已确认的畸形协议在固定窗口内剥离。"""
        window = text[start:start + MAX_LABEL_LOOKAHEAD]
        oversized = len(window) == MAX_LABEL_LOOKAHEAD
        can_wait = not oversized and not eof
        target = window.lstrip(" \t")
        angle = target.startswith("<")
        if angle:
            target = target[1:].lstrip(" \t")
        if not target.startswith(CITE_PREFIX):
            return None if can_wait and CITE_PREFIX.startswith(target) else (start, "")

        target_start = start + len(window) - len(target)
        depth = 0
        for delimiter in DESTINATION_DELIMITER.finditer(target, len(CITE_PREFIX)):
            stop = target_start + delimiter.end()
            if delimiter[0].startswith(("\r", "\n")):
                # 兼容紧邻下一行的 `])`，其余正文从原换行处恢复。
                closing = target[delimiter.end():].lstrip(" \t")
                if closing.startswith("])"):
                    return start + len(window) - len(closing) + 2, ""
                if can_wait and "])".startswith(closing):
                    return None
                return target_start + delimiter.start(), ""
            if delimiter[0] == "(":
                depth += 1
            elif delimiter[0] == ")":
                if not depth:
                    return stop, ""
                depth -= 1
            elif delimiter[0] == "]" and not depth:
                rest = target[delimiter.end():]
                suffix = rest.lstrip("]").lstrip(" \t")
                closed_angle = suffix.startswith(">")
                if angle and closed_angle:
                    suffix = suffix[1:].lstrip(" \t")
                if suffix.startswith(")"):
                    balanced = angle == closed_angle and not rest.startswith("]")
                    payload = target[len(CITE_PREFIX):delimiter.start()] if balanced else ""
                    return start + len(window) - len(suffix) + 1, payload
                if suffix.startswith(("\r", "\n")):
                    return start + len(window) - len(suffix), ""
                if suffix:
                    return start, ""
                break
        if can_wait:
            return None
        # 超长目标已不是合法 slug，丢弃剩余目标时只扫描分隔符，不再累积缓冲。
        return start + len(window), None if oversized else ""

    def _marker(self, text: str, index: int, *, eof: bool) -> tuple[int, str] | None:
        """返回消费终点和替换文案。终点等于起点表示普通方括号。"""
        window = text[index:index + MAX_MARKER + 1]
        end = window.find("]")
        explicit = window.startswith(CITE_PREFIX)
        if explicit:
            payload_window = window if end == -1 else window[:end]
            if "\n" in payload_window or "\r" in payload_window or len(payload_window) >= MAX_MARKER:
                # 畸形显式标记也不向访客暴露。跨行时从下一行恢复解析。
                self._discard_marker = True
                return index + len(CITE_PREFIX), ""
            if end == -1:
                return (index + len(window), "") if eof else None
        if end == -1:
            payload = window[1:]
            if not eof and len(window) <= MAX_MARKER and (CITE_PREFIX.startswith(window) or (
                self._previous not in ASCII_WORD and (payload in self._prefixes or _positive_number(payload))
            )):
                return None
            return index, ""

        payload = window[len(CITE_PREFIX) if explicit else 1:end]
        number = _positive_number(payload)
        # 全数字 slug 也可以存在，但裸数字始终是模型自带的展示编号，只接受显式写法。
        allowed_slug = payload in self._allowed and (explicit or not number)
        if not explicit and (self._previous in ASCII_WORD or not (allowed_slug or number)):
            return index, ""
        stop = index + end + 1
        if stop == len(text) and not eof:
            return None
        following = text[stop:stop + 1]
        if following in {"(", ":"}:
            return index, ""
        if following == "[":
            if self._previous == "!" or not (explicit or number):
                return index, ""
            adjacent = _adjacent_citation(text[stop:stop + MAX_MARKER + 1], eof=eof)
            if adjacent is None:
                return None
            if not adjacent:
                return index, ""
        if self._squares:
            within_link = self._within_link_label(text[stop:stop + MAX_LABEL_LOOKAHEAD + 1], eof=eof)
            if within_link is None:
                return None
            if within_link:
                return index, ""
        if not allowed_slug:
            return stop, ""
        return stop, self._footnote(payload)

    def _footnote(self, payload: str, *, space: bool = False) -> str:
        if payload not in self._numbers:
            self.sources.append(payload)
            self._numbers[payload] = len(self.sources)
        spacer = " " if space or self._previous in ASCII_WORD else ""
        # 替换自身的方括号已配对，不能消费外层标签的右括号。
        self._previous = "]"
        self._line_indent = 4
        self._url_prefix = ""
        return f"{spacer}[{self._numbers[payload]}]"
