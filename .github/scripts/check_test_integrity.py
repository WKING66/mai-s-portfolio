"""拦截新增的无条件跳跑标记，并要求 PR 说明测试删减与受保护文件变更。"""

from __future__ import annotations

import argparse
import ast
import os
import re
from collections.abc import Iterator
from dataclasses import dataclass

from classify_pr import C_LIKE, PR_GATE, git

GUARD = ".github/scripts/check_test_integrity.py"
EXCLUDED = {GUARD, ".github/scripts/test_check_test_integrity.py"}
PROTECTED_FILES = {GUARD, PR_GATE}
PROTECTED_DIRS = ("resources/contracts/", "docs/acceptance/")
TEST_PATHS = {
    "java": re.compile(r"mai-portfolio-backend/(?:[^/]+/)*src/test/.+\.java"),
    "python": re.compile(r"(?:mai-portfolio-ai-server/tests/.+|\.github/scripts/test_[^/]*)\.py"),
    "frontend": re.compile(r"mai-portfolio-frontend/tests/.+\.(?:ts|tsx|js|mjs|cjs)"),
}
JAVA_SKIP = re.compile(r"@\s*(?:[\w$]+\s*\.\s*)*(?P<rule>Disabled|Ignore)(?![\w$])")
JAVA_TEST = re.compile(r"@\s*(?:[\w$]+\s*\.\s*)*(?:Test|ParameterizedTest|RepeatedTest)(?![\w$])")
JS_TEST_MODIFIERS = r"(?:\s*\.\s*(?:each|concurrent))*"
JS_INVOCATION = r"\s*[(\x60]"
JS_SKIP = re.compile(
    rf"(?<![\w$.])(?P<rule>(?:it|test|describe){JS_TEST_MODIFIERS}"
    rf"\s*\.\s*(?:skip|only){JS_TEST_MODIFIERS}|xit|xdescribe){JS_INVOCATION}"
)
JS_TEST = re.compile(rf"(?<![\w$.])(?:it|test){JS_TEST_MODIFIERS}{JS_INVOCATION}")
JS_TEMPLATE = r"(?P<template>\x60(?:\\.|[^\x60\\])*\x60)"
SOURCE_TOKENS = re.compile(JS_TEMPLATE + "|" + C_LIKE.pattern, re.DOTALL)
PYTHON_SKIP_CALLS = {"pytest.skip", "unittest.skip"}
HUNK = re.compile(rb"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", re.MULTILINE)
AUDIT_TITLE = "删测与验收变更审计"
H2 = re.compile(r"^ {0,3}##[ \t]+(.*)$", re.MULTILINE)
MARKDOWN_IGNORED = re.compile(
    r"<!--.*?(?:-->|\Z)"
    r"|^ {0,3}(?P<fence>(?P<marker>[\x60~])(?P=marker){2,})[^\n]*\n"
    r".*?(?:^ {0,3}(?P=fence)(?P=marker)*[ \t]*(?=\n|\Z)|\Z)",
    re.MULTILINE | re.DOTALL,
)


@dataclass(frozen=True)
class Change:
    """Git 中的单个文件变更，保留重命名前后的路径。"""

    old: str
    new: str


def changed_paths(base: str, head: str) -> Iterator[Change]:
    """读取 NUL 分隔的 Git 状态，保留空格、制表符等路径字符。"""
    raw = git("diff", "--name-status", "--find-renames", "-z", base, head, "--")
    fields = iter(raw.decode("utf-8", errors="surrogateescape").split("\0")[:-1])
    for status in fields:
        path = next(fields)
        if status.startswith("R"):
            yield Change(path, next(fields))
        else:
            yield Change("" if status == "A" else path, "" if status == "D" else path)


def line_range(start: bytes, count: bytes | None) -> range:
    """转换 Git hunk 的行范围，省略计数时表示一行。"""
    first = int(start)
    return range(first, first + (int(count) if count is not None else 1))


