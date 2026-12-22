"""一次性准备底座、固定密钥、Nginx 与每日定时备份。"""
import base64
import grp
import os
import pwd
import re
import secrets
import time
from pathlib import Path
from string import Template

from database import databases, redis, redis_version, sql
from runtime import BOOTSTRAP, CACHE, GATEWAY, PAGE_CACHE, ROOT, SECRET_NAMES, STATE, Error, atomic, gateway_code, redactions, run, step

NGINX = ROOT / "nginx"
SITE_CONF = Path("/etc/nginx/conf.d/mai-prod.conf")
KEYS = STATE / "secrets.env"


def render_gateway(cfg):
    # 递归内联固定片段，整套站点用一个文件替换，避免 reload 读到一半新配置。
    def expand(name):
        value = (NGINX / name).read_text(encoding="utf-8")
        return re.sub(r"^[ \t]*include mai-media/([a-z-]+\.conf);[ \t]*$",
                      lambda match: expand(match[1]).rstrip(), value, flags=re.M)

    ipv6 = cfg["IPV6"] == "1"
    return Template(expand("site.conf.template")).safe_substitute(
        **cfg, GATEWAY=str(GATEWAY), CACHE=str(CACHE), PAGE_CACHE=str(PAGE_CACHE),
        IPV6_HTTP="listen [::]:80;" if ipv6 else "",
        IPV6_HTTPS="listen [::]:443 ssl;" if ipv6 else "",
    )


def dedicated_user():
    try:
        user = pwd.getpwnam("mai-spring")
    except KeyError as error:
        raise Error("请先创建专用系统用户 mai-spring，再运行 setup") from error
    web_gid = grp.getgrnam("www-data").gr_gid
    if not user.pw_uid or user.pw_gid in (0, web_gid):
        raise Error("mai-spring 必须使用独立的非特权用户组")
    if web_gid in os.getgrouplist(user.pw_name, user.pw_gid):
        raise Error("请先移除 mai-spring 的 www-data 附加组")
    return {"SPRING_UID": user.pw_uid, "SPRING_GID": user.pw_gid}


def ensure_keys(cfg, saved):
    if saved:
        if not (STATE / "auth.pem").is_file():
            raise Error("认证私钥丢失，请从备份恢复 auth.pem")
        if any(cfg.get(key) and cfg[key] != saved.get(key) for key in SECRET_NAMES):
            raise Error("现有内部凭据不同，请恢复原有凭据后再执行 setup")
        return saved
    generated = {key: cfg.get(key) or secrets.token_urlsafe(36) for key in SECRET_NAMES}
    generated["MEDIA_PATH_SECRET"] = cfg.get("MEDIA_PATH_SECRET") or secrets.token_hex(32)
    generated["CONFIG_ENCRYPTION_KEY"] = (
        cfg.get("CONFIG_ENCRYPTION_KEY") or base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()
    )
    path = STATE / "auth.pem"
    if not path.exists():
        if cfg.get("IMPORT_RSA_KEY"):
            atomic(path, Path(cfg["IMPORT_RSA_KEY"]).read_bytes())
        else:
            pem = run("openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048")
            atomic(path, pem)
    atomic(KEYS, "".join(f"{key}={value}\n" for key, value in generated.items()).encode())
    return generated


def provision_pg(cfg):
    if not re.fullmatch(r"16[0-9]{4}", sql("SHOW server_version_num;")):
        raise Error("需要宿主 PostgreSQL 16")
    if sql("SHOW listen_addresses;") != "127.0.0.1":
        raise Error("PostgreSQL 必须只监听 127.0.0.1")
    for db, user, password in databases(cfg):
        role = sql(f"SELECT rolname FROM pg_roles WHERE rolname = '{user}';")
        owner = sql(f"SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '{db}';")
        if not role and not owner:
            # 建新库时同步设置生成的口令。已存在的一对只验证，避免重置存量角色。
            literal = password.replace("'", "''")
            sql(f"SET standard_conforming_strings = on;\nCREATE ROLE {user} LOGIN PASSWORD '{literal}';")
            sql(f"CREATE DATABASE {db} OWNER {user};")
        elif owner != user or role != user:
            raise Error(f"{db} 与 {user} 的现有归属不一致")
        result = run("psql", "-XAtw", "-h", "127.0.0.1", "-U", user, "-d", db,
                     "-c", "SELECT current_user", env={"PATH": os.environ["PATH"], "PGPASSWORD": password,
                                                      "PGCONNECT_TIMEOUT": "5"}, label=f"认证 {db}")
        if result.decode().strip() != user:
            raise Error(f"{db} 角色认证失败")
    sql("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;\n"
        "CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;", cfg["AI_DB_NAME"])
    installed = sql("""
SELECT count(*) FROM pg_extension e JOIN pg_namespace n ON e.extnamespace = n.oid
WHERE n.nspname = 'public' AND (extname = 'pg_trgm' OR (extname = 'vector' AND
    string_to_array(split_part(extversion, '-', 1), '.')::int[] >= ARRAY[0,7]));
""", cfg["AI_DB_NAME"])
    if installed != "2":
        raise Error("AI 库 public schema 需 pgvector >= 0.7 和 pg_trgm")


