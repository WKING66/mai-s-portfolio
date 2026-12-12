"""检查待交付差异中的客观门禁，并运行受影响应用的 lint。"""

from __future__ import annotations

import argparse
import ast
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tokenize
from collections import Counter
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath

from check_test_integrity import (
    AUDIT_TITLE,
    HUNK,
    Change,
    changed_lines,
    check_change,
    has_audit,
    line_range,
)
from classify_pr import git

JAVA = "mai-portfolio-backend"
PYTHON = "mai-portfolio-ai-server"
FRONTEND = "mai-portfolio-frontend"
LIMIT = 8
JAVA_PATH = re.compile(rf"{JAVA}/(?:[^/]+/)*src/main/java/.+\.java")
CONTROLLER_PATH = re.compile(r".*/controller/[^/]*Controller\.java")
FRONTEND_STATUS_PATH = re.compile(
    rf"{FRONTEND}/app/(?:(?:components|composables|pages|stores|middleware)/.+|app|error)\.(?:ts|vue)"
)
FRONTEND_EXTENSIONS = {".ts", ".js", ".vue", ".mjs", ".cjs"}
FRONTEND_APP_EXTENSIONS = {".ts", ".js", ".vue"}
FRONTEND_COMPLEXITY_CONFIG = Path(__file__).with_name("frontend-complexity.config.mjs").resolve()
ESLINT_COMPLEXITY = re.compile(r"(.+) has a complexity of (\d+)\. Maximum allowed is \d+\.")
ESLINT_BODY = "pre-pr/body-locations"
GATE_SCRIPTS = {".github/scripts/pre_pr_gate.py", ".github/scripts/test_pre_pr_gate.py"}
SECRET = re.compile(
    r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----"
    r"|\bghp_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b"
    r"|\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b"
)
PRIVATE_DIRS = ("brain/", "private/", ".agents/")
PRIVATE_FILES = {"CLAUDE.local.md", "HANDOFF.md", "eval/.owner-session"}
WAIVER = "pr-gate: allow-complexity"
WAIVER_COMMENT = re.compile(rf"^\s*{re.escape(WAIVER)}(?:\s|$)")
FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
TRY = (ast.Try, getattr(ast, "TryStar", ast.Try))
IDENTIFIER = r"(?:[^\W\d]|\$)[\w$]*"
HTTP_CODES = {"400", "401", "403", "404", "409", "413", "422", "429", "500", "502", "503", "504"}
MAPPINGS = {"GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping", "RequestMapping"}


@dataclass(frozen=True, order=True)
class Finding:
    path: str
    line: int
    rule: str
    message: str


@dataclass(frozen=True)
class Complexity:
    identity: tuple
    name: str
    line: int
    first: int
    last: int
    score: int
    waived: bool


def complexity_findings(path: str, rule: str, old, new, affected: set[int]):
    baseline = {method.identity: method.score for method in old}
    for method in new:
        previous = baseline.get(method.identity, 0)
        if method.waived or method.score <= max(LIMIT, previous):
            continue
        if ranges_intersect(affected, method.first, method.last):
            yield Finding(
                path, method.line, rule,
                f"{method.name} 圈复杂度 {previous} → {method.score}（阈值 {LIMIT}）",
            )


@dataclass(frozen=True)
class Diff:
    base: str
    head: str

    @property
    def args(self) -> tuple[str, ...]:
        return (self.base, self.head) if self.head else ("--cached", self.base)

    def changes(self):
        names = git("diff", "--name-status", "--find-renames", "-z", *self.args, "--")
        fields = iter(names.decode("utf-8", errors="surrogateescape").split("\0")[:-1])
        for status in fields:
            path = next(fields)
            if status.startswith("R"):
                yield Change(path, next(fields))
            else:
                yield Change("" if status == "A" else path, "" if status == "D" else path)

    def source(self, change: Change) -> tuple[bytes, set[int]]:
        old_blob, new_blob = self.blobs(change)
        source = git("show", new_blob)
        _, added = changed_lines(old_blob, new_blob, source)
        return source, added

    def previous(self, change: Change) -> bytes:
        return git("show", f"{self.base}:{change.old}") if change.old else b""

    def blobs(self, change: Change) -> tuple[str, str]:
        return (f"{self.base}:{change.old}" if change.old else "", f"{self.head}:{change.new}")


@contextmanager
def git_environment(overrides: dict[str, str]):
    previous = {key: os.environ.get(key) for key in overrides}
    os.environ.update(overrides)
    try:
        yield
    finally:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


@contextmanager
def working_tree(base: str):
    # 用临时 index 和对象目录重用 Git 的暂存与 diff 语义，未跟踪文件不会入选。
    index, objects = git(
        "rev-parse", "--path-format=absolute", "--git-path", "index", "--git-path", "objects"
    ).decode().splitlines()
    alternates = [objects, os.environ.get("GIT_ALTERNATE_OBJECT_DIRECTORIES", "")]
    with tempfile.TemporaryDirectory(prefix="pre-pr-gate-") as directory:
        root = Path(directory)
        temp_objects = root / "objects"
        temp_objects.mkdir()
        temp_index = root / "index"
        # Git 用 index 时间戳识别同一时钟刻度内同长度的工作区改动。
        shutil.copy2(index, temp_index)
        with git_environment({
            "GIT_INDEX_FILE": str(temp_index),
            "GIT_OBJECT_DIRECTORY": str(temp_objects),
            "GIT_ALTERNATE_OBJECT_DIRECTORIES": os.pathsep.join(filter(None, alternates)),
        }):
            git("add", "-u", "--", ".")
            yield Diff(base, git("write-tree").decode().strip())


