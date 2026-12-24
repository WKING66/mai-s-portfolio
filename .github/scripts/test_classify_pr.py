"""验证 PR 分类规则，并提供 CI 脚本共用的隔离 Git 仓库夹具。"""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from classify_pr import v0


class GitScriptTest(unittest.TestCase):
    """在真实临时仓库中提交测试夹具并调用生产 CLI。"""

    def setUp(self):
        """初始化临时仓库，避免宿主机 Git 签名和钩子配置影响夹具。"""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        self.git("init", "-q")
        self.git("config", "user.name", "CI script test")
        self.git("config", "user.email", "ci-test@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.hooksPath", ".git/no-hooks")
        self.git("config", "core.autocrlf", "false")

    def git(self, *args):
        """在夹具仓库内执行 Git，返回标准输出。"""
        return subprocess.check_output(["git", *args], cwd=self.repo, encoding="utf-8").strip()

    def write(self, path, content):
        """创建测试夹具文件，并返回供删除或移动操作使用的路径。"""
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        return target

    def commit(self):
        """提交当前夹具，返回用于比较的 SHA。"""
        self.git("add", "-A")
        self.git("commit", "--allow-empty", "-qm", "fixture")
        return self.git("rev-parse", "HEAD")

    def run_script(self, script, base, head, *, env=None):
        """以真实环境变量和提交参数运行指定 CI 脚本。"""
        path = Path(__file__).with_name(script).resolve()
        environment = {**os.environ, "PYTHONIOENCODING": "utf-8"}
        environment.pop("PR_BODY", None)
        environment.update(env or {})
        return subprocess.run(
            [sys.executable, str(path), base, head],
            cwd=self.repo,
            env=environment,
            capture_output=True,
            encoding="utf-8",
            check=False,
        )


class ClassifyPrTest(unittest.TestCase):
    def test_nested_readme_is_documentation(self):
        self.assertTrue(v0("mai-portfolio-backend/module/README.md", "old", "new"))

    def test_java_comments_do_not_run_application(self):
        old = "class Demo { // 旧说明\n    int count;\n}\n"
        new = "/* 包说明 */\nclass Demo { // 新说明\n    int count;\n}\n"
        self.assertTrue(v0("Demo.java", old, new))
        self.assertFalse(v0("Demo.java", old, new.replace("int count", "long count")))

    def test_package_info_preserves_package_annotations(self):
        self.assertTrue(v0("package-info.java", "/** 旧说明 */\npackage dev.test;\n", None))
        self.assertFalse(v0("package-info.java", "@Deprecated\npackage dev.test;\n", None))

    def test_comment_like_text_in_java_text_block_is_behavior(self):
        old = 'class Demo { String content = """\n// old\n"""; }'
        new = old.replace("// old", "// new")
        self.assertFalse(v0("Demo.java", old, new))

    def test_python_comments_preserve_directives_and_string_contents(self):
        old = 'answer = "# old"\n'
        self.assertTrue(v0("test.py", old, old + "# 中文说明\n"))
        self.assertFalse(v0("test.py", old, old.replace("# old", "# new")))
        self.assertFalse(v0("test.py", old, old.rstrip() + "  # noqa\n"))

    def test_unclassified_source_still_runs_application(self):
        self.assertFalse(v0("Component.vue", "<div>旧</div>", "<div>新</div>"))
        self.assertFalse(v0("route.ts", "const route = /old/", "const route = /new/"))
        self.assertTrue(v0("route.ts", "// 旧\nconst a = 1\n", "// 新\nconst a = 1\n"))
        self.assertFalse(v0("route.ts", "return /* old */ value", "return /*\nnew */ value"))


class ClassifyPrCliTest(GitScriptTest):
    def test_workflow_change_enables_all_three_jobs(self):
        workflow = ".github/workflows/pr-gate.yml"
        self.write(workflow, "name: previous\n")
        base = self.commit()
        self.write(workflow, "name: current\n")
        result = self.run_script("classify_pr.py", base, self.commit())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["java=true", "python=true", "frontend=true"])

    def test_documentation_and_empty_diff_leave_jobs_disabled(self):
        base = self.commit()
        self.write("mai-portfolio-backend/README.md", "# 更新说明\n")
        self.write("docs/pr-gate.md", "# 门禁说明\n")
        head = self.commit()
        for previous in (base, head):
            with self.subTest(base=previous):
                result = self.run_script("classify_pr.py", previous, head)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    result.stdout.splitlines(), ["java=false", "python=false", "frontend=false"]
                )
