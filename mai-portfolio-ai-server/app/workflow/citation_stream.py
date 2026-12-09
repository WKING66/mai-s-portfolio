"""在受保护的代码之外签发本轮有权引用的博客来源。"""

from collections.abc import Iterable

from app.workflow.citation_protocol import CitationProtocol


class _CodeProtection:
    """按原文追踪顶层围栏和行内反引号，只记录分隔符长度和行首状态。"""

    def __init__(self) -> None:
        self._indent = 0
        self._run_char = ""
        self._run_length = 0
        self._run_at_line_start = False
        self._inline_ticks = 0
        self._fence_char = ""
        self._fence_length = 0
        self._opening_line = False
        self._closing_line = False
        self._escaped = False

    def consume(self, char: str) -> bool:
        """更新原文位置并返回当前字符是否在代码内。"""
        if self._run_length and char != self._run_char:
            self._finish_run()
        if self._run_length:
            self._run_length += 1
            return True

        at_line_start = self._indent <= 3
        protected = bool(self._fence_length or self._inline_ticks)
        escaped = self._escaped
        # 反斜杠仅在代码外转义下一字符，代码内的定界符仍按长度闭合。
        self._escaped = not protected and not escaped and char == "\\"
        if not escaped and (char == "`" or (char == "~" and at_line_start)):
            self._run_char = char
            self._run_length = 1
            self._run_at_line_start = at_line_start
        if char in "\r\n":
            self._end_line()
        elif at_line_start:
            self._indent += 1 if char == " " else 4
        if self._closing_line and char not in " \t\r\n":
            self._closing_line = False
        return protected

    def _finish_run(self) -> None:
        """在看到下一字符时判定已输出的分隔符用途。"""
        length, self._run_length = self._run_length, 0
        char = self._run_char
        if self._opening_line and self._fence_char == char == "`":
            # 反引号出现在信息行时，按行内代码处理原起始序列。
            self._inline_ticks, self._fence_length = self._fence_length, 0
            self._opening_line = False
        if self._fence_length:
            self._closing_line = (
                self._run_at_line_start and char == self._fence_char and length >= self._fence_length
            )
        elif self._inline_ticks:
            if char == "`" and length == self._inline_ticks:
                self._inline_ticks = 0
        elif self._run_at_line_start and length >= 3:
            self._fence_char, self._fence_length = char, length
            self._opening_line = True
        elif char == "`":
            self._inline_ticks = length

    def _end_line(self) -> None:
        """只有整行都符合关闭条件才退出围栏。"""
        if self._closing_line:
            self._fence_length = 0
        self._closing_line = self._opening_line = False
        self._indent = 0


class StreamingCitations:
    """有界缓冲模型标记，并按首次签发顺序维护与已输出正文对应的来源。"""

    def __init__(self, allowed_slugs: Iterable[str] = ()) -> None:
        self.allow(allowed_slugs)
        self.sources: list[str] = []
        self._numbers: dict[str, int] = {}
        self._code = _CodeProtection()
        self._pending = ""
        self._started = False

    def allow(self, slugs: Iterable[str]) -> None:
        """替换为当前请求实际看到的来源，保留跨请求已经签发的编号。"""
        self._allowed = frozenset(slugs)

    def feed(self, chunk: str) -> str:
        """立即发出安全的正文，仅保留尚不能判定的模型标记。"""
        output: list[str] = []
        for char in chunk:
            protected = self._code.consume(char)
            if self._pending and self._consume_candidate(char, output):
                continue
            if char == "{" and not protected:
                self._pending = char
            else:
                output.append(CitationProtocol.escape_literal(char))
        return self._emit("".join(output))

    def flush(self, *, interrupted: bool = False) -> str:
        """正常结束时还原普通模板前缀，中断时丢弃尚未判定的候选。"""
        pending, self._pending = self._pending, ""
        if interrupted or pending.startswith(CitationProtocol.MODEL_PREFIX):
            return ""
        return self._emit(CitationProtocol.escape_literal(pending))

    def _emit(self, text: str) -> str:
        """首个非空分片与版本头同批输出，空回答不产生版本头。"""
        if self._started or not text:
            return text
        self._started = True
        return CitationProtocol.start_answer(text)

    def _consume_candidate(self, char: str, output: list[str]) -> bool:
        """推进已缓冲候选，失败时让触发失败的字符回到正文处理。"""
        prefix = CitationProtocol.MODEL_PREFIX
        if len(self._pending) < len(prefix):
            self._consume_prefix(char, output)
            return True

        payload = self._pending[len(prefix):]
        completed, valid_prefix = CitationProtocol.inspect_model_payload(payload, char)
        if completed:
            self._pending = ""
            self._issue(payload[:-1], output)
            return True
        if valid_prefix:
            self._pending += char
            return True
        self._pending = ""
        return False

    def _consume_prefix(self, char: str, output: list[str]) -> None:
        """还原普通模板字符，保留可能与下一标记重叠的起点。"""
        prefix = CitationProtocol.MODEL_PREFIX
        candidate = self._pending + char
        while not prefix.startswith(candidate):
            output.append(CitationProtocol.escape_literal(candidate[0]))
            candidate = candidate[1:]
        self._pending = candidate

    def _issue(self, slug: str, output: list[str]) -> None:
        """只签发当前白名单中的 slug，同一 slug 在整条回答内复用编号。"""
        if slug not in self._allowed:
            return
        if slug not in self._numbers:
            self.sources.append(slug)
            self._numbers[slug] = len(self.sources)
        output.append(CitationProtocol.encode_ref(self._numbers[slug]))
