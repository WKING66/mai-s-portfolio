"""通过真实 Git 差异验证 Pre-PR 门禁的拦截范围和输出。"""

import json
import os
import subprocess
import sys
from pathlib import Path

from test_classify_pr import GitScriptTest

SCRIPT = Path(__file__).with_name("pre_pr_gate.py").resolve()
BACKEND = "mai-portfolio-backend/example/src/main/java"
JAVA = f"{BACKEND}/Example.java"
CONTROLLER = f"{BACKEND}/controller/ExampleController.java"
PYTHON = "mai-portfolio-ai-server/app/example.py"
FRONTEND = "mai-portfolio-frontend/app"
HIGH_JAVA = "if (a && b || c) { if (d && e || f) { while (g && h) { run(); } } }"
HIGH_PYTHON = "".join(f"    if value == {index}:\n        return {index}\n" for index in range(8))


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
        self.assertIn("9 > 8", finding["message"])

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
        self.assertIn("9 > 8", finding["message"])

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

    def test_script_without_changed_apps_needs_no_linters(self):
        self.write("README.md", "change\n")
        self.commit()
        self.gate(skip_linters=False)
