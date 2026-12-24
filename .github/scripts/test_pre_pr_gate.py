"""通过真实 Git 差异验证 Pre-PR 门禁的拦截范围和输出。"""

import json
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

from pre_pr_gate import Diff, frontend_complexity
from test_classify_pr import GitScriptTest

SCRIPT = Path(__file__).with_name("pre_pr_gate.py").resolve()
BACKEND = "mai-portfolio-backend/example/src/main/java"
JAVA = f"{BACKEND}/Example.java"
CONTROLLER = f"{BACKEND}/controller/ExampleController.java"
PYTHON = "mai-portfolio-ai-server/app/example.py"
FRONTEND = "mai-portfolio-frontend/app"
HIGH_JAVA = "if (a && b || c) { if (d && e || f) { while (g && h) { run(); } } }"
HIGH_PYTHON = "".join(f"    if value == {index}:\n        return {index}\n" for index in range(8))


def java_function(name, decisions, parameter="int value", comment=""):
    branches = "".join(f"        if (value == {index}) {{ run(); }}\n" for index in range(decisions))
    suffix = f" {comment}" if comment else ""
    return f"    void {name}({parameter}) {{{suffix}\n{branches}        run();\n    }}\n"


def python_function(name, decisions, parameter="value"):
    branches = "".join(f"    if value == {index}:\n        return {index}\n" for index in range(decisions))
    return f"def {name}({parameter}):\n{branches}    return 0\n"


def eslint_function(name, score, line, end, *, waived=False):
    reports = [{
        "ruleId": "pre-pr/body-locations", "line": line, "column": 1,
        "message": json.dumps({
            "name": name, "score": score, "first": line, "last": end, "waived": waived,
        }),
    }]
    if score > 8:
        reports.append({
            "ruleId": "complexity", "line": line, "column": 1,
            "message": f"{name} has a complexity of {score}. Maximum allowed is 8.",
        })
    return reports