def hygiene(diff: Diff):
    result = subprocess.run(
        ["git", "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--check", *diff.args, "--"],
        capture_output=True, check=False,
    )
    if not result.returncode:
        return
    # 丢弃 Git 打印的源码行，避免在发现凭据时把原文写入日志。
    details = re.findall(rb"^(?!\+)(.+?):(\d+): [^\n]+", result.stdout, re.MULTILINE)
    for path, line in details:
        yield Finding(os.fsdecode(path), int(line), "DIFF_CHECK", "Git 检测到差异空白或冲突标记问题")
    if not details:
        yield Finding(".", 0, "DIFF_CHECK", "git diff --check 失败，请检查所选差异")


def forbidden_path(path: str) -> bool:
    name = PurePosixPath(path).name
    if path.startswith(PRIVATE_DIRS) or name in PRIVATE_FILES or path in PRIVATE_FILES:
        return True
    return name == ".env" or (name.startswith(".env.") and not name.endswith(".example"))


def path_findings(path: str, source: str, added: set[int]):
    if forbidden_path(path):
        yield Finding(path, 1, "SECRET_PATH", "私有文件或本地环境文件不得提交")
    if path in GATE_SCRIPTS:
        return
    lines = source.split("\n")
    for line in sorted(added):
        if line <= len(lines) and SECRET.search(lines[line - 1]):
            yield Finding(path, line, "SECRET_LITERAL", "检测到疑似凭据，改用安全配置")


@dataclass(frozen=True)
class Token:
    text: str
    line: int


# 按词法单元读取源码。字面量占一个标记，防止两侧代码被误拼成同一个表达式。
COMMENTS = r"(?P<line_comment>//[^\r\n]*)|(?P<block_comment>/\*[\s\S]*?\*/)"
QUOTED = r"""(?P<literal>"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')"""
NUMBER = r"(?:0[xXbBoO][\da-fA-F_]+n?|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?[\d_]+)?n?)"
JAVA_LEX = re.compile(
    rf'{COMMENTS}|(?P<text_block>"""(?:\\[\s\S]|(?!""")[\s\S])*""")'
    rf"|{QUOTED}|{IDENTIFIER}|{NUMBER}|&&|\|\||->|\s+|."
)
JAVA_ESCAPE = re.compile(r"\\u+([\da-fA-F]{4})")
JAVA_ESCAPES_OR_SLASHES = re.compile(rf"{JAVA_ESCAPE.pattern}|\\\\")
OPAQUE = "<literal>"


def java_unicode(source: str) -> str:
    # JLS 3.3 先处理 Unicode 转义，双反斜线不构成转义。
    return JAVA_ESCAPES_OR_SLASHES.sub(
        lambda match: chr(int(match[1], 16)) if match[1] else match[0], source
    )


def java_tokens(source: str) -> tuple[list[Token], dict[int, str], set[int]]:
    translated = [java_unicode(line) for line in source.split("\n")]
    ends = []
    position = 0
    for line in translated:
        position += len(line) + 1
        ends.append(position)
    tokens = []
    comments = {}
    literal_lines = set()
    line = 1
    for match in JAVA_LEX.finditer("\n".join(translated)):
        while match.start() >= ends[line - 1]:
            line += 1
        kind = match.lastgroup
        if kind == "line_comment":
            comments[line] = match[0]
        if kind in {"text_block", "block_comment", "literal"}:
            last = line
            while match.end() > ends[last - 1]:
                last += 1
            literal_lines.update(range(line + 1, last + 1))
        if kind in {"line_comment", "block_comment"} or match[0].isspace():
            continue
        tokens.append(Token(OPAQUE if kind else match[0], line))
    return tokens, comments, literal_lines


def paired_tokens(tokens: list[Token]) -> dict[int, int]:
    stack = []
    closing = {")": "(", "]": "[", "}": "{"}
    pairs = {}
    for index, token in enumerate(tokens):
        if token.text in closing.values():
            stack.append(index)
        elif token.text in closing and stack and tokens[stack[-1]].text == closing[token.text]:
            pairs[stack.pop()] = index
    return pairs


def top_level(tokens: list[Token], pairs: dict[int, int], start: int, end: int):
    while start < end:
        yield start
        start = pairs.get(start, start) + 1


def ranges_intersect(added: set[int], first: int, last: int) -> bool:
    return not added.isdisjoint(range(first, last + 1))


def annotation(tokens: list[Token], pairs: dict[int, int], index: int) -> tuple[str, int]:
    end = index + 1
    while end + 2 < len(tokens) and tokens[end + 1].text == ".":
        end += 2
    name = tokens[end].text
    if end + 1 in pairs and tokens[end + 1].text == "(":
        end = pairs[end + 1]
    return name, end


def declaration(tokens: list[Token], pairs: dict[int, int], start: int, end: int):
    """返回成员头顶层 token 和注解，略过注解参数、参数列表与数组方括号。"""
    names = []
    annotations = []
    while start < end:
        if tokens[start].text == "@":
            name, last = annotation(tokens, pairs, start)
            annotations.append((name, tokens[start].line, tokens[last].line))
            start = last + 1
        else:
            names.append(start)
            start = pairs.get(start, start) + 1
    return names, annotations


TYPE_HEADERS = {"class", "interface", "enum", "record"}
NON_METHOD = {
    "if", "for", "while", "switch", "catch", "synchronized", "try", "new", "return",
}


