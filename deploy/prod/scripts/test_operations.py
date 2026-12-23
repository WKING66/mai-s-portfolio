"""运行生产入口流程，在命令边界注入故障并检查真实文件副作用。"""
import argparse
import base64
import contextlib
import hashlib
import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import artifacts
import database
import mai
import runtime
import setup_host
from runtime import Error
from setup_host import render_gateway

CFG = runtime.config({
    "SITE_HOST": "example.test", "OSS_ENDPOINT": "oss.example.test", "OSS_BUCKET_NAME": "fixture",
    "OSS_ACCESS_KEY_ID": "fixture-id", "OSS_ACCESS_KEY_SECRET": "fixture-key",
}) | {"SITE_DB_PASSWORD": "fixture-site", "AI_DB_PASSWORD": "fixture-ai", "REDIS_PASSWORD": "fixture-redis"}


class HelpTest(unittest.TestCase):
    def help_output(self, *args):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as exit_info:
            mai.parser().parse_args([*args, "-h"])
        self.assertEqual(exit_info.exception.code, 0)
        return output.getvalue()

    def test_root_help_describes_each_command_and_shows_examples(self):
        output = self.help_output()
        self.assertIn("单机生产运维入口", output)
        for command in ("setup", "init", "open", "close", "status", "backup", "cache", "deploy", "rollback"):
            with self.subTest(command=command):
                self.assertRegex(output, rf"(?m)^\s+{command}\s+\S")
        self.assertIn("\n  sudo mai status", output)
        self.assertIn("\n  sudo mai deploy v1.2.0 --stage", output)
        self.assertIn("\n  sudo mai cache --clean", output)

    def test_subcommand_help_explains_options_and_effects(self):
        expected = {
            "init": ("tag", "初始站长密码"),
            "deploy": ("tag", "--stage", "验活后保持公网 503"),
            "rollback": ("tag", "--with-db", "--yes", "覆盖归档后的写入"),
            "cache": ("--clean", "--bypass", "--restore", "--status", "先旁路页面缓存"),
        }
        for command, fragments in expected.items():
            with self.subTest(command=command):
                output = self.help_output(command)
                for fragment in fragments:
                    self.assertIn(fragment, output)


