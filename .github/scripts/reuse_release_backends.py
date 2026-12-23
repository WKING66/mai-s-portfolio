"""Copy verified Spring/AI assets from an ancestor release for a frontend-only build."""

import argparse
import hashlib
import json
import platform
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


BACKENDS = ("spring.jar", "ai.tar.gz")
MANIFEST = "manifest.json"
CHECKSUMS = "SHA256SUMS"


def command(*args):
    return subprocess.check_output(args, stderr=subprocess.PIPE, timeout=300)


def frontend_only(source, target):
    if source == target:
        return False
    command("git", "merge-base", "--is-ancestor", source, target)
    paths = command("git", "diff", "--no-renames", "--name-only", "-z", source, target, "--")
    return bool(paths) and all(path.startswith(b"mai-portfolio-frontend/") for path in paths[:-1].split(b"\0"))


def verify_assets(directory, tag, sha):
    checksums = {}
    for line in (directory / CHECKSUMS).read_text(encoding="ascii").splitlines():
        entry = re.fullmatch(r"([a-f0-9]{64}) [ *]([a-zA-Z0-9_.-]+)", line)
        if not entry or entry[2] in checksums:
            raise ValueError("invalid source checksum manifest")
        checksums[entry[2]] = entry[1]
    if set(checksums) != {*BACKENDS, MANIFEST, "web.tar.gz"}:
        raise ValueError("unexpected source release assets")
    for name in (*BACKENDS, MANIFEST):
        digest = hashlib.sha256()
        with (directory / name).open("rb") as asset:
            for block in iter(lambda: asset.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != checksums[name]:
            raise ValueError("source asset checksum mismatch")
    manifest = json.loads((directory / MANIFEST).read_text(encoding="utf-8"))
    expected = {"gitSha": sha, "tag": tag, "builtBy": "github-actions",
                "cdManaged": True, "arch": platform.machine()}
    if not isinstance(manifest, dict) or any(manifest.get(key) != value for key, value in expected.items()):
        raise ValueError("source release provenance mismatch")


def reuse_backend_assets(tag, target, destination):
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}", tag):
        return False
    if not re.fullmatch(r"[a-f0-9]{40}", target):
        raise ValueError("target must be a full commit SHA")
    try:
        source = command("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}").decode().strip()
        if not frontend_only(source, target):
            return False
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            command("gh", "release", "download", tag, "--dir", temp,
                    *(arg for name in (*BACKENDS, CHECKSUMS, MANIFEST) for arg in ("--pattern", name)))
            verify_assets(directory, tag, source)
            destination.mkdir(parents=True, exist_ok=True)
            for name in BACKENDS:
                shutil.copyfile(directory / name, destination / name)
    except (OSError, ValueError, subprocess.SubprocessError):
        # 缺少历史发布、提交或有效制品时由 CI 继续完整构建。
        return False
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-tag", required=True)
    parser.add_argument("--target-sha", required=True)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    if reuse_backend_assets(args.source_tag, args.target_sha, args.output_dir):
        print(args.source_tag)


if __name__ == "__main__":
    main()