class PrePrGateTest(GitScriptTest):
    def setUp(self):
        super().setUp()
        self.base = self.commit()
        self.git("branch", "dev")

    def write(self, path, content):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content.encode("utf-8"))
        return target

    def gate(self, *args, expected=(), event="push", body="", skip_linters=True):
        options = ["--skip-linters"] if skip_linters else []
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--json", *options, *args],
            cwd=self.repo,
            env={**os.environ, "PYTHONIOENCODING": "utf-8", "EVENT": event, "PR_BODY": body},
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(result.returncode, int(bool(expected)), result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(sorted(item["rule"] for item in report["findings"]), sorted(expected), report)
        return report

    def test_default_base_prefers_origin_dev(self):
        self.write("brain/note.md", "private\n")
        head = self.commit()
        self.git("update-ref", "refs/remotes/origin/dev", head)
        self.gate()
        self.gate("--base", "dev", "--head", "HEAD", expected=["SECRET_PATH"])

    def test_staged_and_working_tree_use_the_selected_git_snapshot(self):
        self.write("docs/note.md", "text with trailing whitespace \n")
        self.git("add", "--", "docs/note.md")
        self.write("docs/note.md", "clean\n")
        self.write(".env", "untracked\n")
        staged_blob = self.git("rev-parse", ":docs/note.md")
        finding, = self.gate("--staged", expected=["DIFF_CHECK"])["findings"]
        self.assertEqual((finding["path"], finding["line"]), ("docs/note.md", 1))
        self.gate("--working-tree")
        self.assertEqual(self.git("rev-parse", ":docs/note.md"), staged_blob)
        self.gate()

    def test_staged_skip_uses_index_and_working_tree_checks_unstaged_tests(self):
        path = "mai-portfolio-frontend/tests/unit/widget.test.ts"
        self.write(path, "test.skip('widget', () => {})\n")
        self.git("add", "--", path)
        self.write(path, "test.only('widget', () => {})\n")
        staged, = self.gate("--staged", expected=["TEST_SKIP"])["findings"]
        working, = self.gate("--working-tree", expected=["TEST_SKIP"])["findings"]
        self.assertIn("test.skip", staged["message"])
        self.assertIn("test.only", working["message"])

    def test_private_paths_and_safe_templates(self):
        forbidden = (
            "brain/notes.md", "private/local.txt", ".agents/guide.md", "CLAUDE.local.md",
            "nested/HANDOFF.md", "eval/.owner-session", ".env", "nested/.env.production",
        )
        for path in (*forbidden, ".env.example", "nested/.env.staging.example", ".envrc", "brainstorm.md"):
            self.write(path, "placeholder\n")
        self.git("add", "-f", "--", *forbidden)
        self.commit()
        report = self.gate(expected=["SECRET_PATH"] * len(forbidden))
        self.assertEqual({item["path"] for item in report["findings"]}, set(forbidden))

    def test_secret_literals_are_redacted_and_legacy_lines_are_ignored(self):
        path = "docs/fixture.md"
        legacy = "ghp_" + "X" * 24
        secrets = ["-----BEGIN OPENSSH PRIVATE KEY-----", "AKIA" + "A" * 16, "sk-proj-" + "x_-" * 9]
        self.write(path, legacy + "\n")
        base = self.commit()
        self.write(path, "\n".join([legacy, *secrets, "ghp_short", ""]))
        self.write(".github/scripts/test_pre_pr_gate.py", f"FIXTURE = {legacy!r}\n")
        self.commit()
        report = self.gate(base, "HEAD", expected=["SECRET_LITERAL"] * 3)
        self.assertEqual([item["line"] for item in report["findings"]], [2, 3, 4])
        for value in (legacy, *secrets):
            self.assertNotIn(value, json.dumps(report))

    def test_diff_hygiene_never_echoes_added_source(self):
        secret = "ghp_" + "X" * 24
        self.write("docs/note.md", f"{secret}:21: trailing whitespace \n")
        self.commit()
        report = self.gate(expected=["DIFF_CHECK", "SECRET_LITERAL"])
        self.assertNotIn(secret, json.dumps(report))

    def test_forbidden_rename_and_deleting_legacy_private_file(self):
        self.write("note.txt", "text\n")
        self.write("private/old.txt", "old\n")
        base = self.commit()
        self.git("mv", "note.txt", "HANDOFF.md")
        self.git("rm", "--", "private/old.txt")
        self.commit()
        finding, = self.gate(base, "HEAD", expected=["SECRET_PATH"])["findings"]
        self.assertEqual(finding["path"], "HANDOFF.md")

    def test_test_skip_and_pr_audit(self):
        self.write("mai-portfolio-ai-server/tests/test_widget.py", "def test_old():\n    pass\n")
        base = self.commit()
        self.write("mai-portfolio-ai-server/tests/test_widget.py", 'pytestmark = pytest.mark.skip\n')
        self.write(f"{BACKEND.replace('main', 'test')}/WidgetTest.java", "@Disabled class WidgetTest {}\n")
        self.write("docs/acceptance/widget.md", "行为\n")
        self.commit()
        report = self.gate(base, "HEAD", expected=["TEST_SKIP", "TEST_SKIP"])
        self.assertEqual(len(report["audit_reasons"]), 2)
        self.gate(base, "HEAD", event="pull_request", expected=["TEST_AUDIT", "TEST_SKIP", "TEST_SKIP"])
        self.gate(
            base, "HEAD", event="pull_request", body="## 删测与验收变更审计\n\n说明。\n",
            expected=["TEST_SKIP", "TEST_SKIP"],
        )

    def test_java_complexity_and_untouched_legacy_method(self):
        legacy = f"    void legacy() {{ {HIGH_JAVA} }}\n"
        self.write(JAVA, f"class Example {{\n{legacy}}}\n")
        base = self.commit()
        self.write(JAVA, f"class Example {{\n{legacy}    void low() {{ run(); }}\n}}\n")
        self.commit()
        self.gate(base)
        constructor = f"    Example() {{ {HIGH_JAVA} }}\n"
        self.write(JAVA, f"class Example {{\n{legacy}{constructor}}}\n")
        self.write(
            f"{BACKEND}/Compact.java",
            f"record Compact(int id) {{\n    Compact {{ {HIGH_JAVA} }}\n}}\n",
        )
        self.commit()
        report = self.gate(base, expected=["JAVA_COMPLEXITY", "JAVA_COMPLEXITY"])
        self.assertEqual({item["line"] for item in report["findings"]}, {2, 3})

    def test_java_generic_wildcards_controls_and_comments_are_not_branches(self):
        source = f'''class Example {{
    static {{ {HIGH_JAVA} }}
    void allowed() {{ // pr-gate: allow-complexity 跨协议映射按同一表维护
        {HIGH_JAVA}
    }}
    void generics(Map<?, ?> a, List<? extends Foo> b) {{
        List<?> c = List.of();
        List<? super Foo> d = List.of();
        List<@Nullable ?> e = List.of();
        String words = "if while catch case ? && || .stream().map().toList()";
        String text = """
\tvar x = new Example<>();
\tif while catch case ? && || .stream().map().toList()
\t""";
        char mark = '?';
\t    // if while catch case ? && ||
        /* var x = null; if while catch case ? && || .stream().map().toList() */
        if (p) {{}} else {{}}
        for (;;) {{ break; }}
        do {{}} while (true);
        switch (value) {{ case 1 -> run(); default -> run(); }}
        try {{ run(); }} catch (Exception error) {{}}
        var okay = new ArrayList<String>();
        list.stream()
            .map(value -> value.trim())
            .toList();
    }}
}}
'''
        self.write(JAVA, source)
        self.commit()
        self.gate()

    def test_java_counts_ternary_and_ignores_waiver_in_strings(self):
        source = """class Example {
    Object lookup() {
        if (a && b || c) {}
        if (d && e || f) {}
        Object result = test ? yes : no;
        String text = "// pr-gate: allow-complexity";
        return check ? result : other;
    }
}
"""
        self.write(JAVA, source)
        self.commit()
        finding, = self.gate(expected=["JAVA_COMPLEXITY"])["findings"]
        self.assertIn("0 → 9", finding["message"])

    def test_enum_constant_bodies_are_member_scopes(self):
        self.write(JAVA, f"""enum Example {{
    ITEM(0) {{
        void actualMethod() {{ {HIGH_JAVA} }}
    }};
    Example(int index) {{}}
}}
""")
        self.commit()
        finding, = self.gate(expected=["JAVA_COMPLEXITY"])["findings"]
        self.assertEqual(finding["line"], 3)
        self.assertIn("actualMethod", finding["message"])

    def test_java_style_uses_real_tokens(self):
        self.write(JAVA, """class Example {
    void style() {
\t    list.stream().map(value -> normalize(value)).toList();
        foo(list.stream(), other.map().toList());
        var x = new java.util.ArrayList<>();
        var y = null;
    }
}
""")
        self.commit()
        report = self.gate(expected=["JAVA_STREAM_ONELINER", "JAVA_VAR_DIAMOND", "JAVA_VAR_DIAMOND", "JAVA_TAB"])
        self.assertEqual({(item["line"], item["rule"]) for item in report["findings"]}, {
            (3, "JAVA_STREAM_ONELINER"), (3, "JAVA_TAB"), (5, "JAVA_VAR_DIAMOND"), (6, "JAVA_VAR_DIAMOND"),
        })

    def test_java_crlf_checks_the_selected_blob(self):
        self.git("config", "core.whitespace", "cr-at-eol")
        self.write(JAVA, "").write_bytes(b"class Example {}\r\n")
        self.commit()
        self.gate(expected=["JAVA_CRLF"])

    def test_record_layout_handles_generic_annotated_and_commented_components(self):
        self.write(JAVA, '''record Example<T>(
    @ExampleAnnotation(values = {"one", "two"})
    Map<String, List<? extends T>> values,
    // 直接说明下一个组件
    int count
) {}
record IdRequest(Long id) {}
record Bad(@NotNull String title, String body) {}
record Adjacent(
    String first,
    String second
) {}
''')
        self.commit()
        report = self.gate(expected=["JAVA_RECORD_LAYOUT"] * 3)
        self.assertEqual([item["line"] for item in report["findings"]], [8, 8, 11])

    def test_controller_mapping_requires_operation_on_the_same_method(self):
        self.write(CONTROLLER, '''@RequestMapping("/base")
abstract class ExampleController {
    @GetMapping("/good")
    @io.swagger.v3.oas.annotations.Operation(summary = "good")
    String good() { return "good"; }

    /* @Operation does not document the next endpoint */
    @PostMapping(path = "/write")
    @ResponseStatus(HttpStatus.OK)
    void write() {}

    @RequestMapping("/legacy")
    abstract void handle();
}
''')
        self.commit()
        report = self.gate(expected=["JAVA_CONTROLLER_OPERATION", "JAVA_CONTROLLER_OPERATION"])
        self.assertEqual([item["line"] for item in report["findings"]], [8, 12])

    def test_python_complexity_matches_ruff_statement_counting(self):
        self.write(PYTHON, f'''
def high(value):
{HIGH_PYTHON}
async def lower(value):
    if value and value.name or value.kind:
        output = [item for item in value if item] if value else []
    else:
        output = []
    async for item in value:
        if item:
            continue
    try:
        work()
    except ValueError:
        retry()
    else:
        finish()
    match value:
        case 1 if value:
            work()
        case remaining:
            keep(remaining)
    return output

def waived(value):  # pr-gate: allow-complexity 固定协议分支表
{HIGH_PYTHON}''')
        self.commit()
        finding, = self.gate(expected=["PY_COMPLEXITY"])["findings"]
        self.assertEqual(finding["line"], 2)
        self.assertIn("0 → 9", finding["message"])

    def test_java_ratchet_matches_qualified_methods_and_parameter_types(self):
        before = "".join(java_function(name, 11) for name in ("kept", "raised", "lowered", "original"))
        before += java_function("overload", 11) + java_function("overload", 0, "long value")
        self.write(JAVA, "class Example {\n" + before + "}\n")
        base = self.commit()
        after = "".join(
            java_function(name, decisions).replace("        run();\n    }", "        finish();\n    }")
            for name, decisions in (("kept", 11), ("raised", 12), ("lowered", 8), ("renamed", 8))
        )
        after += java_function("overload", 11) + java_function("overload", 8, "long value")
        after += java_function("waived", 8, comment="// pr-gate: allow-complexity 固定分支表")
        self.write(JAVA, "class Example {\n" + after + "}\n")
        self.commit()
        report = self.gate(base, expected=["JAVA_COMPLEXITY"] * 3)
        self.assertEqual([item["message"].split("（")[0] for item in report["findings"]], [
            "raised 圈复杂度 12 → 13", "renamed 圈复杂度 0 → 9", "overload 圈复杂度 1 → 9",
        ])

    def test_java_ratchet_follows_git_file_rename(self):
        before = "class Example {\n" + java_function("legacy", 11) + "}\n"
        self.write(JAVA, before)
        base = self.commit()
        new_path = f"{BACKEND}/Moved.java"
        self.git("mv", JAVA, new_path)
        self.write(new_path, before.replace("        run();\n    }", "        finish();\n    }"))
        self.commit()
        self.assertIn("R", self.git("diff", "--name-status", "--find-renames", base, "HEAD"))
        self.gate(base)

    def test_moved_methods_and_new_files_start_at_zero(self):
        self.write(JAVA, "class Example {\n" + java_function("legacy", 11) + "}\n")
        base = self.commit()
        self.write(JAVA, "class Example {}\n")
        self.write(f"{BACKEND}/Target.java", "class Target {\n" + java_function("legacy", 11) + "}\n")
        self.write(PYTHON, python_function("fresh", 8))
        self.commit()
        report = self.gate(base, expected=["JAVA_COMPLEXITY", "PY_COMPLEXITY"])
        self.assertEqual([item["message"].split("（")[0] for item in report["findings"]], [
            "fresh 圈复杂度 0 → 9", "legacy 圈复杂度 0 → 12",
        ])

    def test_python_ratchet_matches_qualified_name_and_signature(self):
        before = "".join(python_function(name, 11) for name in ("kept", "raised", "lowered", "signature", "moved"))
        self.write(PYTHON, before)
        base = self.commit()
        after = "".join(
            python_function(name, decisions).replace("    return 0\n", "    return -1\n")
            for name, decisions in (("kept", 11), ("raised", 12), ("lowered", 8))
        )
        after += python_function("signature", 8, "value, extra=None").replace("    return 0\n", "    return extra\n")
        after += "class Target:\n" + "".join("    " + line for line in python_function("moved", 8).splitlines(True))
        after += python_function("waived", 8).replace(
            "def waived(value):", "def waived(value):  # pr-gate: allow-complexity 固定分支表",
        )
        self.write(PYTHON, after)
        self.commit()
        report = self.gate(base, expected=["PY_COMPLEXITY"] * 3)
        self.assertEqual([item["message"].split("（")[0] for item in report["findings"]], [
            "raised 圈复杂度 12 → 13", "signature 圈复杂度 0 → 9", "moved 圈复杂度 0 → 9",
        ])

    def test_frontend_ratchet_matches_ordinals_and_changed_bodies(self):
        path = f"{FRONTEND}/stores/example.ts"
        before = "\n".join(f"line {index}" for index in range(1, 21)) + "\n"
        after = before.replace("line 5\n", "changed 5\n").replace("line 9\n", "changed 9\n")
        after = after.replace("line 13\n", "changed 13\n").replace("line 17\n", "changed 17\n")
        self.write(path, before)
        base = self.commit()
        self.write(path, after)
        head = self.commit()
        label = "Arrow function"
        old = eslint_function(label, 1, 4, 6) + eslint_function(label, 12, 8, 10)
        old += eslint_function(label, 12, 12, 14) + eslint_function("Function 'old'", 12, 16, 18)
        new = eslint_function(label, 9, 4, 6) + eslint_function(label, 9, 8, 10)
        new += eslint_function(label, 13, 12, 14)
        new += eslint_function("Function 'waived'", 9, 16, 18, waived=True)
        new += eslint_function("Function 'untouched'", 9, 19, 20)
        current = Path.cwd()
        self.addCleanup(os.chdir, current)
        os.chdir(self.repo)
        diff = Diff(base, head)
        with patch("pre_pr_gate.eslint_json", side_effect=[new, old]) as invoke:
            findings = list(frontend_complexity(diff, list(diff.changes())))
        self.assertEqual([call.args for call in invoke.call_args_list], [
            (path, after.encode()), (path, before.encode()),
        ])
        self.assertEqual([(item.line, item.message.split("（")[0]) for item in findings], [
            (4, "Arrow function 圈复杂度 1 → 9"), (12, "Arrow function 圈复杂度 12 → 13"),
        ])

    def test_frontend_ratchet_does_not_inherit_shifted_anonymous_baselines(self):
        path = f"{FRONTEND}/stores/example.ts"
        before = (
            "const kept = watch(() => {\n  return currentValue\n})\n\n"
            "const raised = watch(() => {\n  return previousValue\n})\n"
        )
        inserted = "const added = computed(() => {\n  return newValue\n})\n\n"
        after = inserted + before.replace("currentValue", "currentLabel").replace("previousValue", "nextValue")
        self.write(path, before)
        base = self.commit()
        self.write(path, after)
        head = self.commit()
        label = "Arrow function"
        old = eslint_function(label, 12, 1, 3) + eslint_function(label, 12, 5, 7)
        new = eslint_function(label, 9, 1, 3) + eslint_function(label, 12, 5, 7)
        new += eslint_function(label, 13, 9, 11)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.repo)
        diff = Diff(base, head)
        with patch("pre_pr_gate.eslint_json", side_effect=[new, old]):
            findings = list(frontend_complexity(diff, list(diff.changes())))
        self.assertEqual([(item.line, item.message.split("（")[0]) for item in findings], [
            (1, "Arrow function 圈复杂度 0 → 9"), (9, "Arrow function 圈复杂度 12 → 13"),
        ])

    def test_frontend_ratchet_matches_callback_entirely_replaced_in_hunk(self):
        path = f"{FRONTEND}/stores/example.ts"
        self.write(path, "// Stable prefix\nwatch(first, () => useOldValue())\n// Stable suffix\n")
        base = self.commit()
        self.write(path, "// Stable prefix\nwatch(second, () => useNewValue())\n// Stable suffix\n")
        head = self.commit()
        old = eslint_function("Arrow function", 12, 2, 2)
        new = eslint_function("Arrow function", 13, 2, 2)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.repo)
        diff = Diff(base, head)
        with patch("pre_pr_gate.eslint_json", side_effect=[new, old]):
            finding, = list(frontend_complexity(diff, list(diff.changes())))
        self.assertIn("12 → 13", finding.message)

    def test_python_only_changed_production_bodies_block(self):
        legacy = "def legacy(value):\n" + HIGH_PYTHON
        self.write(PYTHON, legacy)
        base = self.commit()
        self.write(PYTHON, legacy + "\ndef added():\n    return 1\n")
        self.write("mai-portfolio-ai-server/tests/test_fixture.py", legacy)
        self.write("mai-portfolio-ai-server/app/feature/tests/helpers.py", legacy)
        self.commit()
        self.gate(base)

    def test_frontend_only_flags_code_and_sfc_script_lines(self):
        self.write(f"{FRONTEND}/api/codes.ts", "const failure = response.status === 404\n")
        self.write(f"{FRONTEND}/stores/flags.ts", '''const isWide = width === 404
const wording = `status === 403 ${`statusCode === 422`}`
const pattern = /httpStatus === 409/
if (enabled) /status === 404/.test(source)
const actual = response.status === 404
const calculated = response.status === 404 + offset
const fractional = response.status === 404.5
const big = response.status === 404n
// statusCode === 403
const interpolation = `status ${response.status != 401}`
const regexOperand = numerator / /status === 404/.test(text)
const operation = response.status === 404 < upperLimit
''')
        self.write(f"{FRONTEND}/components/Widget.vue", '''<!-- <script>status === 403</script> -->
<template><span>status === 404</span></template>
<script lang="ts">
const text = 'httpStatus === 400'
const first = response.statusCode !==
  503
</script>
<script lang="ts" setup>
const second = response.httpStatus /* comment */ === 504
</script>
<style>.demo { content: 'status === 422'; }</style>
''')
        self.commit()
        report = self.gate(expected=["FE_MAGIC_HTTP_STATUS"] * 4)
        self.assertEqual([item["line"] for item in report["findings"]], [5, 9, 5, 10])

    def test_frontend_checks_ref_status_in_error_app_and_middleware(self):
        self.write(f"{FRONTEND}/error.vue", """<script setup lang="ts">
const missing = statusCode.value === 404
const calculated = statusCode.value === 404 + offset
const fractional = statusCode.value === 404.5
</script>
""")
        self.write(f"{FRONTEND}/app.vue", """<script setup lang="ts">
const authorized = status.value !== 401
</script>
""")
        self.write(f"{FRONTEND}/middleware/auth.ts", "const failed = httpStatus.value == 500\n")
        self.commit()
        report = self.gate(expected=["FE_MAGIC_HTTP_STATUS"] * 3)
        self.assertEqual([(item["path"], item["line"]) for item in report["findings"]], [
            (f"{FRONTEND}/app.vue", 2), (f"{FRONTEND}/error.vue", 2), (f"{FRONTEND}/middleware/auth.ts", 1),
        ])

    def test_script_without_changed_apps_needs_no_linters(self):
        self.write("README.md", "change\n")
        self.commit()
        self.gate(skip_linters=False)