class SettingsTest(unittest.TestCase):
    def test_values_are_data_with_defaults(self):
        self.assertEqual(CFG["SITE_ALIAS"], "www.example.test")
        self.assertEqual(CFG["TLS_CERT"], "/etc/letsencrypt/live/example.test/fullchain.pem")
        self.assertEqual(CFG["OSS_ENDPOINT"], "https://oss.example.test")
        self.assertEqual(CFG["GITHUB_TOKEN"], "")
        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / ".env"
            path.touch(mode=0o600)
            path.write_text("# comment\r\nX=abc=def\r\nY=$(echo hello)\r\n", encoding="utf-8")
            self.assertEqual(runtime.read_env(path), {"X": "abc=def", "Y": "$(echo hello)"})
            path.write_text("X=1\nX=2\n", encoding="utf-8")
            with self.assertRaises(Error):
                runtime.read_env(path)
            path.chmod(0o644)
            with self.assertRaisesRegex(Error, "0600"):
                runtime.read_env(path)

    def test_invalid_gateway_and_database_interpolation(self):
        for key, bad in (("SITE_HOST", "x.test; error_log a"), ("SITE_ALIAS", "example.test"),
                         ("TLS_CERT", "/unsafe;path"), ("SITE_DB_NAME", "postgres"),
                         ("AI_DB_USER", CFG["SITE_DB_USER"]), ("GITHUB_TOKEN", 'a"\nb')):
            with self.subTest(key=key), self.assertRaises(Error):
                runtime.config(CFG | {key: bad})

    def test_ipv6_is_opt_in(self):
        off = render_gateway(CFG)
        on = render_gateway(CFG | {"IPV6": "1"})
        self.assertNotIn("listen [::]", off)
        self.assertEqual(on.count("listen [::]:443 ssl;"), 2)
        self.assertEqual(on.count("listen [::]:80;"), 1)
        self.assertEqual(on.count("http2 on;"), 2)
        self.assertIn("levels=1:2", on)
        self.assertIn("gzip_comp_level 5;", off)
        self.assertIn("gzip_min_length 1024;", off)
        self.assertIn("gzip off;", off)

    def test_setup_gateway_is_readable_by_worker_under_private_umask(self):
        with tempfile.TemporaryDirectory() as scratch, contextlib.ExitStack() as guards:
            directory = Path(scratch)
            gateway = directory / "public" / "gateway"
            cache = directory / "cache"
            site = directory / "site.conf"
            for name, value in (("GATEWAY", gateway), ("CACHE", cache), ("PAGE_CACHE", directory / "pages"), ("SITE_CONF", site)):
                guards.enter_context(patch.object(setup_host, name, value))
            guards.enter_context(patch.object(setup_host, "run"))
            worker = Mock(pw_uid=os.getuid(), pw_gid=os.getgid())
            guards.enter_context(patch.object(setup_host.pwd, "getpwnam", return_value=worker))
            guards.enter_context(patch.object(setup_host, "gateway_code", side_effect=["503", "503", "308", "404"]))
            original = os.umask(0o077)
            try:
                setup_host.gateway(CFG)
            finally:
                os.umask(original)
            self.assertEqual(gateway.stat().st_mode & 0o777, 0o755)
            self.assertEqual(gateway.parent.stat().st_mode & 0o777, 0o755)
            self.assertEqual((gateway / "maintenance.html").stat().st_mode & 0o777, 0o644)
            self.assertEqual((directory / "pages").stat().st_mode & 0o777, 0o700)
            self.assertEqual(cache.stat().st_mode & 0o777, 0o700)

    def test_maintenance_page_favicon_matches_site_source(self):
        page = (setup_host.NGINX / "maintenance.html").read_text(encoding="utf-8")
        match = re.search(
            r'<link rel="icon" type="image/x-icon" '
            r'href="data:image/x-icon;base64,([A-Za-z0-9+/=]+)" sizes="any">',
            page,
        )
        self.assertIsNotNone(match)
        self.assertEqual(page.count('rel="icon"'), 1)
        self.assertNotIn("data:image/svg+xml", page)
        source = (runtime.ROOT.parents[1] / "mai-portfolio-frontend/public/favicon.ico").read_bytes()
        self.assertEqual(base64.b64decode(match[1]), source)

    def test_redis_versions(self):
        for major in (7, 8, 9):
            self.assertEqual(database.redis_version(f"redis_version:{major}.0.5\r\n"), major)
        for bad in ("redis_version:6.2.0", "redis_version:unknown", ""):
            with self.subTest(info=bad), self.assertRaises(Error):
                database.redis_version(bad)

    def test_compose_fixed_capacity_and_prod_profiles(self):
        compose = (runtime.ROOT / "docker-compose.yml").read_text(encoding="utf-8")
        for key, value in (("SPRING_PROFILES_ACTIVE", "prod"), ("AI_ENVIRONMENT", '"prod"'),
                           ("SITE_GUIDE_CHAT_STREAMS_MAX_NEW", '"12"'), ("SITE_GUIDE_CHAT_STREAMS_RESUME_RESERVE", '"4"'),
                           ("EXECUTION_CONCURRENCY", '"12"'), ("EXECUTION_QUEUE_LIMIT", '"4"')):
            self.assertIn(f"{key}: {value}", compose)
        self.assertIn("network_mode: host", compose)
        self.assertIn("SERVER_ADDRESS: 127.0.0.1", compose)
        self.assertIn("HOST: 127.0.0.1", compose)
        self.assertIn("mem_limit: 512m", compose)
        self.assertIn("NODE_OPTIONS: --max-old-space-size=384", compose)