def type_header(tokens: list[Token], header: list[int]) -> tuple[str, str]:
    for previous, index, following in zip([-1, *header], header, header[1:]):
        keyword = tokens[index].text
        if keyword in TYPE_HEADERS and (previous == -1 or tokens[previous].text != "."):
            return keyword, tokens[following].text
    return "", ""


def method_name(tokens: list[Token], header: list[int], record_name: str) -> int | None:
    values = [tokens[index].text for index in header]
    if record_name and values[-1:] == [record_name]:
        return header[-1]
    if "=" in values or "(" not in values:
        return None
    parameters = values.index("(")
    if not parameters or values[parameters - 1] in NON_METHOD:
        return None
    if values[parameters + 1:parameters + 2] not in ([], ["throws"]):
        return None
    return header[parameters - 1]


def wildcard(tokens: list[Token], index: int) -> bool:
    following = tokens[index + 1].text
    # 转折表达式不会以类型界限或类型参数分隔符作为第一项。
    if following in {">", ",", "extends"}:
        return True
    return following == "super" and tokens[index + 2].text != "."


def java_complexity(tokens: list[Token], start: int, end: int) -> int:
    branches = {"if", "for", "while", "catch", "case", "&&", "||"}
    return 1 + sum(
        tokens[index].text in branches
        or (tokens[index].text == "?" and not wildcard(tokens, index))
        for index in range(start, end)
    )


@dataclass(frozen=True)
class JavaType:
    qualified: tuple[str, ...] = ()
    record_parameters: tuple | None = None


@dataclass
class JavaSource:
    path: str
    lines: list[str]
    added: set[int]
    tokens: list[Token]
    pairs: dict[int, int]
    comments: dict[int, str]
    methods: list[Complexity]

    def type_body(self, kind: str, owner: JavaType, opening: int, end: int):
        if kind == "enum":
            # 枚举常量（包括匿名类体）在第一个分号之前，不能当作构造器。
            constant = opening + 1
            for index in top_level(self.tokens, self.pairs, opening + 1, end):
                if self.tokens[index].text == ";":
                    yield from self.members(index + 1, end, owner)
                    return
                if self.tokens[index].text == "{":
                    header, _ = declaration(self.tokens, self.pairs, constant, index)
                    nested = JavaType((*owner.qualified, self.tokens[header[0]].text))
                    yield from self.members(index + 1, self.pairs.get(index, index), nested)
                if self.tokens[index].text == ",":
                    constant = index + 1
            return
        yield from self.members(opening + 1, end, owner)

    def members(self, start: int, end: int, owner: JavaType):
        for index in top_level(self.tokens, self.pairs, start, end):
            value = self.tokens[index].text
            if value == "{":
                yield from self.member(start, index, owner)
                start = self.pairs.get(index, index) + 1
            elif value == ";":
                if CONTROLLER_PATH.fullmatch(self.path):
                    yield from self.mapping(start, index)
                start = index + 1

    def member(self, start: int, opening: int, owner: JavaType):
        end = self.pairs.get(opening, opening)
        header, annotations = declaration(self.tokens, self.pairs, start, opening)
        kind, name = type_header(self.tokens, header)
        if kind:
            signature = self.signature(next(index for index in header if self.tokens[index].text == "(")) if kind == "record" else None
            yield from self.type_body(kind, JavaType((*owner.qualified, name), signature), opening, end)
            return
        record_name = owner.qualified[-1] if owner.record_parameters is not None else ""
        method = method_name(self.tokens, header, record_name)
        if method is not None:
            self.add_method(owner, method, opening, end)
            yield from self.operation(annotations)
        elif "new" in (self.tokens[index].text for index in header):
            names = [self.tokens[index].text for index in header]
            field = names[names.index("=") - 1] if "=" in names else "<anonymous>"
            yield from self.members(opening + 1, end, JavaType((*owner.qualified, field)))

    def add_method(self, owner: JavaType, method: int, opening: int, end: int):
        name = self.tokens[method]
        if self.tokens[method + 1].text == "(":
            signature = self.signature(method + 1)
        else:
            signature = owner.record_parameters
        score = java_complexity(self.tokens, opening + 1, end)
        self.methods.append(Complexity(
            ((*owner.qualified, name.text), signature), name.text, name.line,
            self.tokens[opening].line, self.tokens[end].line, score,
            bool(WAIVER_COMMENT.match(self.comments.get(name.line, "")[2:])),
        ))

    def signature(self, opening: int) -> tuple:
        end = self.pairs[opening]
        return tuple(
            java_parameter_type(self.tokens, self.pairs, start, stop)
            for start, stop in record_components(self.tokens, self.pairs, opening, end)
        )

    def mapping(self, start: int, end: int):
        header, annotations = declaration(self.tokens, self.pairs, start, end)
        if method_name(self.tokens, header, "") is not None:
            yield from self.operation(annotations)

    def operation(self, annotations: list[tuple[str, int, int]]):
        if not CONTROLLER_PATH.fullmatch(self.path):
            return
        if any(name == "Operation" for name, _, _ in annotations):
            return
        for name, first, last in annotations:
            if name in MAPPINGS and ranges_intersect(self.added, first, last):
                yield Finding(self.path, first, "JAVA_CONTROLLER_OPERATION", f"@{name} 方法缺少 @Operation")
                return


def angle_end(tokens: list[Token], start: int) -> int:
    depth = 0
    for index, token in enumerate(tokens[start:], start):
        depth += (token.text == "<") - (token.text == ">")
        if depth == 0:
            return index
    return start


