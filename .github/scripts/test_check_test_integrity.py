"""用真实 Git 差异和 CLI 验证测试完整性规则与 PR 正文审计。"""

import os

from test_classify_pr import GitScriptTest

JAVA = "mai-portfolio-backend/module/nested/src/test/java/Example Test.java"
PYTHON = "mai-portfolio-ai-server/tests/nested/test_example.py"
FRONTEND = "mai-portfolio-frontend/tests/unit/example.ts"
GUARD = ".github/scripts/check_test_integrity.py"
GUARD_TEST = ".github/scripts/test_check_test_integrity.py"
WORKFLOW = ".github/workflows/pr-gate.yml"
AUDIT = "## 删测与验收变更审计"
EXPLANATION = AUDIT + "\n- 退役旧接口并迁移验收用例。"


class TestIntegrityCliTest(GitScriptTest):
    """在隔离仓库提交夹具，核对生产 CLI 的退出码与诊断。"""

    def check(self, base, head, *, event="pull_request", body=None):
        """模拟对应 GitHub 事件，只在需要时设置 PR 正文。"""
        env = {"EVENT": event}
        if body is not None:
            env["PR_BODY"] = body
        return self.run_script("check_test_integrity.py", base, head, env=env)

    def assert_passes(self, result):
        """通过时退出码为零，且无规则诊断。"""
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout, "")

    def assert_rejects(self, result, *messages):
        """失败时核对规则诊断，避免把脚本异常当成预期拦截。"""
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(result.stderr, "")
        for message in messages:
            self.assertIn(message, result.stdout)

    def test_new_java_disabled_and_ignore_annotations_are_rejected_on_pr_and_push(self):
        base = self.commit()
        self.write(JAVA, '@Disabled\n@org.junit.Ignore("原因")\n@Disabled("原因")\nclass Example {}\n')
        head = self.commit()
        for event in ("pull_request", "push"):
            with self.subTest(event=event):
                self.assert_rejects(
                    self.check(base, head, event=event),
                    f"{JAVA}:1：新增无条件跳跑标记 Disabled",
                    f"{JAVA}:2：新增无条件跳跑标记 Ignore",
                    f"{JAVA}:3：新增无条件跳跑标记 Disabled",
                )

    def test_java_environment_gates_comments_and_literals_are_allowed(self):
        base = self.commit()
        self.write(
            JAVA,
            '@EnabledIfEnvironmentVariable(named = "RUN_PG", matches = "true")\n'
            '@EnabledIfSystemProperty(named = "runPg", matches = "true")\n'
            '@Tag("slow") // @Ignore\n'
            "/*\n@Disabled\n*/\n"
            'class Example { String inline = "@Disabled"; String text = """\n@Ignore\n"""; }\n',
        )
        self.assert_passes(self.check(base, self.commit()))

    def test_python_unconditional_skips_are_rejected(self):
        base = self.commit()
        self.write(
            PYTHON,
            "@pytest.mark.skip\n"
            "def test_decorator(): pass\n"
            "@pytest.mark.skip('原因')\n"
            "async def test_decorator_with_reason(): pass\n"
            "def test_direct():\n"
            "    pytest.skip('原因')\n"
            "    unittest.skip('原因')\n"
            "    if True: pytest.skip('原因')\n"
            "    if pytest.skip('判断前就会跳过'): pass\n"
            "    if not True: pass\n"
            "    else: pytest.skip('必经分支')\n",
        )
        self.assert_rejects(
            self.check(base, self.commit()),
            f"{PYTHON}:1：新增无条件跳跑标记 pytest.mark.skip",
            f"{PYTHON}:3：新增无条件跳跑标记 pytest.mark.skip",
            f"{PYTHON}:6：新增无条件跳跑标记 pytest.skip",
            f"{PYTHON}:7：新增无条件跳跑标记 unittest.skip",
            f"{PYTHON}:8：新增无条件跳跑标记 pytest.skip",
            f"{PYTHON}:9：新增无条件跳跑标记 pytest.skip",
            f"{PYTHON}:11：新增无条件跳跑标记 pytest.skip",
        )

    def test_python_conditional_skips_include_inline_and_nested_environment_checks(self):
        base = self.commit()
        self.write(
            PYTHON,
            '@pytest.mark.skipif(not os.getenv("ON"), reason="需要外部服务")\n'
            "def test_example():\n"
            "    # pytest.skip('注释')\n"
            "    message = '''\n@pytest.mark.skip\nunittest.skip('文档')\n'''\n"
            '    url = os.getenv("AI_TEST_DATABASE_URL")\n'
            "    if not url:\n"
            "        pytest.skip('需要 PG')\n"
            "    elif not server_ready(): unittest.skip('需要服务')\n"
            "    if connection_ready():\n"
            "        pass\n"
            "    else:\n"
            "        pytest.skip('需要连接')\n"
            "    if False: pytest.skip('不可达分支')\n"
            "    (pytest.skip('需要服务') if not server_ready() else None)\n",
        )
        self.assert_passes(self.check(base, self.commit()))

    def test_python_module_and_parameter_skip_markers_are_rejected(self):
        self.write(PYTHON, "pytestmark = pytest.mark.skipif(not DATABASE, reason='需要数据库')\n")
        base = self.commit()
        self.write(
            PYTHON,
            "pytestmark = pytest.mark.skip(reason='无条件')\n"
            "pytestmark = [pytest.mark.skip]\n"
            "plain = pytest.param(1, marks=pytest.mark.skip)\n"
            "called = pytest.param(2, marks=pytest.mark.skip(reason='无条件'))\n",
        )
        result = self.check(base, self.commit(), event="push")
        expected = [f"{PYTHON}:{line}：新增无条件跳跑标记 pytest.mark.skip" for line in range(1, 5)]
        self.assert_rejects(result, *expected)
        self.assertEqual(result.stdout.splitlines(), expected)

    def test_python_module_and_parameter_skipif_markers_are_allowed(self):
        base = self.commit()
        self.write(
            PYTHON,
            "pytestmark = pytest.mark.skipif(not DATABASE, reason='需要数据库')\n"
            "pytestmark = [pytest.mark.skipif(not DATABASE, reason='需要数据库')]\n"
            "param = pytest.param(1, marks=pytest.mark.skipif(not DATABASE, reason='需要数据库'))\n"
            "# pytestmark = [pytest.mark.skip]\n"
            "sample = 'pytest.param(1, marks=pytest.mark.skip)'\n",
        )
        self.assert_passes(self.check(base, self.commit()))

    def test_ci_script_tests_are_covered_but_guard_and_its_fixture_are_exempt(self):
        base = self.commit()
        self.write(GUARD, "pytest.skip('守卫排除')\n")
        self.write(GUARD_TEST, "@unittest.skip('守卫夹具排除')\ndef test_fixture(): pass\n")
        self.write(".github/scripts/test_other.py", "@unittest.skip('原因')\ndef test_actual(): pass\n")
        head = self.commit()
        result = self.check(base, head, event="push")
        self.assert_rejects(result, ".github/scripts/test_other.py:1：新增无条件跳跑标记 unittest.skip")
        self.assertEqual(len(result.stdout.splitlines()), 1, result.stdout)

    def test_frontend_skip_and_only_forms_are_rejected_with_line_numbers(self):
        base = self.commit()
        for suffix in ("ts", "tsx", "js", "mjs", "cjs"):
            self.write(
                f"mai-portfolio-frontend/tests/example.{suffix}",
                'it . skip ("")\ntest.skip("")\ndescribe.skip("")\nxit ("")\nxdescribe("")\n'
                'it.only("")\ntest . only ("")\ndescribe.only("")\n',
            )
        result = self.check(base, self.commit(), body=EXPLANATION)
        markers = ("it.skip", "test.skip", "describe.skip", "xit", "xdescribe",
                   "it.only", "test.only", "describe.only")
        for suffix in ("ts", "tsx", "js", "mjs", "cjs"):
            path = f"mai-portfolio-frontend/tests/example.{suffix}"
            self.assert_rejects(
                result,
                *(f"{path}:{line}：新增无条件跳跑标记 {marker}"
                  for line, marker in enumerate(markers, 1)),
            )

    def test_frontend_comments_strings_and_unrelated_identifiers_are_allowed(self):
        base = self.commit()
        self.write(
            FRONTEND,
            '// test.only("说明")\n/*\nit.skip("说明")\n*/\n'
            + 'const tip = "describe.only("; const text = \x60\nxit("范例")\n\x60;\n'
            + 'exit("实例"); mytest.only("不同函数"); it("正常用例");\n',
        )
        self.assert_passes(self.check(base, self.commit()))

    def test_frontend_parameterized_skip_and_only_forms_are_rejected(self):
        base = self.commit()
        self.write(
            FRONTEND,
            'it . skip . each ([1])("case", () => {});\n'
            'it.only.each\x60value\n2\x60("case", () => {});\n'
            'test.skip.each\x60value\n3\x60("case", () => {});\n'
            'test.only.each([4])("case", () => {});\n'
            'describe.skip.each([5])("group", () => {});\n'
            'describe.only.each\x60value\n6\x60("group", () => {});\n'
            'it.each.skip([7])("case", () => {});\n',
        )
        expected = (
            (1, "it.skip.each"), (2, "it.only.each"), (4, "test.skip.each"),
            (6, "test.only.each"), (7, "describe.skip.each"), (8, "describe.only.each"),
            (10, "it.each.skip"),
        )
        self.assert_rejects(
            self.check(base, self.commit()),
            *(f"{FRONTEND}:{line}：新增无条件跳跑标记 {name}" for line, name in expected),
        )

    def test_frontend_parameterized_and_concurrent_tests_count_toward_net_loss(self):
        tests = (
            'it.each([1])("case", () => {});\n'
            'test . each \x60value\n2\x60("case", () => {});\n'
            'it.concurrent("case", () => {});\n'
            'test.concurrent.each([3])("case", () => {});\n'
        )
        unchanged = 'it("keep", () => {});\n'
        base = self.commit()
        self.write(
            FRONTEND,
            '// it.skip.each([1])("comment", () => {});\n'
            'const text = "it.only.each("; const template = \x60test.skip.each([1])\x60;\n'
            + tests + unchanged,
        )
        initial = self.commit()
        self.assert_passes(self.check(base, initial))
        self.write(FRONTEND, unchanged)
        result = self.check(initial, self.commit())
        self.assert_rejects(result, f"{FRONTEND}：测试用例净减少 4 个")

    def test_skip_split_across_lines_reports_the_changed_line(self):
        self.write(FRONTEND, 'it\n  ("原用例", () => {});\n')
        base = self.commit()
        self.write(FRONTEND, 'it\n  .skip\n  ("原用例", () => {});\n')
        self.assert_rejects(self.check(base, self.commit()), f"{FRONTEND}:2：新增无条件跳跑标记 it.skip")

    def test_unchanged_or_removed_skip_markers_do_not_fail(self):
        continued = "mai-portfolio-ai-server/tests/test_continued.py"
        self.write(JAVA, "@Disabled\nclass Example {}\n")
        self.write(PYTHON, "pytest.skip('旧标记')\n")
        self.write(continued, "(pytest\n    .skip)('旧标记')\n")
        self.write(FRONTEND, 'it.skip("旧标记", () => {});\n')
        base = self.commit()
        self.write(JAVA, "@Disabled\nclass Example { int value; }\n")
        self.write(PYTHON, "# 已删除旧标记\n")
        self.write(continued, "(pytest\n    # 补充说明\n    .skip)('旧标记')\n")
        self.write(FRONTEND, 'it.skip("旧标记", () => {});\nconst changed = true;\n')
        self.assert_passes(self.check(base, self.commit(), event="push"))

    def test_non_test_files_are_not_scanned(self):
        base = self.commit()
        self.write("mai-portfolio-backend/module/src/main/java/Example.java", "@Disabled\nclass Example {}")
        self.write("mai-portfolio-ai-server/app/example.py", "pytest.skip('非测试文件')\n")
        self.write("mai-portfolio-frontend/app/example.ts", 'it.skip("非测试文件");\n')
        self.write(".github/scripts/nested/test_example.py", "pytest.skip('范围外')\n")
        self.assert_passes(self.check(base, self.commit()))

    def test_net_test_loss_is_counted_per_file_within_each_language(self):
        self.write(JAVA, "@Test\n@ParameterizedTest\n@RepeatedTest\n// @Test\nclass Example {}\n")
        self.write(PYTHON, "def test_first(): pass\nasync def test_second(): pass\n")
        self.write(FRONTEND, 'it("first"); test("second"); // test("comment")\n')
        base = self.commit()
        self.write(JAVA, "@Test\nclass Example {}\n")
        self.write(PYTHON, "def test_replacement(): pass\n")
        self.write(FRONTEND, 'it("replacement");\n')
        self.write("mai-portfolio-ai-server/tests/test_added.py", "def test_added(): pass\n" * 4)
        head = self.commit()
        self.assert_rejects(
            self.check(base, head),
            f"{JAVA}：测试用例净减少 2 个",
            f"{PYTHON}：测试用例净减少 1 个",
            f"{FRONTEND}：测试用例净减少 1 个",
        )
        self.assert_passes(self.check(base, head, body=EXPLANATION))

    def test_comment_like_test_definitions_and_guard_fixture_count_are_ignored(self):
        self.write(JAVA, "/*\n@Test\n@RepeatedTest\n*/\nclass Example {}\n")
        self.write(PYTHON, 'sample = """\ndef test_example(): pass\n"""\n')
        self.write(FRONTEND, '/*\nit("demo");\n*/\nconst example = \'test("范例")\';\n')
        self.write(GUARD_TEST, "def test_fixture(): pass\n")
        base = self.commit()
        self.write(JAVA, "class Example {}\n")
        self.write(PYTHON, 'sample = ""\n')
        self.write(FRONTEND, "const example = '';\n")
        self.write(GUARD_TEST, "# 原夹具已移除\n")
        self.assert_passes(self.check(base, self.commit()))

    def test_removing_entire_test_file_requires_audit_even_without_test_methods(self):
        source = self.write(JAVA, "// 测试辅助代码\n")
        base = self.commit()
        source.unlink()
        head = self.commit()
        self.assert_rejects(self.check(base, head), f"{JAVA}：删除测试文件")
        self.assert_passes(self.check(base, head, body=EXPLANATION))
        self.assert_passes(self.check(base, head, event="push"))

    def test_rename_within_test_scope_keeps_unchanged_marker_out_of_diff(self):
        original = self.write(PYTHON, "pytest.skip('既有标记')\ndef test_fixture(): pass\n")
        base = self.commit()
        original.rename(original.with_name("test_renamed.py"))
        self.assert_passes(self.check(base, self.commit()))

    def test_rename_out_of_test_scope_requires_audit(self):
        original = self.write(FRONTEND, 'test("case", () => {});\n')
        base = self.commit()
        original.rename(self.repo / "moved.ts")
        self.assert_rejects(self.check(base, self.commit()), f"{FRONTEND}：删除测试文件")

    def test_rename_into_test_scope_checks_skip_markers(self):
        original = self.write("moved.ts", 'test.only("case", () => {});\n')
        (self.repo / FRONTEND).parent.mkdir(parents=True)
        base = self.commit()
        original.rename(self.repo / FRONTEND)
        self.assert_rejects(self.check(base, self.commit()), f"{FRONTEND}:1：新增无条件跳跑标记 test.only")

    def test_protected_path_add_modify_delete_and_rename_require_audit(self):
        removed = self.write("resources/contracts/old.json", "{}\n")
        moved = self.write("docs/acceptance/old.md", "旧验收说明\n")
        self.write(WORKFLOW, "name: old gate\n")
        base = self.commit()
        removed.unlink()
        moved.rename(self.repo / "moved.md")
        self.write(WORKFLOW, "name: new gate\n")
        self.write(GUARD, '"""新增守卫。"""\n')
        self.write("docs/acceptance/new.md", "新的验收说明\n")
        head = self.commit()
        paths = ("resources/contracts/old.json", "docs/acceptance/old.md",
                 "docs/acceptance/new.md", WORKFLOW, GUARD)
        self.assert_rejects(self.check(base, head), *(f"{path}：受保护路径变更" for path in paths))
        self.assert_passes(self.check(base, head, body=EXPLANATION))
        self.assert_passes(self.check(base, head, event="push"))

    def test_rename_into_protected_directory_requires_audit(self):
        original = self.write("old.md", "验收说明\n")
        folder = self.repo / "docs/acceptance"
        folder.mkdir(parents=True)
        base = self.commit()
        original.rename(folder / "new.md")
        self.assert_rejects(self.check(base, self.commit()), "docs/acceptance/new.md：受保护路径变更")

    def test_audit_requires_visible_second_level_heading_and_explanation(self):
        base = self.commit()
        self.write(WORKFLOW, "name: gate\n")
        head = self.commit()
        for body in (
            None,
            "",
            f"{AUDIT}\n<!-- 多行\n模板说明 -->\n- \n* \n## 检查结果\n其他章节有说明",
            f"<!--\n{EXPLANATION}\n-->",
            f"\x60\x60\x60md\n{EXPLANATION}\n\x60\x60\x60",
            f"#{EXPLANATION}",
            f"说明\n{AUDIT}之外\n不在审计小节内",
        ):
            with self.subTest(body=body):
                self.assert_rejects(self.check(base, head, body=body), f"请在 PR 正文添加「{AUDIT}」", WORKFLOW)
        self.assert_passes(self.check(
            base, head, body=f"\x60\x60\x60\r\n示例\r\n\x60\x60\x60\r\n{AUDIT} ###\r\n* 迁移用例。\r\n"
        ))

    def test_push_still_blocks_skip_when_audit_requirement_would_be_bypassed(self):
        base = self.commit()
        self.write(WORKFLOW, "name: gate\n")
        self.write(PYTHON, "pytest.skip('无条件跳过')\n")
        head = self.commit()
        result = self.check(base, head, event="push")
        self.assert_rejects(result, f"{PYTHON}:1：新增无条件跳跑标记 pytest.skip")
        self.assertNotIn(AUDIT, result.stdout)

    def test_empty_tree_base_for_first_push_is_supported(self):
        empty = self.git("hash-object", "-t", "tree", "-w", os.devnull)
        self.write(WORKFLOW, "name: gate\n")
        self.write(FRONTEND, 'test("first push", () => {});\n')
        self.assert_passes(self.check(empty, self.commit(), event="push"))
