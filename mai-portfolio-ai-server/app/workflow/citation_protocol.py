"""定义模型行内标记和回答传输协议，兼容旧版历史正文。"""

import re
import string
from collections.abc import Callable


class CitationProtocol:
    """在模型、流式持久化与历史回放之间集中维护引用编码契约。"""

    SENTINEL = "\uE000"
    V2_HEADER = f"{SENTINEL}v2{SENTINEL}"
    MODEL_PREFIX = "{{cite:"
    MODEL_SUFFIX = "}}"
    # 与 Java BlogPolicy 的博客请求约束对齐，允许小写字母、数字和分隔用短横线。
    MAX_SLUG_LENGTH = 160
    _SLUG_ALNUM = frozenset(string.ascii_lowercase + string.digits)
    # 上游历史按字符截取时可能切断尾部标记，丢弃未闭合的编号前缀。
    _V2_TOKEN = re.compile(r"\uE000(?:\uE000|([^\uE000]*)\uE000|r[0-9]*\Z)?")
    _REF_NUMBER = re.compile(r"r([1-9][0-9]*)")

    @classmethod
    def format_model_marker(cls, slug: str) -> str:
        """为目录、证据和提示词生成模型应原样复制的标记。"""
        return f"{cls.MODEL_PREFIX}{slug}{cls.MODEL_SUFFIX}"

    @classmethod
    def inspect_model_payload(cls, payload: str, char: str) -> tuple[str | None, bool]:
        """返回已完整的 slug，或指示当前字符是否仍可保留在候选中。"""
        first_close, second_close = cls.MODEL_SUFFIX
        if payload.endswith(first_close):
            return (payload[:-1] if char == second_close else None), False
        if char == first_close:
            return None, bool(payload) and payload[-1] != "-"
        if len(payload) >= cls.MAX_SLUG_LENGTH:
            return None, False
        return None, char in cls._SLUG_ALNUM or (char == "-" and bool(payload) and payload[-1] != "-")

    @classmethod
    def encode_ref(cls, index: int) -> str:
        """编码已签发的正整数来源序号。"""
        if type(index) is not int or index < 1:
            raise ValueError("引用序号必须是正整数")
        return f"{cls.SENTINEL}r{index}{cls.SENTINEL}"

    @classmethod
    def escape_literal(cls, text: str) -> str:
        """转义原文中的每个字面哨兵，包括代码中的字面标记。"""
        return text.replace(cls.SENTINEL, cls.SENTINEL * 2)

    @classmethod
    def is_v2(cls, text: str) -> bool:
        """仅从正文偏移零识别 v2。"""
        return text.startswith(cls.V2_HEADER)

    @classmethod
    def start_answer(cls, body: str) -> str:
        """为非空的首批正文附上版本头。"""
        return f"{cls.V2_HEADER}{body}" if body else ""

    @classmethod
    def has_visible_body(cls, text: str) -> bool:
        """判断正文片段是否有非空白内容，版本头本身不计入正文。"""
        return bool(text.removeprefix(cls.V2_HEADER).strip())

    @classmethod
    def strip_for_history(cls, text: str) -> str:
        """移除助手历史展示角标并还原字面字符，保留 v2 普通数字方括号。"""
        if not cls.is_v2(text):
            return cls._align_v1(text, [])[0]
        return cls._rewrite_v2(text, lambda _: "", literal=cls.SENTINEL)

    @classmethod
    def align(cls, text: str, sources: list[str]) -> tuple[str, list[str]]:
        """仅依据同一持久化快照重排已签发编号，并同步压紧来源。"""
        if not cls.is_v2(text):
            return cls._align_v1(text, sources)

        candidates = {str(number): slug for number, slug in enumerate(sources, start=1)}
        used: dict[str, int] = {}

        def replace_ref(number: str) -> str:
            if number not in candidates:
                return ""
            return cls.encode_ref(used.setdefault(number, len(used) + 1))

        body = cls._rewrite_v2(text, replace_ref, literal=cls.escape_literal(cls.SENTINEL))
        return cls.start_answer(body), [candidates[number] for number in used]

    @classmethod
    def _rewrite_v2(cls, text: str, replace_ref: Callable[[str], str], *, literal: str) -> str:
        """从左到右消耗完整 token，优先识别双哨兵字面转义。"""
        def replace_token(match: re.Match[str]) -> str:
            if match[0] == cls.SENTINEL * 2:
                return literal
            ref = cls._REF_NUMBER.fullmatch(match[1] or "")
            return replace_ref(ref[1]) if ref else ""

        return cls._V2_TOKEN.sub(replace_token, text[len(cls.V2_HEADER):])

    @staticmethod
    def _align_v1(text: str, sources: list[str]) -> tuple[str, list[str]]:
        """沿用旧编号脚注的清理规则，保护原有代码、链接和数组下标。"""
        candidates = {str(number): slug for number, slug in enumerate(sources, start=1)}
        used: dict[str, int] = {}

        def replace_citation(match: re.Match[str]) -> str:
            number = match["number"]
            if number is None:
                return match[0]
            if number not in candidates:
                return ""
            return f"[{used.setdefault(number, len(used) + 1)}]"

        parts: list[str] = []
        start = 0
        for fence in _V1_FENCED_CODE.finditer(text):
            parts.append(_V1_CITATIONS.sub(replace_citation, text[start:fence.start()]))
            parts.append(fence[0])
            start = fence.end()
        parts.append(_V1_CITATIONS.sub(replace_citation, text[start:]))
        return "".join(parts), [candidates[number] for number in used]


_V1_FENCED_CODE = re.compile(
    r"^[ \t]{0,3}(?=`{3,}[^`\n]*$|~{3,})"
    r"(?P<fence>(?P<marker>[`~])(?P=marker){2,})[^\n]*(?:\n|\Z)"
    r"(?s:.*?)(?:^[ \t]{0,3}(?P=fence)(?P=marker)*[ \t]*\r?$|\Z)",
    re.MULTILINE,
)
_V1_LINK_LABEL = r"(?:\\.|[^\\\[\]\r\n]|\[[^\[\]\r\n]*\])*"
# 保护的片段优先匹配。[2][1] 视为连续脚注，文字标签 [文档][1] 视为引用式链接；
# 允许空目标 CommonMark 链接 [2]()；仅对 https? 局部忽略大小写，确保 (?<![A-Za-z0-9_]) 严格仅匹配 ASCII。
_V1_CITATIONS = re.compile(rf"""
    ^[ \t]{{0,3}} \[[^\]\r\n]+\]: [ \t]* (?:\S[^\n]*)?
    | (?<!`) (?P<ticks>`+) (?!`) (?s:.*?) (?<!`) (?P=ticks) (?!`)
    | \\ [\s\S]
    | !? \[ {_V1_LINK_LABEL} \] \( [^)\s]* (?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))? \)
    | !\[ {_V1_LINK_LABEL} \] \[ {_V1_LINK_LABEL} \]
    | \[ [1-9][0-9]* \] :
    | \[ (?![1-9][0-9]*\]) [^\[\]\r\n]+ \] \[ [1-9][0-9]* \]
    | <(?i:https?)://[^>]+>
    | (?<![A-Za-z0-9_]) (?i:https?)://[^\s<>'"\u3000-\u303f\uff00-\uffef]+
    | (?<![A-Za-z0-9_]) \[ (?P<number>[1-9][0-9]*) \]
""", re.VERBOSE | re.MULTILINE)