def record_openings(tokens: list[Token], pairs: dict[int, int]):
    for index in range(len(tokens) - 2):
        if tokens[index].text != "record" or not re.fullmatch(IDENTIFIER, tokens[index + 1].text):
            continue
        opening = index + 2
        if tokens[opening].text == "<":
            opening = angle_end(tokens, opening) + 1
        if opening in pairs and tokens[opening].text == "(":
            yield opening, pairs[opening]


def record_components(tokens: list[Token], pairs: dict[int, int], opening: int, end: int):
    depth = 0
    first = opening + 1
    for index in top_level(tokens, pairs, first, end):
        value = tokens[index].text
        depth += (value == "<") - (value == ">")
        if value == "," and depth == 0:
            yield first, index
            first = index + 1
    if first < end:
        yield first, end


def java_parameter_type(tokens: list[Token], pairs: dict[int, int], first: int, end: int) -> tuple[str, ...]:
    # 参数名、修饰符和类型注解不参与 Java 方法签名，数组后缀仍属于参数类型。
    values = []
    while first < end:
        value = tokens[first].text
        if value == "@":
            _, first = annotation(tokens, pairs, first)
        elif value != "final":
            values.append(value)
        first += 1
    dimensions = 0
    while values[-2:] == ["[", "]"]:
        dimensions += 1
        del values[-2:]
    kind = tuple(values[:-1])
    if kind[-3:] == (".", ".", "."):
        return kind[:-3] + ("[", "]")
    return kind + ("[", "]") * dimensions


def record_layout(java: JavaSource):
    for opening, end in record_openings(java.tokens, java.pairs):
        if ranges_intersect(java.added, java.tokens[opening].line, java.tokens[end].line):
            yield from components_layout(java, opening, end)


def components_layout(java: JavaSource, opening: int, end: int):
    previous = 0
    for first, stop in record_components(java.tokens, java.pairs, opening, end):
        header, annotations = declaration(java.tokens, java.pairs, first, stop)
        declaration_lines = {java.tokens[index].line for index in header}
        for _, begin, finish in annotations:
            if not declaration_lines.isdisjoint(range(begin, finish + 1)):
                yield Finding(java.path, begin, "JAVA_RECORD_LAYOUT", "record 组件注解须独占行")
        start_line = java.tokens[first].line
        if previous and not separated(java, previous, start_line):
            yield Finding(java.path, start_line, "JAVA_RECORD_LAYOUT", "相邻 record 组件之间须留空行")
        previous = java.tokens[stop - 1].line


def separated(java: JavaSource, previous: int, current: int) -> bool:
    gap = java.lines[previous:current - 1]
    if any(not line.strip() for line in gap):
        return True
    return len(gap) == 1 and previous + 1 in java.comments


def call_end(tokens: list[Token], pairs: dict[int, int], start: int) -> int | None:
    opening = start + 2
    if opening not in pairs or tokens[start].text != "." or tokens[opening].text != "(":
        return None
    return pairs[opening]


def stream_oneliner(tokens: list[Token], pairs: dict[int, int], index: int) -> bool:
    stream_end = call_end(tokens, pairs, index)
    if stream_end != index + 3 or tokens[index + 1].text != "stream":
        return False
    first_end = call_end(tokens, pairs, stream_end + 1)
    if first_end is None:
        return False
    second_end = call_end(tokens, pairs, first_end + 1)
    return second_end is not None and tokens[second_end].line == tokens[index].line


def var_diamond(tokens: list[Token], index: int) -> bool:
    prefix = [token.text for token in tokens[index:index + 4]]
    if len(prefix) < 4 or prefix[2] != "=" or not re.fullmatch(IDENTIFIER, prefix[1]):
        return False
    if prefix[3] == "null":
        return True
    if prefix[3] != "new":
        return False
    return new_diamond(tokens, index + 4, tokens[index].line)


def new_diamond(tokens: list[Token], index: int, line: int) -> bool:
    while index + 1 < len(tokens) and tokens[index].line == line:
        index += 1  # 构造类型名后的类型实参或成员类型分隔符
        if tokens[index].text == "<":
            end = angle_end(tokens, index)
            if end + 1 >= len(tokens):
                return False
            if end == index + 1:
                return tokens[end + 1] == Token("(", line)
            index = end + 1
        if tokens[index].text != ".":
            return False
        index += 1
    return False


def java_line_findings(java: JavaSource):
    for index, token in enumerate(java.tokens):
        if token.line not in java.added:
            continue
        if token.text == "." and stream_oneliner(java.tokens, java.pairs, index):
            yield Finding(java.path, token.line, "JAVA_STREAM_ONELINER", "将 Stream 调用链分行")
        if token.text == "var" and var_diamond(java.tokens, index):
            yield Finding(java.path, token.line, "JAVA_VAR_DIAMOND", "var 初始化须有明确类型")


def scan_java(path: str, source: str, added: set[int]):
    tokens, comments, literal_lines = java_tokens(source)
    lines = source.split("\n")
    java = JavaSource(path, lines, added, tokens, paired_tokens(tokens), comments, [])
    findings = list(java.members(0, len(tokens), JavaType()))
    return java, literal_lines, findings


