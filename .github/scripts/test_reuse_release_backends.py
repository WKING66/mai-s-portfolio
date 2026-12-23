import hashlib
import json
import platform
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import reuse_release_backends as reuse


class ReuseReleaseTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        self.source = self.commit("mai-portfolio-backend/source", "initial backend")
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

    def test_reuses_exact_backend_bytes_for_frontend_only_descendant(self):
        self.assertTrue(reuse.reuse_backend_assets(self.tag, self.frontend, self.destination))
        self.assertEqual(
            {path.name: path.read_bytes() for path in self.destination.iterdir()},
            {"spring.jar": b"original spring", "ai.tar.gz": b"original ai"},
        )

    def test_backend_or_unknown_change_rebuilds_before_requesting_assets(self):
        backend = self.commit("mai-portfolio-backend/source", "new backend")
        self.git("checkout", "--detach", self.frontend)
        unknown = self.commit("deploy/prod/docker-compose.yml", "new runtime config")
        for candidate in (self.source, backend, unknown):
            self.assertFalse(reuse.reuse_backend_assets(self.tag, candidate, self.destination))
        self.assertEqual(self.downloads, [])

    def test_corrupt_artifact_falls_back_to_full_build(self):
        (self.assets / "ai.tar.gz").write_bytes(b"changed after checksums")
        self.assertFalse(reuse.reuse_backend_assets(self.tag, self.frontend, self.destination))
        self.assertFalse(self.destination.exists())


if __name__ == "__main__":
    unittest.main()