class ArtifactsTest(unittest.TestCase):
    @staticmethod
    def _build_release_payload(names):
        payload = {name: (b'{"gitSha":"fixture"}' if name == "manifest.json" else name.encode()) for name in names}
        payload["SHA256SUMS"] = "".join(
            f"{hashlib.sha256(data).hexdigest()}  {name}\n"
            for name, data in reversed(tuple(payload.items()))
        ).encode()
        return payload

    @staticmethod
    def _make_curl(payload, calls):
        def curl(*args, data, label=None):
            calls.append((args, data))
            if "--output" not in args:
                return json.dumps({"assets": [{"name": name, "id": index}
                                              for index, name in enumerate(payload, 1)]}).encode()
            path = Path(args[args.index("--output") + 1])
            if path.name not in payload:
                raise Error(f"missing asset {path.name}")
            path.write_bytes(payload[path.name])
        return curl

    def test_public_and_private_routes_then_verify_actual_checksums(self):
        cases = (
            ("legacy-3-files", artifacts.ARTIFACTS),
            ("ci-4-files-with-manifest", (*artifacts.ARTIFACTS, artifacts.METADATA)),
        )
        for label, expected_names in cases:
            for token in ("", "fixture-token"):
                with self.subTest(case=label, private=bool(token)), tempfile.TemporaryDirectory() as scratch:
                    root = Path(scratch)
                    payload = self._build_release_payload(expected_names)
                    calls = []

                    with patch.object(artifacts, "run", side_effect=self._make_curl(payload, calls)):
                        artifacts.download(CFG | {"GITHUB_TOKEN": token}, "v1.0", root)
                    verified = artifacts.release_files(root)
                    self.assertEqual(set(verified), set(expected_names))
                    database.checksums(root, verified)
                    for name in expected_names:
                        self.assertEqual((root / name).read_bytes(), payload[name])
                    for command, data in calls:
                        self.assertNotIn(token, command)
                        if token:
                            self.assertTrue(command[-1].startswith("https://api.github.com/repos/"))
                            self.assertEqual(data, b'header = "Authorization: Bearer fixture-token"\n')
                            self.assertIn("--config", command)
                        else:
                            self.assertIn("/releases/download/v1.0/", command[-1])
                            self.assertIsNone(data)
                    tampered = artifacts.METADATA if artifacts.METADATA in expected_names else "ai.tar.gz"
                    (root / tampered).write_bytes(b"tampered")
                    with self.assertRaisesRegex(Error, "SHA256SUMS"):
                        database.checksums(root, artifacts.release_files(root))

    def test_offline_prepare_supports_three_and_four_file_releases(self):
        for label, names in (
            ("legacy-3-files", artifacts.ARTIFACTS),
            ("ci-4-files-with-manifest", (*artifacts.ARTIFACTS, artifacts.METADATA)),
        ):
            with self.subTest(case=label), tempfile.TemporaryDirectory() as scratch:
                root = Path(scratch)
                tag_dir = root / "artifacts" / "v1.0"
                tag_dir.mkdir(parents=True)
                for name, content in self._build_release_payload(names).items():
                    (tag_dir / name).write_bytes(content)

                def fake_run(*args, **kwargs):
                    if args[0] == "sha256sum":
                        return f"{hashlib.sha256(Path(args[1]).read_bytes()).hexdigest()}  {args[1]}\n".encode()
                    if args[0:3] == ("docker", "image", "inspect"):
                        raise Error("not cached")
                    return b""

                with patch.object(artifacts, "ROOT", root), patch.object(artifacts, "run", side_effect=fake_run):
                    artifacts.prepare(CFG, "v1.0")
                if artifacts.METADATA in names:
                    (tag_dir / artifacts.METADATA).unlink()
                    with self.assertRaises(Error), patch.object(artifacts, "ROOT", root):
                        artifacts.prepare(CFG, "v1.0")

    def test_release_checksums_reject_extra_missing_and_duplicate_entries(self):
        bad_manifests = (
            ("illegal-extra-file", (*artifacts.ARTIFACTS, "extra.bin")),
            ("missing-core-artifact", ("spring.jar", "ai.tar.gz", artifacts.METADATA)),
            ("extra-with-manifest", (*artifacts.ARTIFACTS, artifacts.METADATA, "notes.txt")),
        )
        for label, names in bad_manifests:
            for token in ("", "fixture-token"):
                with self.subTest(case=label, private=bool(token)), tempfile.TemporaryDirectory() as scratch:
                    root = Path(scratch)
                    payload = self._build_release_payload(names)
                    calls = []
                    with self.assertRaisesRegex(Error, "SHA256SUMS"), patch.object(
                        artifacts, "run", side_effect=self._make_curl(payload, calls)
                    ):
                        artifacts.download(CFG | {"GITHUB_TOKEN": token}, "v1.0", root)
                    # 非法清单应在下载核心制品之前直接失败。
                    downloaded = [
                        Path(cmd[cmd.index("--output") + 1]).name
                        for cmd, _ in calls if "--output" in cmd
                    ]
                    self.assertEqual(downloaded, ["SHA256SUMS"])

        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            payload = self._build_release_payload(artifacts.ARTIFACTS)
            first_line = payload["SHA256SUMS"].decode().splitlines()[0]
            (root / "SHA256SUMS").write_text(
                payload["SHA256SUMS"].decode() + first_line + "\n", encoding="ascii"
            )
            with self.assertRaisesRegex(Error, "SHA256SUMS"):
                artifacts.release_files(root)

    def test_download_fails_when_listed_manifest_is_missing_from_release(self):
        for token in ("", "fixture-token"):
            with self.subTest(private=bool(token)), tempfile.TemporaryDirectory() as scratch:
                root = Path(scratch)
                payload = self._build_release_payload((*artifacts.ARTIFACTS, artifacts.METADATA))
                payload.pop(artifacts.METADATA)
                calls = []
                with self.assertRaisesRegex(Error, "manifest.json"), patch.object(
                    artifacts, "run", side_effect=self._make_curl(payload, calls)
                ):
                    artifacts.download(CFG | {"GITHUB_TOKEN": token}, "v1.0", root)

    def test_database_checksums_remain_strict_against_manifest(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            files = {}
            for name in (*database.FILES, artifacts.METADATA):
                data = name.encode()
                (root / name).write_bytes(data)
                files[name] = hashlib.sha256(data).hexdigest()
            (root / "SHA256SUMS").write_text(
                "".join(f"{digest}  {name}\n" for name, digest in files.items()), encoding="ascii"
            )

            def fake_sha(*args, **kwargs):
                return f"{hashlib.sha256(Path(args[1]).read_bytes()).hexdigest()}  {args[1]}\n".encode()

            with self.assertRaisesRegex(Error, "SHA256SUMS"), patch.object(database, "run", side_effect=fake_sha):
                database.checksums(root, database.FILES)


class OperationTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.temp = Path(directory.name)
        self.live = self.temp / "live"
        self.accepted = self.temp / "accepted"
        self.history = self.temp / "releases.json"
        self.patch(mai, "LIVE", self.live)
        self.patch(mai, "ACCEPTED", self.accepted)
        self.patch(mai, "HISTORY", self.history)
        self.patch(database, "STATE", self.temp)
        self.cache = self.temp / "cache"
        self.cache.mkdir()
        self.patch(mai, "CACHE", self.cache)
        self.patch(mai, "PAGE_CACHE", self.temp / "pages")
        self.patch(mai, "GATEWAY", self.temp / "gateway")
        self.patch(mai, "PAGE_BYPASS", mai.GATEWAY / "page-cache-bypass")
        self.page = mai.PAGE_CACHE / "a" / "page"
        self.page.parent.mkdir(parents=True)
        self.live.write_text("v2", encoding="ascii")
        self.accepted.write_text("v2", encoding="ascii")
        self.history.write_text('{"current":"v2","previous":"v1"}', encoding="ascii")
        self.capture = self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def patch(self, obj, name, value):
        return self.enterContext(patch.object(obj, name, value))

    def test_cache_commands_do_not_lock_or_load_config(self):
        self.patch(mai.os, "geteuid", lambda: 0)
        self.patch(mai, "STATE", self.temp)
        self.patch(mai.fcntl, "flock", Mock(side_effect=AssertionError))
        self.patch(mai, "read_env", Mock(side_effect=AssertionError))
        self.addCleanup(os.umask, os.umask(0o077))

        def invoke(option):
            mai.main(mai.parser().parse_args(["cache", option]))

        self.page.write_bytes(b"old")
        invoke("--status")
        self.assertIn("ACTIVE files=1 bytes=3", self.capture.getvalue())
        invoke("--bypass")
        self.assertEqual(mai.PAGE_BYPASS.stat().st_mode & 0o777, 0o644)
        self.assertEqual(mai.GATEWAY.stat().st_mode & 0o777, 0o755)
        self.assertFalse(self.page.exists())
        self.assertIn("BYPASS files=0 bytes=0", self.capture.getvalue())
        self.page.touch()
        invoke("--clean")
        self.assertFalse(self.page.exists())
        self.assertTrue(mai.PAGE_BYPASS.exists())
        self.assertEqual(mai.PAGE_CACHE.stat().st_mode & 0o777, 0o700)
        invoke("--restore")
        self.assertFalse(mai.PAGE_BYPASS.exists())

    def fake_dump(self, command, *args, target, **_):
        self.assertEqual(command, "pg_dump")
        target.write(args[-1].encode())

    def test_backup_fault_matrix_preserves_all_published_pairs(self):
        for fault in ("directory", "second-dump", "archive-list", "wrong-db", "checksum", "publish"):
            for kind in ("daily", "release"):
                with self.subTest(fault=fault, kind=kind), contextlib.ExitStack() as guards:
                    backups = self.temp / "backups"
                    backups.mkdir(exist_ok=True)
                    older = backups / "daily-20000101T000000.000000Z"
                    older.mkdir(exist_ok=True)
                    old_release = backups / "release-20000101T000000.000000Z"
                    old_release.mkdir(exist_ok=True)
                    expected = set(backups.iterdir())

                    def dump(command, *args, target):
                        if fault == "second-dump" and args[-1] == CFG["AI_DB_NAME"]:
                            raise Error(fault)
                        self.fake_dump(command, *args, target=target)

                    def list_db(path):
                        if fault == "archive-list":
                            raise Error(fault)
                        return "wrong_db" if fault == "wrong-db" else path.read_text()

                    guards.enter_context(patch.object(database, "postgres", side_effect=dump))
                    guards.enter_context(patch.object(database, "archive_db", side_effect=list_db))
                    if fault == "directory":
                        guards.enter_context(patch.object(tempfile, "TemporaryDirectory", side_effect=OSError(fault)))
                    elif fault == "checksum":
                        guards.enter_context(patch.object(database, "checksums", side_effect=Error(fault)))
                    elif fault == "publish":
                        guards.enter_context(patch.object(Path, "rename", side_effect=OSError(fault)))
                    with self.assertRaises((Error, OSError)):
                        database.backup_pair(CFG, kind, "v2")
                    self.assertEqual(set(backups.iterdir()), expected)

    def test_pair_validation_and_retention(self):
        self.patch(database, "postgres", self.fake_dump)
        self.patch(database, "archive_db", Path.read_text)
        first = database.backup_pair(CFG, "release", "v1")
        for _ in range(8):
            database.backup_pair(CFG, "daily", "v2")
        latest = database.backup_pair(CFG, "release", "v2")
        self.assertFalse(first.exists())
        self.assertEqual(len(list(latest.parent.glob("daily-*"))), 7)
        with database.verified_target(CFG, latest) as (verified, meta):
            self.assertEqual(meta["version"], "v2")
            self.assertEqual((verified / "ai.dump").read_text(), CFG["AI_DB_NAME"])
        with self.assertRaisesRegex(Error, "时间差"):
            with database.verified_target(CFG, next(latest.parent.glob("daily-*"))):
                self.fail("Accepted an online backup as a stopped-writer pair")

    def stub_operation(self, mocks):
        actions = Mock(unsafe=True)
        for fn in mocks:
            self.patch(mai, fn, getattr(actions, fn))
        actions.actual_tag.return_value = "v2"
        actions.current_images.return_value = set()
        actions.gateway_code.side_effect = lambda *args, **kwargs: (
            "200" if self.live.exists() or kwargs.get("port") == 8443 else "503"
        )
        return actions

    def test_code_rollback_previous_checks_then_reopens(self):
        hooks = self.stub_operation(("actual_tag", "prepare", "start", "restore", "backup_pair", "compose",
                                     "gateway_code", "current_images", "assert_stopped", "validate_candidate"))
        self.page.touch()
        hooks.start.side_effect = lambda *_: self.assertFalse(self.page.exists())
        mai.rollback(CFG, argparse.Namespace(tag=None, with_db=None))
        hooks.prepare.assert_called_once_with(CFG, "v1", reuse=True)
        hooks.start.assert_called_once_with(CFG, "v1")
        hooks.restore.assert_not_called()
        hooks.backup_pair.assert_not_called()
        self.assertEqual(self.live.read_text(), "v1\n")
        self.assertIn("[5/5]", self.capture.getvalue())

    def test_restore_failures_leave_503_and_forbid_open(self):
        hooks = self.stub_operation(("actual_tag", "prepare", "start", "restore", "backup_pair", "compose",
                                     "gateway_code", "current_images", "assert_stopped", "validate_candidate",
                                     "clear_redis"))
        self.patch(database, "postgres", self.fake_dump)
        self.patch(database, "archive_db", Path.read_text)
        pair = database.backup_pair(CFG, "release", "v1")
        args = argparse.Namespace(tag=None, with_db=pair, yes=True)
        for failure in ("assert_stopped", "backup_pair", "restore", "clear_redis", "start"):
            with self.subTest(failure=failure):
                self.live.touch()
                self.accepted.touch()
                hooks.reset_mock()
                getattr(hooks, failure).side_effect = Error(failure)
                with self.assertRaisesRegex(Error, failure):
                    mai.rollback(CFG, args)
                self.assertFalse(self.live.exists())
                self.assertFalse(self.accepted.exists())
                with self.assertRaisesRegex(Error, "候选"):
                    mai.open_gate(CFG)
                if failure != "start":
                    hooks.start.assert_not_called()
                if failure in ("assert_stopped", "backup_pair"):
                    hooks.restore.assert_not_called()
                if failure == "restore":
                    hooks.clear_redis.assert_not_called()
                getattr(hooks, failure).side_effect = None

    def test_successful_database_rollback_preserves_snapshot_and_stages(self):
        hooks = self.stub_operation(("actual_tag", "prepare", "start", "restore", "backup_pair", "compose",
                                     "gateway_code", "current_images", "assert_stopped", "validate_candidate",
                                     "clear_redis"))
        (self.cache / "stale").touch()
        self.patch(database, "postgres", self.fake_dump)
        self.patch(database, "archive_db", Path.read_text)
        pair = database.backup_pair(CFG, "release", "v1")
        self.page.touch()
        hooks.start.side_effect = lambda *_: self.assertFalse(self.page.exists())
        mai.rollback(CFG, argparse.Namespace(tag=None, with_db=pair, yes=True))
        hooks.backup_pair.assert_called_once_with(CFG, "rescue", "v2")
        hooks.restore.assert_called_once()
        hooks.clear_redis.assert_called_once_with(CFG)
        hooks.start.assert_called_once_with(CFG, "v1")
        self.assertFalse(self.live.exists())
        self.assertEqual(self.accepted.read_text(), "v1")
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_wrong_restore_checksum_fails_before_stopping_or_confirming(self):
        hooks = self.stub_operation(("actual_tag", "prepare", "confirm_restore", "quiesce", "restore"))
        self.patch(database, "postgres", self.fake_dump)
        self.patch(database, "archive_db", Path.read_text)
        pair = database.backup_pair(CFG, "release", "v1")
        (pair / "site.dump").write_text("wrong", encoding="ascii")
        with self.assertRaisesRegex(Error, "SHA256SUMS"):
            mai.rollback(CFG, argparse.Namespace(tag=None, with_db=pair, yes=True))
        hooks.quiesce.assert_not_called()
        hooks.confirm_restore.assert_not_called()
        self.assertTrue(self.live.exists())

    def test_failed_stopped_backup_blocks_deploy_migration(self):
        hooks = self.stub_operation(("actual_tag", "prepare", "start", "backup_pair", "compose",
                                     "gateway_code", "current_images", "assert_stopped"))
        hooks.backup_pair.side_effect = Error("failed dump")
        with self.assertRaisesRegex(Error, "failed dump"):
            mai.deploy(CFG, "v3", staged=False)
        self.assertFalse(self.live.exists())
        self.assertFalse(self.accepted.exists())
        hooks.start.assert_not_called()

    def test_daily_start_removes_password_left_by_interrupted_init(self):
        bootstrap = self.temp / "bootstrap"
        bootstrap.mkdir()
        self.patch(mai, "BOOTSTRAP", bootstrap)
        for name in ("portfolio.bootstrap.enabled", "portfolio.bootstrap.initial-password"):
            (bootstrap / name).touch()
        with mai.owner_bootstrap(None):
            self.assertEqual(list(bootstrap.iterdir()), [])
        self.assertEqual(list(bootstrap.iterdir()), [])

    def test_deploy_retry_cannot_rotate_last_stopped_release_backup(self):
        self.accepted.unlink()
        hooks = self.stub_operation(("actual_tag", "prepare", "start", "compose",
                                     "gateway_code", "current_images", "assert_stopped", "validate_candidate"))
        self.patch(database, "postgres", self.fake_dump)
        self.patch(database, "archive_db", Path.read_text)
        for old in ("v2", None):
            with self.subTest(old=old), tempfile.TemporaryDirectory(dir=self.temp) as directory:
                self.accepted.unlink(missing_ok=True)
                hooks.actual_tag.return_value = old
                with patch.object(database, "STATE", Path(directory)):
                    stable = database.backup_pair(CFG, "release", "v1")
                    mai.deploy(CFG, "v3", staged=True)
                    self.assertEqual(list(stable.parent.glob("release-*")), [stable])
                    rescue, = stable.parent.glob("rescue-*")
                    metadata = json.loads((rescue / "pair.json").read_text())
                    self.assertEqual((metadata["kind"], metadata["version"]), ("rescue", old))

    def test_deploy_stage_and_automatic_open(self):
        for staged in (True, False):
            with self.subTest(staged=staged):
                hooks = self.stub_operation(("actual_tag", "prepare", "start", "backup_pair", "compose",
                                             "gateway_code", "current_images", "assert_stopped", "validate_candidate"))
                self.page.touch()
                hooks.start.side_effect = lambda *_, **kwargs: self.assertFalse(self.page.exists())
                hooks.validate_candidate.side_effect = lambda *_: self.page.touch()
                mai.deploy(CFG, "v3", staged=staged)
                self.assertEqual(self.page.exists(), staged)
                self.assertEqual(self.live.exists(), not staged)
                self.assertEqual(self.accepted.read_text(), "v3")
                hooks.start.assert_called_once_with(CFG, "v3", migrate=True, password=None)

    def test_redis_scan_uses_only_site_prefix(self):
        reset = self.patch(database, "redis", Mock(side_effect=["97", "0"]))
        database.clear_redis(CFG)
        for call, cursor in zip(reset.call_args_list, ("0", "97")):
            self.assertEqual(call.args[3:], ("0", cursor, "mai-portfolio:*"))
            self.assertIn("UNLINK", call.args[2])

    def test_restore_failure_stops_before_second_database(self):
        for filename in ("site.dump", "ai.dump"):
            (self.temp / filename).write_bytes(filename.encode())
        calls = self.patch(database, "postgres", Mock(side_effect=Error("site pg_restore failed")))
        with self.assertRaisesRegex(Error, "site"):
            database.restore(CFG, self.temp)
        calls.assert_called_once()
        self.assertEqual(calls.call_args.args[0], "pg_restore")


if __name__ == "__main__":
    unittest.main()
