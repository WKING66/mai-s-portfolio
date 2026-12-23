"""可信 Release 制品的下载、校验与顺序构建。"""
import hashlib
import json
import shutil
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


def cached_backends(destination, prior):
    if prior is None:
        return set()
    digests = parse_checksums(destination)
    copied = set()
    for name in ARTIFACTS[:2]:
        path = prior / name
        if not path.is_file():
            continue
        measured = run("sha256sum", str(path), label=f"核对本地制品 {name}").decode().split()[0]
        if measured == digests[name]:
            shutil.copyfile(path, destination / name)
            copied.add(name)
    return copied


def download(cfg, tag, destination, *, prior=None):
    repo = cfg["GITHUB_REPO"]
    token = cfg["GITHUB_TOKEN"]
    tag_url = quote(tag, safe="")
    # 先拉取并校验 SHA256SUMS 白名单，避免异常清单触发大体积制品下载。
    if not token:
        base = f"https://github.com/{repo}/releases/download/{tag_url}"
        fetch(f"{base}/SHA256SUMS", "", "*/*", destination / "SHA256SUMS")
        names = release_files(destination)
        cached = cached_backends(destination, prior)
        for name in (name for name in names if name not in cached):
            fetch(f"{base}/{name}", "", "*/*", destination / name)
        return
    api = f"https://api.github.com/repos/{repo}/releases"
    metadata = json.loads(fetch(f"{api}/tags/{tag_url}", token, "application/vnd.github+json"))
    assets = {asset["name"]: asset["id"] for asset in metadata["assets"]}
    _pull_asset(api, assets, token, "SHA256SUMS", destination)
    names = release_files(destination)
    cached = cached_backends(destination, prior)
    for name in (name for name in names if name not in cached):
        _pull_asset(api, assets, token, name, destination)


def image_metadata(reference):
    try:
        output = run("docker", "image", "inspect", "--format",
                     '{{.Id}} {{index .Config.Labels "org.mai-portfolio.artifact"}} '
                     '{{index .Config.Labels "org.mai-portfolio.recipe"}}',
                     reference, quiet=True, timeout=10).decode().strip()
    except Error:
        # 区分标签不存在与 Docker 查询失败，避免把一次 inspect 超时当作可覆盖旧标签。
        if run("docker", "image", "ls", "--quiet", reference, quiet=True, timeout=10).strip():
            raise
        return None
    image_id, _, labels = output.partition(" ")
    digest, _, recipe = labels.partition(" ")
    return image_id, digest, recipe


def prepare(cfg, tag, *, reuse=False, source=None):
    if reuse and images_exist(tag):
        say("  复用本机回退镜像")
        return
    final = verified_release(cfg, tag, source=source)
    digests = parse_checksums(final)
    changes = {
        service: prepare_image(final, tag, service, digests[name], source)
        for service, name in zip(NAMES, ARTIFACTS)
    }
    return changes == {"spring": "same", "ai": "same", "web": "changed"}


def verified_release(cfg, tag, *, source=None):
    root = ROOT / "artifacts"
    root.mkdir(exist_ok=True)
    final = root / tag
    if final.is_dir():
        checksums(final, release_files(final))
    else:
        with tempfile.TemporaryDirectory(prefix=".download-", dir=root) as temp:
            candidate = Path(temp)
            download(cfg, tag, candidate, prior=root / source if source else None)
            checksums(candidate, release_files(candidate))
            candidate.rename(final)
    return final


def prepare_image(directory, tag, service, digest, source):
    dockerfile = ROOT.parent / f"test-4c4g/docker/{service}.Dockerfile"
    recipe = hashlib.sha256(dockerfile.read_bytes()).hexdigest()
    reference = image(tag, service)
    existing = image_metadata(reference)
    prior = image_metadata(image(source, service)) if source else None
    comparable = prior is not None and prior[2] == recipe and len(prior[1]) == 64
    if existing and (existing[1] != digest or existing[2] not in ("", recipe)):
        raise Error(f"镜像 {reference} 已存在但制品或构建配方摘要不同")
    if comparable and prior[1] == digest:
        if not existing:
            run("docker", "image", "tag", prior[0], reference)
        if not existing or existing[0] == prior[0]:
            return "same"
    if not existing:
        # 串行构建以降低峰值。固定标签绑定制品与 Dockerfile，旧标签继续可回滚。
        say(f"  构建 {service}")
        run("docker", "build", "--progress", "plain", "--network", "none",
            "--label", f"org.mai-portfolio.artifact={digest}",
            "--label", f"org.mai-portfolio.recipe={recipe}",
            "-f", str(dockerfile), "-t", reference, str(directory))
    if comparable and prior[1] != digest:
        return "changed"
    return "unknown"


def images_exist(tag):
    try:
        run("docker", "image", "inspect", *(image(tag, service) for service in NAMES), quiet=True, timeout=10)
    except Error:
        return False
    return True