def java_findings(path: str, source: str, previous: bytes, added: set[int]):
    crlf = source.find("\r\n")
    if crlf >= 0:
        yield Finding(path, source.count("\n", 0, crlf) + 1, "JAVA_CRLF", "Java 文件须使用 LF")
    if not added:
        return
    java, literal_lines, findings = scan_java(path, source, added)
    code_lines = {token.line for token in java.tokens if token.text != OPAQUE}
    for line in sorted(added & code_lines - literal_lines):
        if re.match(r" *\t", java.lines[line - 1]):
            yield Finding(path, line, "JAVA_TAB", "Java 缩进须使用空格")
    old, _, _ = scan_java(path, previous.decode("utf-8", errors="surrogateescape"), set())
    yield from complexity_findings(path, "JAVA_COMPLEXITY", old.methods, java.methods, added)
    yield from findings
    yield from record_layout(java)
    yield from java_line_findings(java)


def irrefutable(pattern: ast.pattern) -> bool:
    if isinstance(pattern, ast.MatchAs):
        return pattern.pattern is None or irrefutable(pattern.pattern)
    return isinstance(pattern, ast.MatchOr) and any(map(irrefutable, pattern.patterns))


def match_complexity(node: ast.Match) -> int:
    last = node.cases[-1]
    count = len(node.cases) - (last.guard is None and irrefutable(last.pattern))
    return count + sum(python_branches(case.body) for case in node.cases)


def try_complexity(node: ast.Try | ast.TryStar) -> int:
    clauses = [node.body, node.orelse, node.finalbody, *(handler.body for handler in node.handlers)]
    return len(node.handlers) + bool(node.orelse) + sum(map(python_branches, clauses))


def statement_complexity(node: ast.stmt) -> int:
    # Ruff 将 if/elif、match 与 try/except 的分支计入 C901，不累计表达式。
    if isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.While)):
        return 1 + python_branches(node.body) + python_branches(node.orelse)
    if isinstance(node, FUNCTION):
        return 1 + python_branches(node.body)
    if isinstance(node, (ast.With, ast.AsyncWith, ast.ClassDef)):
        return python_branches(node.body)
    if isinstance(node, TRY):
        return try_complexity(node)
    if isinstance(node, ast.Match):
        return match_complexity(node)
    return 0


def python_branches(statements: list[ast.stmt]) -> int:
    return sum(map(statement_complexity, statements))


def python_waivers(source: bytes) -> set[int]:
    encoding, _ = tokenize.detect_encoding(io.BytesIO(source).readline)
    tokens = tokenize.generate_tokens(io.StringIO(source.decode(encoding)).readline)
    return {
        token.start[0] for token in tokens
        if token.type == tokenize.COMMENT and WAIVER_COMMENT.match(token.string[1:])
    }


def python_methods(node: ast.AST, waivers: set[int], owner: tuple = ()):
    if isinstance(node, FUNCTION):
        signature = ast.dump(node.args, include_attributes=False)
        owner = (*owner, (node.name, signature))
        yield Complexity(
            owner, node.name, node.lineno, node.body[0].lineno, node.end_lineno,
            1 + python_branches(node.body), node.lineno in waivers,
        )
    elif isinstance(node, ast.ClassDef):
        owner = (*owner, (node.name, None))
    for child in ast.iter_child_nodes(node):
        yield from python_methods(child, waivers, owner)


def python_findings(path: str, source: bytes, previous: bytes, added: set[int]):
    old = python_methods(ast.parse(previous, filename=path), set())
    new = python_methods(ast.parse(source, filename=path), python_waivers(source))
    yield from complexity_findings(path, "PY_COMPLEXITY", old, new, added)


VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}


class VueScripts(HTMLParser):
    """只保留 SFC 顶层内联 script 的内容及其原始行号。"""

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.stack: list[str] = []
        self.blocks: list[tuple[int, str]] = []
        self.script = False

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.script = not self.stack and (dict(attrs).get("type") or "").lower() in {
                "", "module", "text/javascript", "application/javascript", "text/typescript",
            }
        if tag not in VOID_TAGS:
            self.stack.append(tag)

    def handle_endtag(self, tag):
        if tag in self.stack:
            while self.stack.pop() != tag:
                pass
        if tag == "script":
            self.script = False

    def handle_data(self, data):
        if self.script:
            self.blocks.append((self.getpos()[0], data))


JS_LEX = re.compile(
    rf"{COMMENTS}|{QUOTED}|(?P<template>`)|(?P<slash>/=?)|"
    rf"{IDENTIFIER}|{NUMBER}|===|!==|==|!=|=>|\?\.|\?\?|&&|\|\||\+\+|--|\*\*|\s+|."
)
JS_REGEX = re.compile(r"/(?:\\[^\r\n]|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+/[a-zA-Z]*")
TEMPLATE_SPAN = re.compile(r"(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(`|\$\{)")
REGEX_PREFIX = {
    "(", "[", "{", ",", ";", ":", "=", "=>", "?", "??", "||", "&&", "!", "===", "!==",
    "==", "!=", "+", "-", "*", "/", "/=", "%", "&", "|", "^", "~", "<", ">", "return", "yield", "await",
    "throw", "case", "typeof", "void", "delete", "in", "of", "instanceof", "else", "do",
}
CONTROL_HEAD = {"if", "for", "while", "with", "switch", "catch"}


