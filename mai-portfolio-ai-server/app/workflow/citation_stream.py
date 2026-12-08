"""将模型引用标记转成正文脚注，并在输出脚注前登记公开来源。"""

import string
from collections.abc import Iterable

CITE_PREFIX = "[cite:"
# 公开博客 slug 最长 120 字符。额外空间覆盖协议前后缀和短后瞻。
MAX_MARKER = 160
ASCII_WORD = frozenset(string.ascii_letters + string.digits + "_")
URL_END = frozenset("<>'\"") | frozenset(chr(i) for i in range(0x3000, 0x3040))


def _positive_number(value: str) -> bool:
    return bool(value) and value[0] in "123456789" and value.isascii() and value.isdecimal()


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
        self._after_label = False
        self._destination = 0
        self._destination_quote = ""
        self._definition = False
        self._escaped = False
        self._url = False
        self._url_prefix = ""
        self._discard_marker = False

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

            if char == "[" and not self._protected():
                result = self._marker(text, index, eof=eof)
                if result is None:
                    break
                end, replacement = result
                if end > index:
                    output.append(replacement)
                    if replacement:
                        self._literal(replacement[-1])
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
            or self._definition or self._squares or self._after_label or self._previous == "!"
        )

    def _literal(self, char: str) -> None:
        after_label, self._after_label = self._after_label, False
        at_line_start = self._line_indent <= 3
        if char == "\n":
            if self._fence_tail:
                self._fence_length = 0
            self._fence_tail = self._definition = self._url = self._escaped = False
            self._fence_open_line = False
            self._line_indent = 0
        elif self._line_indent <= 3:
            self._line_indent += 1 if char == " " else 4
        if self._fence_tail and char not in " \t\r\n":
            self._fence_tail = False

        if self._escaped:
            self._escaped = False
        elif self._url:
            self._url = not (char.isspace() or char in URL_END or "\uff00" <= char <= "\uffef")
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
                self._squares += 1
            elif char == "]" and self._squares:
                self._squares -= 1
                self._after_label = self._squares == 0
            elif char == "\n":
                self._squares = 0

        # URL 前缀随正文发送，识别 scheme 后才关闭对方括号的处理。
        if not self._protected():
            self._url_prefix = (self._url_prefix + char.lower())[-8:]
            self._url = self._url_prefix.endswith(("http://", "https://"))
        else:
            self._url_prefix = ""
        self._previous = char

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
            # 连续显式引用及连续数字脚注不是 Markdown 的 [标签][引用]。
            next_marker = text[stop:stop + MAX_MARKER + 1]
            next_end = next_marker.find("]")
            if explicit and CITE_PREFIX.startswith(next_marker) and not eof:
                return None
            if number and next_end == -1 and not eof and (
                next_marker == "[" or _positive_number(next_marker[1:])
            ) and len(next_marker) <= MAX_MARKER:
                return None
            if not (explicit and next_marker.startswith(CITE_PREFIX)) and not (
                number and next_end != -1 and _positive_number(next_marker[1:next_end])
            ):
                return index, ""
        if not allowed_slug:
            return stop, ""
        if payload not in self._numbers:
            self.sources.append(payload)
            self._numbers[payload] = len(self.sources)
        # 前端保留 ASCII 标识符紧邻的数字下标。显式引用插入空格以保留脚注语义。
        spacer = " " if self._previous in ASCII_WORD else ""
        return stop, f"{spacer}[{self._numbers[payload]}]"
