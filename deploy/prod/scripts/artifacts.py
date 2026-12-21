"""可信 Release 制品的下载、校验与顺序构建。"""
import json
import tempfile
from pathlib import Path
from urllib.parse import quote

from database import checksums, parse_checksums
from runtime import Error, ROOT, NAMES, run, say

ARTIFACTS = ("spring.jar", "ai.tar.gz", "web.tar.gz")
METADATA = "manifest.json"
ALLOWED_RELEASE_FILES = frozenset((*ARTIFACTS, METADATA))


def release_files(directory):
    # 兼容 CI 4 文件清单（含溯源 manifest.json）与手工/离线 3 文件清单；拒绝任何未知文件或缺失核心制品。
    names = set(parse_checksums(directory))
    if not set(ARTIFACTS).issubset(names) or names - ALLOWED_RELEASE_FILES:
        raise Error("SHA256SUMS 文件集合或摘要不符")
    return (*ARTIFACTS, METADATA) if METADATA in names else ARTIFACTS


def image(tag, service):
    return f"mai-portfolio-prod-{service}:{tag}"


def fetch(url, token, accept, path=None):
    # curl 默认不把 Authorization 转发到另一个主机，保留 Release CDN 的 HTTPS 重定向。
    config = f'header = "Authorization: Bearer {token}"\n'.encode() if token else None
    args = ["curl", "-q", "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "10",
            "--max-time", "900", "--retry", "2", "--header", "Accept: " + accept]
    if token:
        args += ["--config", "-"]
    if path:
        args += ["--output", str(path)]
    return run(*args, url, data=config, label=f"下载 {path.name if path else 'Release 清单'}")


def _pull_asset(api, assets, token, name, destination):
    asset = assets.get(name)
    if type(asset) is not int or asset <= 0:
        raise Error(f"GitHub Release 缺少制品 {name}")
    fetch(f"{api}/assets/{asset}", token, "application/octet-stream", destination / name)


def download(cfg, tag, destination):
    repo = cfg["GITHUB_REPO"]
    token = cfg["GITHUB_TOKEN"]
    tag_url = quote(tag, safe="")
    # 先拉取并校验 SHA256SUMS 白名单，避免异常清单触发大体积制品下载。
    if not token:
        base = f"https://github.com/{repo}/releases/download/{tag_url}"
        fetch(f"{base}/SHA256SUMS", "", "*/*", destination / "SHA256SUMS")
        for name in release_files(destination):
            fetch(f"{base}/{name}", "", "*/*", destination / name)
        return
    api = f"https://api.github.com/repos/{repo}/releases"
    metadata = json.loads(fetch(f"{api}/tags/{tag_url}", token, "application/vnd.github+json"))
    assets = {asset["name"]: asset["id"] for asset in metadata["assets"]}
    _pull_asset(api, assets, token, "SHA256SUMS", destination)
    for name in release_files(destination):
        _pull_asset(api, assets, token, name, destination)


def prepare(cfg, tag, *, reuse=False):
    if reuse and images_exist(tag):
        say("  复用本机回退镜像")
        return
    root = ROOT / "artifacts"
    root.mkdir(exist_ok=True)
    final = root / tag
    if final.is_dir():
        checksums(final, release_files(final))
    else:
        with tempfile.TemporaryDirectory(prefix=".download-", dir=root) as temp:
            candidate = Path(temp)
            download(cfg, tag, candidate)
            checksums(candidate, release_files(candidate))
            candidate.rename(final)
    # 串行构建将峰值留给本机应用。用制品摘要标签拒绝覆盖同 tag 的已有镜像。
    for service, name in zip(NAMES, ARTIFACTS):
        digest = run("sha256sum", str(final / name)).decode().split()[0]
        reference = image(tag, service)
        try:
            existing = run("docker", "image", "inspect", "--format",
                           '{{index .Config.Labels "org.mai-portfolio.artifact"}}',
                           reference, quiet=True, timeout=10).decode().strip()
        except Error:
            existing = None
        if existing is not None:
            if existing != digest:
                raise Error(f"镜像 {reference} 已存在但摘要不同")
            continue
        say(f"  构建 {service}")
        run("docker", "build", "--progress", "plain", "--network", "none",
            "--label", f"org.mai-portfolio.artifact={digest}", "-f",
            str(ROOT.parent / f"test-4c4g/docker/{service}.Dockerfile"), "-t", reference, str(final))


def images_exist(tag):
    try:
        run("docker", "image", "inspect", *(image(tag, service) for service in NAMES), quiet=True, timeout=10)
    except Error:
        return False
    return True