class JsLexer:
    def __init__(self, source: str, line: int):
        self.source = source
        self.line = line
        self.position = 0
        self.tokens: list[Token] = []

    def advance(self, match: re.Match, value: str = ""):
        if value:
            self.tokens.append(Token(value, self.line))
        self.position = match.end()
        self.line += match[0].count("\n")

    def template(self):
        while match := TEMPLATE_SPAN.match(self.source, self.position):
            self.advance(match, OPAQUE)
            if match[1] == "`":
                return
            self.code(interpolation=True)
        self.position = len(self.source)

    def lexeme(self, match: re.Match, regex_allowed: bool) -> str:
        kind = match.lastgroup
        if kind == "template":
            self.advance(match, OPAQUE)
            self.template()
            return OPAQUE
        if kind in {"line_comment", "block_comment"} or match[0].isspace():
            self.advance(match)
            return ""
        if kind == "slash" and regex_allowed:
            literal = JS_REGEX.match(self.source, self.position)
            if literal:
                self.advance(literal, OPAQUE)
                return OPAQUE
        value = OPAQUE if kind == "literal" else match[0]
        self.advance(match, value)
        return value

    def code(self, *, interpolation: bool = False):
        groups: list[tuple[str, bool]] = []
        previous = ""
        earlier = ""
        regex_allowed = True
        while match := JS_LEX.match(self.source, self.position):
            value = self.lexeme(match, regex_allowed)
            if not value:
                continue
            if value == "}" and interpolation and not groups:
                return
            regex_allowed = update_js_groups(groups, value, previous, earlier)
            earlier, previous = previous, value


def update_js_groups(groups: list[tuple[str, bool]], value: str, previous: str, earlier: str) -> bool:
    closes = {")": "(", "]": "[", "}": "{"}
    if value == "(":
        groups.append((value, previous in CONTROL_HEAD and earlier not in {".", "?."}))
    elif value == "{":
        groups.append((value, previous in {"", ";", ")", "else", "try", "finally", "do"}))
    elif value == "[":
        groups.append((value, False))
    elif value in closes and groups and groups[-1][0] == closes[value]:
        return groups.pop()[1]
    return value in REGEX_PREFIX


def frontend_blocks(path: str, source: str):
    if not path.endswith(".vue"):
        yield 1, source
        return
    parser = VueScripts()
    parser.feed(source)
    parser.close()
    yield from parser.blocks


STATUS_EXPRESSION_SUFFIX = {
    ".", "?.", "[", "(", "+", "-", "*", "**", "/", "%", "<", ">", "in", "instanceof",
}


def status_comparisons(tokens: list[Token]):
    for index, status in enumerate(tokens):
        if status.text not in {"status", "statusCode", "httpStatus"}:
            continue
        offset = index + 1
        if [token.text for token in tokens[offset:offset + 2]] == [".", "value"]:
            offset += 2
        if offset + 1 >= len(tokens):
            continue
        operator, code = tokens[offset:offset + 2]
        if operator.text not in {"==", "===", "!=", "!=="} or code.text not in HTTP_CODES:
            continue
        if offset + 2 < len(tokens) and tokens[offset + 2].text in STATUS_EXPRESSION_SUFFIX:
            continue
        yield status.line, code.line


def frontend_findings(path: str, source: str, added: set[int]):
    for line, block in frontend_blocks(path, source):
        lexer = JsLexer(block, line)
        lexer.code()
        for first, last in status_comparisons(lexer.tokens):
            affected = added.intersection(range(first, last + 1))
            if affected:
                yield Finding(path, min(affected), "FE_MAGIC_HTTP_STATUS", "复用 app/api 中的 HTTP 状态常量")


def python_app(path: str) -> bool:
    return path.startswith(f"{PYTHON}/app/") and path.endswith(".py") and "tests" not in path.split("/")


def source_findings(path: str, raw: bytes, previous: bytes, added: set[int]):
    source = raw.decode("utf-8", errors="surrogateescape")
    yield from path_findings(path, source, added)
    if JAVA_PATH.fullmatch(path):
        yield from java_findings(path, source, previous, added)
    if added and python_app(path):
        yield from python_findings(path, raw, previous, added)
    if FRONTEND_STATUS_PATH.fullmatch(path) and "tests" not in path.split("/"):
        yield from frontend_findings(path, source, added)


@dataclass
class Report:
    findings: list[Finding]
    audit_reasons: list[str]
    lint_paths: set[str]

    def scan(self, diff: Diff, change: Change):
        try:
            skips, audit = check_change(change, diff.base, diff.head, audit=True)
            self.audit_reasons.extend(audit)
            for skip in skips:
                location, message = skip.removeprefix(f"{change.new}:").split("：", 1)
                self.findings.append(Finding(change.new, int(location), "TEST_SKIP", message))
            if change.new:
                self.scan_source(diff, change)
        except SyntaxError as error:
            self.findings.append(Finding(change.new, error.lineno or 1, "SOURCE_SYNTAX", error.msg))

    def scan_source(self, diff: Diff, change: Change):
        raw, added = diff.source(change)
        path = change.new
        previous = diff.previous(change) if added and (JAVA_PATH.fullmatch(path) or python_app(path)) else b""
        self.findings.extend(source_findings(path, raw, previous, added))
        if lint_application(path):
            self.lint_paths.add(path)

    def collect(self, diff: Diff, changes: list[Change]):
        self.findings.extend(hygiene(diff))
        for change in changes:
            self.scan(diff, change)
        body_missing = not has_audit(os.environ.get("PR_BODY", ""))
        if self.audit_reasons and os.environ.get("EVENT") == "pull_request" and body_missing:
            self.findings.append(Finding(".", 0, "TEST_AUDIT", f"PR 正文须填写 ## {AUDIT_TITLE}"))


def lint_application(path: str) -> str:
    app = path.split("/", 1)[0]
    suffix = PurePosixPath(path).suffix
    if app == PYTHON and suffix == ".py":
        return app
    if app == FRONTEND and suffix in FRONTEND_EXTENSIONS:
        return app
    return ""


