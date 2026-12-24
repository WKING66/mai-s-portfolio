"""Copy independently verified artifacts with unchanged build inputs."""

import argparse
import ast
import hashlib
import json
import platform
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


SERVICES = {"spring": "spring.jar", "ai": "ai.tar.gz", "web": "web.tar.gz"}
MANIFEST = "manifest.json"
CHECKSUMS = "SHA256SUMS"


def command(*args):
    return subprocess.check_output(args, stderr=subprocess.PIPE, timeout=300)


def build_service(path):
    # Keep this in step with the input paths and commands in deploy.yml.
    if path == b".github/workflows/deploy.yml":
        return set(SERVICES)
    if re.fullmatch(rb"mai-portfolio-backend/(?:.*?/)?(?:src/main/.+|pom\.xml|\.mvn/.+)", path):
        return {"spring"}
    if re.fullmatch(rb"mai-portfolio-ai-server/(?:app/.+|migrations/.+|alembic\.ini|pyproject\.toml|uv\.lock)", path):
        return {"ai"}
    if path.startswith(b"mai-portfolio-frontend/"):
        name = path.split(b"/", 1)[1]
        if name.startswith((b"app/", b"server/", b"shared/", b"public/", b"nuxt.config.")) or name in (
            b"package.json", b"pnpm-lock.yaml", b"pnpm-workspace.yaml", b".npmrc", b"tsconfig.json",
            b"scripts/check-package-manager.mjs",
        ):
            return {"web"}
    return set()


def java_tokens(data):
    # Java translates Unicode escapes before lexing. Rebuild conservatively for those files.
    if b"\\u" in data:
        return None
    import tree_sitter
    import tree_sitter_java

    parser = tree_sitter.Parser(tree_sitter.Language(tree_sitter_java.language()))
    root = parser.parse(data).root_node
    if root.has_error:
        return None
    tokens = []
    pending = [root]
    while pending:
        node = pending.pop()
        if node.type not in ("line_comment", "block_comment") or node.text.startswith(b"/**"):
            if node.child_count and node.type not in ("string_literal", "character_literal"):
                pending.extend(reversed(node.children))
            else:
                tokens.append((node.type, node.text))
    return tokens


def source_content(path, data):
    if path.startswith(b"mai-portfolio-ai-server/app/") and path.endswith(b".py"):
        return ast.dump(ast.parse(data, type_comments=True))
    if path.startswith(b"mai-portfolio-backend/") and path.endswith(b".java"):
        return java_tokens(data)
    return None


def same_source(path, entry):
    old_mode, new_mode, old_blob, new_blob, status = entry.removeprefix(b":").split()
    if (status != b"M" or old_mode != new_mode or old_mode not in (b"100644", b"100755")
            or not path.endswith((b".java", b".py"))):
        return False
    try:
        prior, candidate = (source_content(path, command("git", "cat-file", "blob", blob.decode("ascii")))
                            for blob in (old_blob, new_blob))
    except (ImportError, SyntaxError, ValueError, subprocess.SubprocessError):
        return False
    return prior is not None and prior == candidate


def unchanged_services(source, target):
    command("git", "merge-base", "--is-ancestor", source, target)
    diff = command("git", "diff", "--no-renames", "--raw", "--no-abbrev", "-z", source, target, "--")
    entries = iter(diff.split(b"\0")[:-1])
    changed = set()
    for entry, path in zip(entries, entries, strict=True):
        owners = build_service(path)
        if owners - changed and not same_source(path, entry):
            changed.update(owners)
    return set(SERVICES) - changed


def verify_release(directory, tag, sha):
    checksums = {}
    for line in (directory / CHECKSUMS).read_text(encoding="ascii").splitlines():
        entry = re.fullmatch(r"([a-f0-9]{64}) [ *]([a-zA-Z0-9_.-]+)", line)
        if not entry or entry[2] in checksums:
            raise ValueError("invalid source checksum manifest")
        checksums[entry[2]] = entry[1]
    if set(checksums) != {MANIFEST, *SERVICES.values()}:
        raise ValueError("unexpected source release assets")
    if digest(directory / MANIFEST) != checksums[MANIFEST]:
        raise ValueError("source manifest checksum mismatch")
    meta = json.loads((directory / MANIFEST).read_text(encoding="utf-8"))
    if not isinstance(meta, dict):
        raise ValueError("invalid source release manifest")
    if (meta.get("gitSha"), meta.get("tag"), meta.get("builtBy"), meta.get("cdManaged"), meta.get("arch")) != (
            sha, tag, "github-actions", True, platform.machine()):
        raise ValueError("source release provenance mismatch")
    workflow_sha = meta.get("workflowSha", sha)
    if not isinstance(workflow_sha, str) or not re.fullmatch(r"[a-f0-9]{40}", workflow_sha):
        raise ValueError("invalid source workflow SHA")
    if workflow_sha != sha and command("git", "diff", "--name-only", sha, workflow_sha,
                                       "--", ".github/workflows/deploy.yml"):
        raise ValueError("source was built with different workflow inputs")
    return checksums


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as asset:
        for block in iter(lambda: asset.read(1024 * 1024), b""):
            checksum.update(block)
    return checksum.hexdigest()


def reuse_release_assets(tag, target, destination):
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}", tag):
        return set()
    if not re.fullmatch(r"[a-f0-9]{40}", target):
        raise ValueError("target must be a full commit SHA")
    try:
        source = command("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}").decode().strip()
        services = unchanged_services(source, target)
        if not services:
            return set()
        assets = [SERVICES[service] for service in sorted(services)]
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            command("gh", "release", "download", tag, "--dir", temp,
                    *(arg for name in (*assets, CHECKSUMS, MANIFEST) for arg in ("--pattern", name)))
            checksums = verify_release(directory, tag, source)
            copied = set()
            for service in sorted(services):
                name = SERVICES[service]
                path = directory / name
                if path.is_file() and digest(path) == checksums[name]:
                    destination.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(path, destination / name)
                    copied.add(service)
    except (OSError, ValueError, subprocess.SubprocessError):
        # 缺少历史发布、提交或有效制品时由 CI 继续完整构建。
        return set()
    return copied


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-tag", required=True)
    parser.add_argument("--target-sha", required=True)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--workflow-sha")
    args = parser.parse_args()
    if args.workflow_sha and args.workflow_sha != args.target_sha:
        if not re.fullmatch(r"[a-f0-9]{40}", args.workflow_sha):
            raise ValueError("workflow must be a full commit SHA")
        try:
            if command("git", "diff", "--name-only", args.target_sha, args.workflow_sha,
                       "--", ".github/workflows/deploy.yml"):
                return
        except subprocess.SubprocessError:
            return
    for service in sorted(reuse_release_assets(args.source_tag, args.target_sha, args.output_dir)):
        print(f"{service}={args.source_tag}")


if __name__ == "__main__":
    main()
