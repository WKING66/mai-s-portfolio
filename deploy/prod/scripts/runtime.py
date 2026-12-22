"""单机共用的配置、进度和回环验收。"""
import base64
import os
import re
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / "state"
GATEWAY = Path("/var/lib/mai-prod/gateway")
CACHE = Path("/var/cache/mai-prod-media")
PAGE_CACHE = Path("/var/cache/mai-prod-pages")
PAGE_BYPASS = GATEWAY / "page-cache-bypass"
BOOTSTRAP = Path("/run/mai-prod-bootstrap")
NAMES = ("spring", "ai", "web")
PORTS = dict(zip(NAMES, (9333, 9344, 3000)))
REDIS_PREFIX = "mai-portfolio:"
TAG = r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}"
CHECKS = {
    "spring": "/health/ready", "ai": "/internal/v1/health/ready", "web": "/health/ready",
}
REQUIRED = ("SITE_HOST", "OSS_ENDPOINT", "OSS_BUCKET_NAME", "OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET")
DEFAULTS = {
    "GITHUB_REPO": "WKING66/mai-s-portfolio", "GITHUB_TOKEN": "", "IPV6": "0", "OSS_KEY_PREFIX": "",
    "SITE_DB_NAME": "mai_site", "SITE_DB_USER": "mai_site", "AI_DB_NAME": "mai_ai", "AI_DB_USER": "mai_ai",
}
SECRET_NAMES = ("SITE_DB_PASSWORD", "AI_DB_PASSWORD", "REDIS_PASSWORD", "AI_SERVER_TOKEN",
                "CONFIG_ENCRYPTION_KEY", "MEDIA_PATH_SECRET")
OVERRIDES = ("SITE_ALIAS", "TLS_CERT", "TLS_KEY", "IMPORT_RSA_KEY", *SECRET_NAMES)
redactions = set()


class Error(RuntimeError):
    pass


def say(message):
    print(message, flush=True)


@contextmanager
def step(index, total, title):
    start = time.monotonic()
    say(f"[{index}/{total}] {title}")
    try:
        yield
    except (Error, OSError, ValueError, KeyError, EOFError, KeyboardInterrupt):
        say(f"  失败 ({time.monotonic() - start:.1f}s)")
        raise
    say(f"  完成 ({time.monotonic() - start:.1f}s)")


def clean(output):
    for secret in sorted(redactions, key=len, reverse=True):
        for spelling in (secret, quote(secret, safe=""), secret.replace("'", "''")):
            output = output.replace(spelling, "<redacted>")
    output = re.sub(r"https?://[^\s\"']+\?[^\s\"']+", "<redacted-url>", output)
    return output


def run(*args, env=None, data=None, label=None, target=None, input_file=None, quiet=False, timeout=None):
    """仅在终端输出阶段/心跳及有限尾部，数据库归档流直接写文件。"""
    name = label or Path(args[0]).name
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err, tempfile.TemporaryFile() as stdin:
        if data is not None:
            stdin.write(data)
            stdin.seek(0)
        process = subprocess.Popen(args, env=env, stdin=input_file or stdin, stdout=target or out, stderr=err)
        start = time.monotonic()
        try:
            while True:
                try:
                    code = process.wait(timeout=8 if not quiet else timeout)
                    break
                except subprocess.TimeoutExpired:
                    elapsed = time.monotonic() - start
                    if timeout is not None and elapsed >= timeout:
                        raise Error(f"{name} 超时")
                    say(f"  {name} 进行中（{elapsed:.0f}s）")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        out.seek(0)
        if code:
            for stream in (err, out):
                stream.seek(max(0, stream.seek(0, os.SEEK_END) - 4096))
                excerpt = clean(stream.read().decode("utf-8", errors="replace").strip())
                if excerpt and not quiet:
                    say(excerpt)
            raise Error(f"{name} 失败（退出码 {code}）")
        return out.read() if target is None else b""


def read_env(path):
    # 配置按字面读取，禁止执行 shell 表达式，权限保护外部授权和内部密钥。
    if not path.is_file() or path.stat().st_uid != os.geteuid() or path.stat().st_mode & 0o077:
        raise Error(f"{path.name} 必须是当前运维用户可读的 0600 文件")
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or not re.fullmatch("[A-Z][A-Z0-9_]*", key) or key in values or "\0" in value:
            raise Error(f"{path.name} 含无效或重复键")
        values[key] = value
    return values