def invoke_linter(application: str, command: list[str], paths: list[str]):
    executable = shutil.which(command[0])
    if executable is None:
        raise FileNotFoundError(command[0])
    relative = [path.split("/", 1)[1] for path in paths]
    return subprocess.run(
        [executable, *command[1:], "--", *relative], cwd=application, capture_output=True,
        text=True, encoding="utf-8", errors="replace", check=False,
    )


def lint(application: str, command: list[str], paths: list[str], rule: str):
    if paths:
        result = invoke_linter(application, command, paths)
        if result.returncode:
            message = (result.stdout + result.stderr).strip()
            yield Finding(application, 0, rule, message or f"{command[0]} 退出码 {result.returncode}")


def run_linters(paths: set[str]):
    python_files = sorted(path for path in paths if lint_application(path) == PYTHON)
    frontend_files = sorted(path for path in paths if lint_application(path) == FRONTEND)
    yield from lint(PYTHON, ["uv", "run", "--locked", "ruff", "check"], python_files, "RUFF")
    eslint = ["pnpm", "exec", "eslint", "--max-warnings=0"]
    yield from lint(FRONTEND, eslint, frontend_files, "ESLINT")


def frontend_app(path: str) -> bool:
    return path.startswith(f"{FRONTEND}/app/") and PurePosixPath(path).suffix in FRONTEND_APP_EXTENSIONS


def eslint_json(path: str, source: bytes) -> list[dict]:
    pnpm = shutil.which("pnpm")
    if pnpm is None:
        raise FileNotFoundError("pnpm")
    relative = path.split("/", 1)[1]
    result = subprocess.run(
        [pnpm, "exec", "eslint", "--stdin", "--stdin-filename", relative, "--format", "json",
         "--no-warn-ignored", "--no-inline-config", "--config", str(FRONTEND_COMPLEXITY_CONFIG),
         "--rule", f'complexity: ["error", {LIMIT}]'],
        cwd=FRONTEND, input=source, capture_output=True, check=False,
    )
    if result.returncode not in {0, 1}:
        raise ValueError(result.stderr.decode("utf-8", errors="replace").strip() or "ESLint 执行失败")
    return json.loads(result.stdout)[0]["messages"]


def eslint_methods(messages: list[dict]):
    # 以源码顺序给同名函数编号，即使中间的函数没有超过阈值。
    ordinals: Counter[str] = Counter()
    above = set()
    for item in messages:
        if item.get("ruleId") == "complexity":
            name, score = ESLINT_COMPLEXITY.fullmatch(item["message"]).groups()
            above.add((item["line"], item["column"], name, int(score)))
    for item in messages:
        if item.get("ruleId") != ESLINT_BODY:
            continue
        body = json.loads(item["message"])
        name, score = body["name"], body["score"]
        ordinals[name] += 1
        key = (item["line"], item["column"], name, score)
        above.discard(key)
        yield Complexity(
            (name, ordinals[name]), name, item["line"], body["first"], body["last"], score, body["waived"],
        )
    if above:
        raise ValueError("ESLint 圈复杂度诊断缺少函数体位置")


def frontend_methods(path: str, source: bytes):
    messages = eslint_json(path, source)
    for item in messages:
        if item.get("fatal"):
            raise ValueError(item["message"])
    return list(eslint_methods(messages))


def frontend_diff(diff: Diff, change: Change) -> tuple[bytes, list[tuple[range, range]]]:
    old_blob, new_blob = diff.blobs(change)
    source = git("show", new_blob)
    if not old_blob:
        return source, [(range(0), range(1, len(source.splitlines()) + 1))]
    patch = git(
        "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text",
        "--unified=0", "--inter-hunk-context=0", old_blob, new_blob,
    )
    return source, [
        (line_range(old_line, old_count or None), line_range(new_line, new_count or None))
        for old_line, old_count, new_line, new_count in HUNK.findall(patch)
    ]


def unchanged_lines(hunks: list[tuple[range, range]], last: int) -> dict[int, int]:
    old_start = head_start = 1
    mapped = {}
    for old, head in hunks:
        # Git 的零长度范围定位到改动前一行。
        head_end = head.start + (not head)
        mapped.update(zip(range(head_start, head_end), range(old_start, old_start + head_end - head_start)))
        old_start, head_start = old.stop + (not old), head.stop + (not head)
    mapped.update(zip(range(head_start, last + 1), range(old_start, old_start + last - head_start + 1)))
    return mapped


def span_overlap(method: Complexity, lines: range) -> int:
    return max(0, min(method.last + 1, lines.stop) - max(method.line, lines.start))


def replacement_overlap(old: Complexity, head: Complexity, hunks: list[tuple[range, range]]) -> int:
    return max((
        span_overlap(old, old_lines)
        for old_lines, head_lines in hunks
        if old_lines and head.line in head_lines and head.last in head_lines
    ), default=0)


def pairing_candidates(old: list[Complexity], head: list[Complexity], hunks: list[tuple[range, range]]):
    mapped = unchanged_lines(hunks, max(method.last for method in head))
    for index, method in enumerate(head):
        lines = [mapped[line] for line in range(method.line, method.last + 1) if line in mapped]
        for previous, baseline in enumerate(old):
            if method.name != baseline.name:
                continue
            overlap = sum(baseline.line <= line <= baseline.last for line in lines)
            width = (baseline.last - baseline.line, method.last - method.line)
            if overlap:
                yield (0, -overlap, *width, index, previous)
            elif overlap := replacement_overlap(baseline, method, hunks):
                yield (1, -overlap, *width, index, previous)
            elif "'" in method.name and method.identity == baseline.identity:
                yield (2, 0, *width, index, previous)


