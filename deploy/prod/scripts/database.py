"""原子发布双库归档，恢复时保持应用停写。"""
import json
import os
import re
import shutil
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from runtime import Error, REDIS_PREFIX, STATE, run, say

FILES = ("site.dump", "ai.dump", "pair.json")


def postgres(*args, **kwargs):
    return run("runuser", "-u", "postgres", "--", args[0], "-h", "/var/run/postgresql",
               "-p", "5432", "-U", "postgres", *args[1:], label=args[0], **kwargs)


def sql(query, db="postgres", **kwargs):
    return postgres("psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-d", db,
                    data=(query + "\n").encode(), **kwargs).decode().strip()


def databases(cfg):
    for prefix in ("SITE", "AI"):
        db, user, password = (cfg[f"{prefix}_DB_{part}"] for part in ("NAME", "USER", "PASSWORD"))
        yield db, user, password


def assert_stopped(cfg):
    names = ", ".join(f"'{db}'" for db, _, _ in databases(cfg))
    # 两个库无客户端才可创建同点快照，避免直连运维进程仍在写入。
    count = sql(f"SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' "
                f"AND datname IN ({names});")
    if count != "0":
        raise Error(f"目标数据库仍有 {count} 个客户端连接")


def redis(cfg, *args, auth=True):
    env = {"PATH": os.environ["PATH"]}
    if auth:
        env["REDISCLI_AUTH"] = cfg["REDIS_PASSWORD"]
    return run("redis-cli", "--raw", "-h", "127.0.0.1", "-p", "6379", *args, env=env,
               label="Redis " + args[0], quiet=True, timeout=5).decode().strip()


def redis_version(info):
    version = re.search(r"^redis_version:([0-9]+)\.", info, re.M)
    if not version or int(version[1]) < 7:
        raise Error("需要 Redis 7 或更高版本")
    return int(version[1])


def clear_redis(cfg):
    # 游标分批扫描，键名留在 Redis 内部，可精确保留其他应用和特殊字符键。
    script = """
local batch = redis.call('SCAN', ARGV[1], 'MATCH', ARGV[2], 'COUNT', 256)
for _, key in ipairs(batch[2]) do redis.call('UNLINK', key) end
return batch[1]
"""
    cursor = "0"
    while True:
        cursor = redis(cfg, "EVAL", script, "0", cursor, REDIS_PREFIX + "*")
        if not re.fullmatch("[0-9]+", cursor):
            raise Error("清理本站 Redis 键失败")
        if cursor == "0":
            break


def parse_checksums(directory):
    # 只解析清单文本并验证文件名合法且唯一，不引导调用方访问清单外路径。
    manifest = directory / "SHA256SUMS"
    expected = {}
    for line in manifest.read_text(encoding="ascii").splitlines():
        entry = re.fullmatch(r"([a-fA-F0-9]{64}) [ *]([A-Za-z0-9_.-]+)", line)
        if not entry or entry[2] in expected:
            raise Error("SHA256SUMS 格式无效或含重复项目")
        expected[entry[2]] = entry[1].lower()
    return expected


def checksums(directory, names, *, write=False):
    # 只读取约定的文件。清单不能引导校验器访问其他路径。
    manifest = directory / "SHA256SUMS"
    measured = {}
    for name in names:
        output = run("sha256sum", str(directory / name), label=f"校验 {name}")
        measured[name] = output.decode().split(maxsplit=1)[0]
    if write:
        manifest.write_text("".join(f"{value}  {name}\n" for name, value in measured.items()), encoding="ascii")
        return
    if parse_checksums(directory) != measured:
        raise Error("SHA256SUMS 文件集合或摘要不符")


def archive_db(path):
    table = run("pg_restore", "--list", str(path), label=f"读取 {path.name} 归档目录").decode(errors="replace")
    identity = re.search(r"^;\s+dbname:\s+(\S+)\s*$", table, re.M)
    if not identity:
        raise Error(f"{path.name} 缺少归档库名")
    return identity[1]


def backup_pair(cfg, kind, version):
    directory = STATE / "backups"
    directory.mkdir(exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    with tempfile.TemporaryDirectory(prefix=".pending-", dir=directory) as temp:
        staging = Path(temp)
        for filename, (db, _, _) in zip(FILES, databases(cfg)):
            say(f"  归档 {db}")
            with (staging / filename).open("wb") as output:
                postgres("pg_dump", "-Fc", "--lock-wait-timeout=10s", "-d", db, target=output)
            if archive_db(staging / filename) != db:
                raise Error(f"{filename} 的归档库名不符")
        (staging / "pair.json").write_text(json.dumps({
            "time": stamp, "version": version, "kind": kind,
        }) + "\n", encoding="ascii")
        checksums(staging, FILES, write=True)
        published = directory / f"{kind}-{stamp}"
        staging.rename(published)
    say(f"  已发布 {published}")
    # 仅成功发布后才轮换本类归档，恢复前现场快照留给站长处置。
    keep = {"daily": 7, "release": 1}.get(kind)
    if keep is not None:
        for old in sorted(directory.glob(f"{kind}-????????T??????.??????Z"), reverse=True)[keep:]:
            shutil.rmtree(old)
    return published


@contextmanager
def verified_target(cfg, source):
    # 确认后仅使用已校验的本地副本，避免更换输入文件造成两次读取不一致。
    source = Path(source).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix=".restore-", dir=STATE) as directory:
        pair = Path(directory)
        for name in (*FILES, "SHA256SUMS"):
            run("cp", "--", str(source / name), str(pair / name), label=f"暂存 {name}")
        checksums(pair, FILES)
        meta = json.loads((pair / "pair.json").read_text(encoding="ascii"))
        if meta["kind"] not in ("release", "rescue"):
            raise Error("在线每日备份有跨库时间差，双库回滚请选择停写归档")
        for filename, (db, _, _) in zip(FILES, databases(cfg)):
            if archive_db(pair / filename) != db:
                raise Error(f"{filename} 的归档库名与本站不符")
        yield pair, meta


def restore(cfg, pair):
    # 通过 postgres 重建原库和归档属主。仅清理现存对象会残留新版独有表。
    for filename, (db, _, _) in zip(FILES, databases(cfg)):
        say(f"  还原 {db}")
        with (pair / filename).open("rb") as source:
            postgres("pg_restore", "--clean", "--if-exists", "--create", "--exit-on-error",
                     "-d", "postgres", input_file=source)
