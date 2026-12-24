import hashlib
import json
import platform
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import reuse_release_assets as reuse


class ReuseReleaseTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        self.source = self.commit("mai-portfolio-backend/src/main/java/App.java", "class App {}")
        self.tag = "test4c4g-base"
        self.git("tag", self.tag)
        self.frontend = self.commit("mai-portfolio-frontend/app/source", "new frontend")
        self.assets = self.root / "assets"
        self.assets.mkdir()
        files = {
            "spring.jar": b"original spring",
            "ai.tar.gz": b"original ai",
            "web.tar.gz": b"original web",
            "manifest.json": json.dumps({
                "gitSha": self.source, "tag": self.tag, "builtBy": "github-actions",
                "cdManaged": True, "arch": platform.machine(),
            }).encode(),
        }
        for name, data in files.items():
            (self.assets / name).write_bytes(data)
        (self.assets / "SHA256SUMS").write_text(
            "".join(f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items()),
            encoding="ascii",
        )
        self.destination = self.root / "out"
        self.downloads = []
        command = patch.object(reuse, "command", side_effect=self.command)
        command.start()
        self.addCleanup(command.stop)

    def git(self, *args):
        return subprocess.check_output(
            ("git", "-C", str(self.repo), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
             "-c", "commit.gpgsign=false", *args),
            stderr=subprocess.PIPE,
        )

    def commit(self, path, message):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(message, encoding="utf-8")
        self.git("add", path)
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD").decode().strip()

    def command(self, program, *args):
        if program == "git":
            return self.git(*args)
        self.assertEqual((program, *args[:4]), ("gh", "release", "download", self.tag, "--dir"))
        self.downloads.append(args)
        target = Path(args[4])
        for name in args[6::2]:
            shutil.copyfile(self.assets / name, target / name)

    def test_reuses_byte_identical_assets_for_every_service_combination(self):
        paths = {
            "spring": "mai-portfolio-backend/module/pom.xml",
            "ai": "mai-portfolio-ai-server/migrations/versions/new.py",
            "web": "mai-portfolio-frontend/pnpm-lock.yaml",
        }
        for mask in range(8):
            with self.subTest(mask=mask):
                self.git("checkout", "--detach", self.source)
                self.commit("docs/development/release.md", "ordinary docs")
                changed = {service for bit, service in enumerate(paths) if mask & (1 << bit)}
                for service in changed:
                    self.commit(paths[service], "new " + service)
                target = self.git("rev-parse", "HEAD").decode().strip()
                destination = self.root / f"out-{mask}"
                expected = set(paths) - changed
                self.assertEqual(reuse.reuse_release_assets(self.tag, target, destination), expected)
                for service in expected:
                    name = reuse.SERVICES[service]
                    self.assertEqual((destination / name).read_bytes(), (self.assets / name).read_bytes())

    def test_build_inputs_and_non_build_paths(self):
        groups = {
            "spring": ("mai-portfolio-backend/src/main/resources/application.yml",
                       "mai-portfolio-backend/.mvn/jvm.config", "mai-portfolio-backend/pom.xml"),
            "ai": ("mai-portfolio-ai-server/app/main.py", "mai-portfolio-ai-server/pyproject.toml",
                   "mai-portfolio-ai-server/uv.lock", "mai-portfolio-ai-server/alembic.ini"),
            "web": ("mai-portfolio-frontend/public/robots.txt", "mai-portfolio-frontend/server/entry.ts",
                    "mai-portfolio-frontend/shared/data.ts", "mai-portfolio-frontend/nuxt.config.ts",
                    "mai-portfolio-frontend/scripts/check-package-manager.mjs", "mai-portfolio-frontend/.npmrc"),
        }
        for service, paths in groups.items():
            for path in paths:
                self.assertEqual(reuse.build_service(path.encode()), {service}, path)
        for path in ("deploy/prod/docker-compose.yml", "mai-portfolio-frontend/README.md",
                     "mai-portfolio-ai-server/tests/test_app.py", "mai-portfolio-backend/module/src/test/Example.java"):
            self.assertEqual(reuse.build_service(path.encode()), set())
        self.assertEqual(reuse.build_service(b".github/workflows/deploy.yml"), set(groups))

    def test_parsed_comments_do_not_hide_literals_and_directives(self):
        java = b"mai-portfolio-backend/src/main/java/Example.java"
        py = b"mai-portfolio-ai-server/app/example.py"
        original = b'class Example { String s = "// original"; }'
        self.assertIsNotNone(reuse.source_content(java, original))
        self.assertEqual(reuse.source_content(java, original), reuse.source_content(java, b"// prose\n" + original))
        self.assertNotEqual(reuse.source_content(java, original),
                            reuse.source_content(java, original.replace(b"original", b"changed")))
        self.assertEqual(reuse.source_content(py, b"x = 1 # prose"), reuse.source_content(py, b"x = 1"))
        self.assertNotEqual(reuse.source_content(py, b"x = 1 # type: int"),
                            reuse.source_content(py, b"x = 1 # type: str"))
        self.assertNotEqual(reuse.source_content(py, b's = "# original"'),
                            reuse.source_content(py, b's = "# changed"'))

    def test_corrupt_artifact_does_not_disqualify_verified_sibling(self):
        (self.assets / "ai.tar.gz").write_bytes(b"changed after checksums")
        self.assertEqual(reuse.reuse_release_assets(self.tag, self.frontend, self.destination), {"spring"})
        self.assertEqual({p.name for p in self.destination.iterdir()}, {"spring.jar"})

    def test_same_commit_and_wrong_provenance(self):
        self.assertEqual(reuse.reuse_release_assets(self.tag, self.source, self.destination), set(reuse.SERVICES))
        wrong = self.root / "wrong"
        (self.assets / "manifest.json").write_text("{}", encoding="utf-8")
        self.assertEqual(reuse.reuse_release_assets(self.tag, self.source, wrong), set())
        self.assertFalse(wrong.exists())


if __name__ == "__main__":
    unittest.main()