def changed_lines(old_blob: str, new_blob: str, source: bytes) -> tuple[set[int], set[int]]:
    """比较两侧 blob，零上下文 hunk 只包含实际增删的行。"""
    if not old_blob:
        return set(), set(range(1, len(source.splitlines()) + 1))
    patch = git(
        "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text",
        "--unified=0", "--inter-hunk-context=0", old_blob, new_blob,
    )
    removed: set[int] = set()
    added: set[int] = set()
    for old_start, old_count, new_start, new_count in HUNK.findall(patch):
        removed.update(line_range(old_start, old_count or None))
        added.update(line_range(new_start, new_count or None))
    return removed, added


def test_language(path: str) -> str:
    """识别受守卫覆盖的测试文件，空字符串表示范围外的路径。"""
    return next((language for language, pattern in TEST_PATHS.items() if pattern.fullmatch(path)), "")


def mask_token(token: re.Match[str]) -> str:
    """遮蔽注释和字符串内容，保留行号与标签模板调用的起始反引号。"""
    if token.lastgroup == "ambiguous":
        return token.group()
    blank = re.sub(r"[^\n]", " ", token.group())
    if token.lastgroup == "comment":
        return blank
    delimiter = "\x60" if token.lastgroup == "template" else "\0"
    return delimiter + blank[1:]


def changed_matches(
    code: str, pattern: re.Pattern[str], lines: set[int]
) -> Iterator[tuple[int, re.Match[str]]]:
    """仅返回命中标记中含有新增或删除代码的行，支持跨行标记。"""
    for match in pattern.finditer(code):
        first = code.count("\n", 0, match.start()) + 1
        for line, part in enumerate(match.group().split("\n"), first):
            if line in lines and part.strip():
                yield line, match
                break


def constant_truth(test: ast.expr) -> bool | None:
    """求字面量条件及其取反的真值，其他条件留给运行时判断。"""
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        truth = constant_truth(test.operand)
        return None if truth is None else not truth
    try:
        return bool(ast.literal_eval(test))
    except (TypeError, ValueError):
        return None


def conditional_python_calls(nodes: list[ast.AST]) -> set[ast.Call]:
    """只豁免分支体内的跳过调用，条件表达式本身仍会在判断前执行。"""
    guarded = set()
    for node in nodes:
        if isinstance(node, ast.If):
            yes, no = node.body, node.orelse
        elif isinstance(node, ast.IfExp):
            yes, no = [node.body], [node.orelse]
        else:
            continue
        # 字面量条件只豁免不可达的一侧，不能给必经分支的 skip 提供豁免。
        truth = constant_truth(node.test)
        branches = (yes if truth is not True else []) + (no if truth is not False else [])
        guarded.update(
            child for branch in branches for child in ast.walk(branch) if isinstance(child, ast.Call)
        )
    return guarded


def unittest_skip_decorators(nodes: list[ast.AST]) -> Iterator[tuple[ast.expr, str]]:
    """识别 unittest 跳过装饰器，即使定义本身位于条件分支中。"""
    for node in nodes:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for decorator in node.decorator_list:
                target = decorator.func if isinstance(decorator, ast.Call) else decorator
                if ast.unparse(target) == "unittest.skip":
                    yield target, "unittest.skip"


def python_skip_expressions(nodes: list[ast.AST]) -> Iterator[tuple[ast.expr, str]]:
    """识别 pytest 无条件标记的引用和调用，以及无条件执行的运行时跳过。"""
    guarded = conditional_python_calls(nodes)
    for node in nodes:
        if (
            isinstance(node, ast.Attribute)
            and node.attr == "skip"
            and isinstance(node.ctx, ast.Load)
            and ast.unparse(node) == "pytest.mark.skip"
        ):
            # 标记调用的函数也是属性引用，统一在这里报告一次。
            yield node, "pytest.mark.skip"
        elif (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "skip"
            and node not in guarded
        ):
            name = ast.unparse(node.func)
            if name in PYTHON_SKIP_CALLS:
                yield node.func, name


def python_markers(source: bytes, path: str, lines: set[int]) -> tuple[int, list[tuple[int, str]]]:
    """用 AST 统计测试定义和跳跑标记，允许 skipif 与运行时条件分支。"""
    nodes = list(ast.walk(ast.parse(source, filename=path)))
    count = sum(
        isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and node.name.startswith("test_")
        and node.lineno in lines
        for node in nodes
    )
    skips = list(python_skip_expressions(nodes))
    skips.extend(unittest_skip_decorators(nodes))
    findings = set()
    source_lines = source.splitlines()
    for target, name in skips:
        for line in range(target.lineno, target.end_lineno + 1):
            if line in lines and source_lines[line - 1].split(b"#", 1)[0].strip():
                findings.add((line, name))
                break
    return count, sorted(findings)