def config(values):
    unknown = values.keys() - {*DEFAULTS, *REQUIRED, *OVERRIDES}
    if unknown:
        raise Error(f"未知配置项 {', '.join(sorted(unknown))}")
    cfg = DEFAULTS | values
    for key in REQUIRED:
        if not cfg.get(key):
            raise Error(f"缺少配置 {key}")
    host = cfg["SITE_HOST"]
    cfg.setdefault("SITE_ALIAS", "www." + host)
    for key in ("SITE_HOST", "SITE_ALIAS"):
        if not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}", cfg[key]):
            raise Error(f"域名无效 {key}")
    if host == cfg["SITE_ALIAS"] or cfg["IPV6"] not in ("0", "1"):
        raise Error("两个域名必须不同，IPV6 仅接受 0 或 1")
    for key, filename in (("TLS_CERT", "fullchain.pem"), ("TLS_KEY", "privkey.pem")):
        cfg.setdefault(key, f"/etc/letsencrypt/live/{host}/{filename}")
        if not re.fullmatch(r"/[A-Za-z0-9_./-]+", cfg[key]):
            raise Error(f"证书绝对路径无效 {key}")
    for prefix in ("SITE", "AI"):
        for suffix in ("NAME", "USER"):
            key = f"{prefix}_DB_{suffix}"
            if not re.fullmatch(r"(?!postgres$|template[01]$|pg_)[a-z][a-z0-9_]{0,62}", cfg[key]):
                raise Error(f"数据库标识无效 {key}")
    if any(cfg[f"SITE_DB_{key}"] == cfg[f"AI_DB_{key}"] for key in ("NAME", "USER")):
        raise Error("两个应用必须使用独立数据库及角色")
    for key in ("GITHUB_TOKEN", "AI_SERVER_TOKEN"):
        if cfg.get(key) and not re.fullmatch(r"[A-Za-z0-9_-]+", cfg[key]):
            raise Error(f"令牌字符无效 {key}")
    if "://" not in cfg["OSS_ENDPOINT"]:
        cfg["OSS_ENDPOINT"] = "https://" + cfg["OSS_ENDPOINT"]
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", cfg["GITHUB_REPO"]):
        raise Error("GITHUB_REPO 必须为 owner/repo")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?/?", cfg["OSS_ENDPOINT"]):
        raise Error("OSS_ENDPOINT 必须是 HTTPS 根地址")
    redactions.update(cfg[k] for k in (*SECRET_NAMES, "OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET",
                                       "GITHUB_TOKEN") if cfg.get(k))
    return cfg


def atomic(path, data, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            tmp.chmod(mode)
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)


def compose(cfg, tag, *args, **kwargs):
    # 固定从一份配置派生两个应用的 token 和 URL，不让 Compose 读取同目录 .env。
    key = STATE / "auth.pem"
    public = run("openssl", "pkey", "-in", str(key), "-pubout", "-outform", "DER")
    ai_user, ai_pw, ai_db = (quote(cfg["AI_DB_" + k], safe="") for k in ("USER", "PASSWORD", "NAME"))
    env = {
        **{name: cfg[name] for name in (
            "SITE_DB_NAME", "SITE_DB_USER", "SITE_DB_PASSWORD", "AI_SERVER_TOKEN",
            "CONFIG_ENCRYPTION_KEY", "MEDIA_PATH_SECRET", "REDIS_PASSWORD", "OSS_KEY_PREFIX", *REQUIRED[1:],
        )},
        "PATH": os.environ["PATH"], "RELEASE": tag,
        "SPRING_UID": str(cfg["SPRING_UID"]), "SPRING_GID": str(cfg["SPRING_GID"]),
        "AUTH_RSA_PRIVATE_KEY_PATH": str(key),
        "NUXT_PUBLIC_AUTH_RSA_PUBLIC_KEY": base64.b64encode(public).decode(),
        "DATABASE_URL": f"postgresql://{ai_user}:{ai_pw}@127.0.0.1:5432/{ai_db}",
        "BOOTSTRAP_DIR": str(BOOTSTRAP),
        "NUXT_PUBLIC_SITE_URL": f"https://{cfg['SITE_HOST']}",
    }
    return run("docker", "compose", "--env-file", "/dev/null", "-f", str(ROOT / "docker-compose.yml"),
               *args, env=env, label="Compose " + " ".join(args[:2]), **kwargs)


def curl_code(url, *args):
    try:
        return run("curl", "-q", "--silent", "--noproxy", "*", "--max-time", "4",
                   "--output", "/dev/null", "--write-out", "%{http_code}", *args, url, quiet=True,
                   timeout=6).decode()
    except Error:
        return "000"


def gateway_code(cfg, path="/", port=443, host=None):
    host = host or cfg["SITE_HOST"]
    return curl_code(f"https://{host}{path}", "--connect-to", f"{host}:443:127.0.0.1:{port}")


def ready_code(service):
    return curl_code(f"http://127.0.0.1:{PORTS[service]}{CHECKS[service]}")


def wait_ready(cfg, tag, service):
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        try:
            code = ready_code(service)
        except Error:
            code = "000"
        if code == "200":
            say(f"  {service} ready")
            return
        say(f"  等待 {service} ready，HTTP {code}")
        time.sleep(3)
    say(clean(compose(cfg, tag, "logs", "--no-color", "--tail", "35", service).decode(errors="replace")))
    raise Error(f"{service} 未在 150 秒内就绪")