def frontend_baseline(old: list[Complexity], head: list[Complexity], hunks: list[tuple[range, range]]):
    # 先处理未改动行的证据，再使用替换 hunk，最后匹配移动后的具名函数。
    matched_head = set()
    matched_old = set()
    for *_, index, previous in sorted(pairing_candidates(old, head, hunks)):
        if index in matched_head or previous in matched_old:
            continue
        matched_head.add(index)
        matched_old.add(previous)
        yield replace(old[previous], identity=head[index].identity)


def frontend_complexity(diff: Diff, changes: list[Change]):
    for change in changes:
        if not frontend_app(change.new):
            continue
        source, hunks = frontend_diff(diff, change)
        if any(head for _, head in hunks):
            yield from frontend_complexity_file(diff, change, source, hunks)


def frontend_complexity_file(diff: Diff, change: Change, source: bytes, hunks: list[tuple[range, range]]):
    try:
        head = frontend_methods(change.new, source)
        if not any(method.score > LIMIT for method in head):
            return
        base_path = change.old if frontend_app(change.old) else change.new
        old = frontend_methods(base_path, diff.previous(change)) if change.old else []
        added = {line for _, lines in hunks for line in lines}
        baseline = frontend_baseline(old, head, hunks) if old else []
        yield from complexity_findings(change.new, "FE_COMPLEXITY", baseline, head, added)
    except (ValueError, IndexError, KeyError, AttributeError) as error:
        yield Finding(change.new, 0, "ESLINT", str(error))


def lint_report(report: Report, diff: Diff):
    paths = sorted(report.lint_paths)
    if not paths:
        return
    # ESLint/Ruff 读取工作区配置与文件。防止在历史范围或部分暂存上误用当前文件。
    revision = (diff.head,) if diff.head else ()
    if git("diff", "--name-only", *revision, "--", *paths):
        report.findings.append(Finding(
            ".", 0, "LINT_SNAPSHOT", "待检查文件与工作区不同，请检出对应版本、使用 --working-tree 或 --skip-linters",
        ))
        return
    try:
        report.findings.extend(run_linters(report.lint_paths))
    except FileNotFoundError as error:
        report.findings.append(Finding(".", 0, "LINTER_UNAVAILABLE", f"找不到 lint 命令 {error}"))


def default_base() -> str:
    origin = subprocess.run(
        ["git", "show-ref", "--verify", "--quiet", "refs/remotes/origin/dev"], check=False,
    )
    return "origin/dev" if origin.returncode == 0 else "dev"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", nargs="?")
    parser.add_argument("head", nargs="?")
    parser.add_argument("--base", dest="base_option")
    parser.add_argument("--head", dest="head_option")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--staged", action="store_true", help="检查 HEAD 与暂存区的差异")
    modes.add_argument("--working-tree", action="store_true", help="检查基线与当前已跟踪文件的差异")
    parser.add_argument("--skip-linters", action="store_true", help="仅运行 Git 与 Python 标准库检查")
    parser.add_argument("--frontend-complexity-only", action="store_true", help="只运行前端圈复杂度棘轮")
    parser.add_argument("--json", action="store_true", help="输出 JSON 报告")
    args = parser.parse_args()
    if args.staged and any((args.base, args.head, args.base_option, args.head_option)):
        parser.error("--staged 固定比较 HEAD 与暂存区")
    if args.working_tree and (args.head or args.head_option):
        parser.error("--working-tree 使用当前工作区作为 head")
    if args.frontend_complexity_only and args.skip_linters:
        parser.error("--frontend-complexity-only 需要 ESLint")
    return args


def print_report(report: Report, *, json_output: bool):
    findings = sorted(set(report.findings))
    if json_output:
        print(json.dumps({
            "findings": [asdict(finding) for finding in findings],
            "audit_reasons": report.audit_reasons,
        }))
        return
    for finding in findings:
        print(f"{finding.path}:{finding.line} [{finding.rule}] {finding.message}")
    if report.audit_reasons:
        print(f"PR 正文审计提示 ## {AUDIT_TITLE}")
        for reason in report.audit_reasons:
            print(f"  - {reason}")
    if not findings:
        print("Pre-PR gate PASS")


def check(diff: Diff, report: Report, args: argparse.Namespace):
    changes = list(diff.changes())
    if args.frontend_complexity_only:
        report.findings.extend(frontend_complexity(diff, changes))
        return
    report.collect(diff, changes)
    if not args.skip_linters and not report.findings:
        lint_report(report, diff)
        report.findings.extend(frontend_complexity(diff, changes))


def main() -> int:
    args = parse_args()
    report = Report([], [], set())
    try:
        os.chdir(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\r\n")))
        base = "HEAD" if args.staged else (args.base_option or args.base or default_base())
        if args.working_tree:
            with working_tree(base) as diff:
                check(diff, report, args)
        else:
            head = "" if args.staged else (args.head_option or args.head or "HEAD")
            check(Diff(base, head), report, args)
    except (OSError, subprocess.CalledProcessError) as error:
        report.findings.append(Finding(".", 0, "GATE_ERROR", str(error)))
    print_report(report, json_output=args.json)
    return int(bool(report.findings))


if __name__ == "__main__":
    sys.exit(main())