def test_markers(
    source: bytes, path: str, language: str, lines: set[int]
) -> tuple[int, list[tuple[int, str]]]:
    """返回指定行中的用例数和硬拦截标记，跳过其他行上的既有标记。"""
    if not lines:
        return 0, []
    if language == "python":
        return python_markers(source, path, lines)
    code = SOURCE_TOKENS.sub(mask_token, source.decode("utf-8"))
    test_pattern, skip_pattern = (JAVA_TEST, JAVA_SKIP) if language == "java" else (JS_TEST, JS_SKIP)
    count = sum(1 for _ in changed_matches(code, test_pattern, lines))
    findings = [
        (line, re.sub(r"\s+", "", match["rule"]))
        for line, match in changed_matches(code, skip_pattern, lines)
    ]
    return count, findings


def audit_reasons(change: Change, old_language: str, new_language: str) -> list[str]:
    """说明测试文件删除与受保护路径变更，重命名同时检查两侧路径。"""
    reasons = [
        f"{path}：受保护路径变更"
        for path in dict.fromkeys((change.old, change.new))
        if path in PROTECTED_FILES or path.startswith(PROTECTED_DIRS)
    ]
    if old_language and not new_language:
        reasons.append(f"{change.old}：删除测试文件或移出测试目录")
    return reasons


def check_change(change: Change, base: str, head: str, audit: bool) -> tuple[list[str], list[str]]:
    """扫描新版本的新增行，并在 PR 上核对旧版本中被删除的用例。"""
    old_language = test_language(change.old)
    new_language = test_language(change.new)
    reasons = audit_reasons(change, old_language, new_language) if audit else []
    if not new_language or change.new in EXCLUDED:
        return [], reasons

    old_blob = f"{base}:{change.old}" if old_language else ""
    new_blob = f"{head}:{change.new}"
    source = git("show", new_blob)
    removed, added = changed_lines(old_blob, new_blob, source)
    new_count, skips = test_markers(source, change.new, new_language, added)
    if audit and removed and change.old not in EXCLUDED:
        old_count, _ = test_markers(git("show", old_blob), change.old, old_language, removed)
        if old_count > new_count:
            reasons.append(f"{change.new}：测试用例净减少 {old_count - new_count} 个")
    return [f"{change.new}:{line}：新增无条件跳跑标记 {rule}" for line, rule in skips], reasons


def has_audit(body: str) -> bool:
    """读取显式二级审计小节，忽略注释、代码围栏和空列表占位符。"""
    visible = MARKDOWN_IGNORED.sub(
        lambda match: "\n" * match.group().count("\n"), body.replace("\r\n", "\n")
    )
    sections = H2.split(visible)
    return any(
        re.sub(r"[ \t]+#+[ \t]*$", "", title).strip() == AUDIT_TITLE
        and re.search(r"[^\s*-]", content)
        for title, content in zip(sections[1::2], sections[2::2])
    )


def main() -> int:
    """执行 Git 守卫，任何硬拦截或缺失 PR 审计说明均以非零状态退出。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base")
    parser.add_argument("head")
    args = parser.parse_args()
    audit = os.environ.get("EVENT") == "pull_request"
    violations: list[str] = []
    reasons: list[str] = []
    for change in changed_paths(args.base, args.head):
        skips, required = check_change(change, args.base, args.head, audit)
        violations.extend(skips)
        reasons.extend(required)
    for violation in violations:
        print(violation)
    missing_audit = bool(reasons) and not has_audit(os.environ.get("PR_BODY", ""))
    if missing_audit:
        print(f"请在 PR 正文添加「## {AUDIT_TITLE}」并填写实际变更原因：")
        for reason in reasons:
            print(f"  - {reason}")
    return int(bool(violations) or missing_audit)


if __name__ == "__main__":
    raise SystemExit(main())