def provision_redis(cfg):
    unauthenticated = redis(cfg, "PING", auth=False)
    if unauthenticated == "PONG":
        bind = redis(cfg, "CONFIG", "GET", "bind", auth=False).splitlines()[-1].split()
        if not bind or set(bind) - {"127.0.0.1", "::1", "-::1"}:
            raise Error("Redis 必须只监听回环")
        # 新实例将持久凭据同步写回原配置，口令通过 stdin 交给 redis-cli。
        ping = run("redis-cli", "--raw", "-x", "CONFIG", "SET", "requirepass",
                   data=cfg["REDIS_PASSWORD"].encode(), label="配置 Redis 认证").strip()
        if ping != b"OK" or redis(cfg, "CONFIG", "REWRITE") != "OK":
            raise Error("Redis 认证写回失败，请检查配置权限和 requirepass")
    if not redis(cfg, "PING", auth=False).startswith("NOAUTH") or redis(cfg, "PING") != "PONG":
        raise Error("Redis 认证失败，请导入现有口令")
    version = redis_version(redis(cfg, "INFO", "server"))
    bind = redis(cfg, "CONFIG", "GET", "bind").splitlines()[-1].split()
    if not bind or set(bind) - {"127.0.0.1", "::1", "-::1"}:
        raise Error("Redis 必须只监听回环")
    if (redis(cfg, "CONFIG", "GET", "appendonly") != "appendonly\nyes" or
            redis(cfg, "CONFIG", "GET", "maxmemory-policy") != "maxmemory-policy\nnoeviction"):
        raise Error("Redis 需要 appendonly yes 和 maxmemory-policy noeviction")
    print(f"  Redis {version} 认证及持久化配置通过", flush=True)


def gateway(cfg):
    GATEWAY.mkdir(mode=0o755, parents=True, exist_ok=True)
    # 运维入口的 umask 077 保护秘密。Nginx worker 仍需遍历网关目录。
    GATEWAY.parent.chmod(0o755)
    GATEWAY.chmod(0o755)
    atomic(GATEWAY / "maintenance.html", (NGINX / "maintenance.html").read_bytes(), 0o644)
    CACHE.mkdir(mode=0o700, parents=True, exist_ok=True)
    user = pwd.getpwnam("www-data")
    os.chown(CACHE, user.pw_uid, user.pw_gid)
    CACHE.chmod(0o700)
    PAGE_CACHE.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(PAGE_CACHE, user.pw_uid, user.pw_gid)
    PAGE_CACHE.chmod(0o700)
    old = SITE_CONF.read_bytes() if SITE_CONF.exists() else None
    atomic(SITE_CONF, render_gateway(cfg).encode(), 0o644)
    try:
        run("nginx", "-t")
        run("systemctl", "reload", "nginx")
        expected = "200" if (GATEWAY / "live").is_file() else "503"
        # systemctl 发出 reload 信号后，旧 worker 可能短暂接收下一次请求。
        for attempt in range(3):
            observed = (gateway_code(cfg), gateway_code(cfg, "/healthz"),
                        gateway_code(cfg, host=cfg["SITE_ALIAS"]), gateway_code(cfg, "/internal", port=8443))
            if observed == (expected, expected, "308", "404"):
                break
            print(f"  等待 Nginx 新配置 {attempt + 1}/3，首页/健康/别名/隔离 HTTP {observed}", flush=True)
            time.sleep(1)
        else:
            raise Error("HTTPS、站点维护页、别名跳转或回环隔离入口检查失败")
    except (Error, OSError, KeyboardInterrupt):
        if old is None:
            SITE_CONF.unlink()
        else:
            atomic(SITE_CONF, old, 0o644)
        run("systemctl", "reload", "nginx")
        raise


def setup(cfg, saved):
    with step(1, 4, "准备固定密钥和引导目录"):
        cfg.update(dedicated_user())
        cfg.update(ensure_keys(cfg, saved))
        redactions.update(cfg[key] for key in SECRET_NAMES)
        key = STATE / "auth.pem"
        os.chown(key, 0, cfg["SPRING_GID"])
        key.chmod(0o640)
        atomic(Path("/etc/tmpfiles.d/mai-prod.conf"),
               f"d {BOOTSTRAP} 0750 root {cfg['SPRING_GID']} -\n".encode(), 0o644)
        run("systemd-tmpfiles", "--create", "/etc/tmpfiles.d/mai-prod.conf")
    with step(2, 4, "检查 PostgreSQL 双库和 Redis"):
        provision_pg(cfg)
        provision_redis(cfg)
    with step(3, 4, "安装并验收 HTTPS 网关"):
        gateway(cfg)
    with step(4, 4, "安装每日备份"):
        launcher = str(ROOT / "scripts/mai")
        if not re.fullmatch(r"/[A-Za-z0-9_./-]+", launcher):
            raise Error("安装路径需为不含空格及 shell 特殊字符的绝对路径")
        atomic(Path("/etc/cron.d/mai-prod"),
               f"PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\n17 3 * * * root {launcher} backup\n".encode(),
               0o644)
