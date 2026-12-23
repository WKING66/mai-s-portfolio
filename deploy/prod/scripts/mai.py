"""部署入口。公网只看 live，候选凭据只在完整验活后存在。"""
import argparse
import contextlib
import fcntl
import getpass
import json
import os
import pwd
import re
import shutil
import signal
import sys
from contextlib import contextmanager
from pathlib import Path

from artifacts import image, image_metadata, changed_migrations, prepare
from database import assert_stopped, backup_pair, clear_redis, restore, verified_target
from runtime import (
    BOOTSTRAP, CACHE, GATEWAY, PAGE_CACHE, PAGE_BYPASS, NAMES, ROOT, SECRET_NAMES, STATE, TAG, Error,
    atomic, clean, compose, config, gateway_code, read_env, ready_code, redactions, run, say, step, wait_ready,
)
from setup_host import KEYS, dedicated_user, setup

LIVE = GATEWAY / "live"
ACCEPTED = STATE / "accepted"
HISTORY = STATE / "releases.json"
PENDING = GATEWAY / "release-switch"


def tag_arg(value):
    if not re.fullmatch(TAG, value):
        raise argparse.ArgumentTypeError("tag 只能含 ASCII 字母、数字、点、下划线和短横线")
    return value


def parser():
    root = argparse.ArgumentParser(
        prog="mai",
        description="mai 是单机生产运维入口，用于配置宿主机、发布版本和管理站点。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "常用操作\n"
            "  sudo mai status                 查看站点和三端状态\n"
            "  sudo mai open                   验活后开启公网访问\n"
            "  sudo mai close                  切换到公网 503 维护页\n"
            "  sudo mai deploy v1.2.0          按服务增量更新\n"
            "  sudo mai deploy v1.2.0 --stage  发版后保持维护，隔离验收后执行 sudo mai open\n"
            "  sudo mai cache --clean          清理匿名页面缓存"
        ),
    )
    commands = root.add_subparsers(dest="action", required=True)
    for command, summary, description in (
        ("setup", "配置生产宿主机", "校验数据库和 Redis，准备凭据，安装 Nginx 站点配置及每日备份定时任务。"),
        ("open", "开启公网访问", "复验三端及隔离入口，清理页面缓存，再开启并验证公网访问。"),
        ("close", "切换公网到维护模式", "关闭公网访问并验证 503 维护页，三端服务继续运行，保留隔离入口。"),
        ("backup", "手动备份双库", "顺序在线导出并校验站点库和 AI 库，归档到每日备份。"),
        ("status", "查看站点和三端状态", "显示公网状态、运行版本、三端就绪状态、页面缓存、磁盘、证书及最近备份。"),
    ):
        commands.add_parser(command, help=summary, description=description)
    cache = commands.add_parser(
        "cache", help="管理匿名页面缓存",
        description="清理、旁路、恢复或查看匿名页面缓存，每次选择一项操作。",
    )
    group = cache.add_mutually_exclusive_group(required=True)
    for action, summary in (
        ("clean", "清理页面缓存文件，保留缓存目录、媒体缓存和当前开关。"),
        ("bypass", "先旁路页面缓存，再清理已缓存的页面文件。"),
        ("restore", "解除旁路，恢复匿名页面缓存。"),
        ("status", "查看缓存模式、文件数和字节数。"),
    ):
        group.add_argument("--" + action, dest="operation", action="store_const", const=action, help=summary)
    init = commands.add_parser(
        "init", help="首次部署并引导站长初始化",
        description="首次部署指定版本，交互读取初始站长密码，验活后保留公网 503 维护状态。",
    )
    init.add_argument("tag", type=tag_arg, help="首次部署的发布标签。")
    deploy = commands.add_parser(
        "deploy", help="发布指定版本",
        description="校验发布制品，仅替换变化的服务。迁移输入变化或使用 --full 时停写并归档双库。验活后默认自动开放公网。",
    )
    deploy.add_argument("tag", type=tag_arg, help="待发布版本的发布标签。")
    deploy.add_argument("--stage", action="store_true", help="验活后保持公网 503，隔离验收后用 mai open 开放。")
    deploy.add_argument("--full", action="store_true", help="强制进入 503，停写、归档双库并执行全量部署。")
    rollback = commands.add_parser(
        "rollback", help="回退版本，可同时恢复双库",
        description="仅回退代码时沿用现有双库，验活后自动开放。恢复双库时验活后保持公网 503，等待人工验收。",
    )
    rollback.add_argument(
        "tag", nargs="?", type=tag_arg,
        help="目标发布标签。省略时回到上一公开版本，未通过验活的候选回到最后公开版本；恢复双库时使用归档版本。",
    )
    rollback.add_argument(
        "--with-db", type=Path, metavar="BACKUP_DIR",
        help="从指定的停写归档恢复站点库和 AI 库，覆盖归档后的写入。指定 tag 时须与归档版本一致。",
    )
    rollback.add_argument("--yes", action="store_true", help="跳过双库恢复的交互确认，仅与 --with-db 同用。")
    return root


def page_files():
    # Nginx 仍可能同时淘汰文件，保留分层目录供 worker 复用。
    for path in PAGE_CACHE.rglob("*"):
        if path.is_file():
            yield path


def clean_page_cache():
    count = 0
    if PAGE_CACHE.is_dir():
        with contextlib.suppress(KeyError):
            worker = pwd.getpwnam("www-data")
            os.chown(PAGE_CACHE, worker.pw_uid, worker.pw_gid)
        PAGE_CACHE.chmod(0o700)
        for path in page_files():
            path.unlink(missing_ok=True)
            count += 1
    say(f"已清理 {count} 个页面缓存文件")


def page_status():
    count = size = 0
    for path in page_files():
        with contextlib.suppress(FileNotFoundError):
            size += path.stat().st_size
            count += 1
    mode = "BYPASS" if PAGE_BYPASS.is_file() or PENDING.is_file() else "ACTIVE"
    say(f"页面缓存 {mode} files={count} bytes={size}")


def cache_command(operation):
    if operation == "bypass":
        # 在清盘前先阻止新请求读写，显式修正严格 umask 下的遍历权限。
        GATEWAY.mkdir(mode=0o755, parents=True, exist_ok=True)
        GATEWAY.parent.chmod(0o755)
        GATEWAY.chmod(0o755)
        atomic(PAGE_BYPASS, b"bypass\n", 0o644)
    if operation == "restore":
        PAGE_BYPASS.unlink(missing_ok=True)
    if operation in ("clean", "bypass"):
        clean_page_cache()
    page_status()


def marker(path):
    return path.read_text(encoding="ascii").strip() if path.is_file() else None


def history():
    return json.loads(HISTORY.read_text(encoding="ascii")) if HISTORY.exists() else {}


def current_images(cfg, tag, *, include_stopped=False):
    options = ["--all"] if include_stopped else []
    ids = compose(cfg, tag, "ps", *options, "-q", *NAMES).decode().split()
    if not ids:
        return set()
    return set(run("docker", "inspect", "--format", "{{.Config.Image}}", *ids).decode().splitlines())


def actual_tag(cfg):
    versions = history()
    refs = current_images(cfg, "inspect", include_stopped=True)
    creation_tags = {ref.rpartition(":")[2] for ref in refs}
    candidates = (marker(ACCEPTED), marker(LIVE), versions.get("current"), versions.get("previous"),
                  *sorted(creation_tags))
    for tag in dict.fromkeys(candidates):
        if tag and release_matches(cfg, tag):
            return tag
    return None


def containers(cfg, tag, *, include_stopped=False):
    options = ["--all"] if include_stopped else []
    ids = compose(cfg, tag, "ps", *options, "-q", *NAMES).decode().split()
    if not ids:
        return {}
    details = run(
        "docker", "inspect", "--format",
        '{{index .Config.Labels "com.docker.compose.service"}} {{.Image}} {{.Config.Image}} '
        '{{index .Config.Labels "com.docker.compose.config-hash"}}', *ids,
    ).decode().splitlines()
    return {service: (image_id, reference, config_hash)
            for service, image_id, reference, config_hash in (line.split(" ", 3) for line in details)}


def release_matches(cfg, tag, *, include_stopped=False):
    # 未替换的容器保留创建时的引用，以不可变镜像 ID 匹配整套发布。
    running = containers(cfg, tag, include_stopped=include_stopped)
    if set(running) != set(NAMES):
        return False
    return all((meta := image_metadata(image(tag, service))) and meta[0] == running[service][0]
               for service in NAMES)


def compose_matches(cfg, tag, *, running=None):
    if running is None:
        running = containers(cfg, tag)
    if set(running) != set(NAMES):
        return False
    for service, (_, reference, config_hash) in running.items():
        creation_tag = reference.rpartition(":")[2]
        output = compose(cfg, creation_tag, "config", "--hash", service).decode().split()
        if output != [service, config_hash]:
            return False
    return True


def require_maintenance(cfg):
    if gateway_code(cfg) != "503" or gateway_code(cfg, "/healthz") != "503":
        raise Error("回环 HTTPS 未确认 503，检查证书和 Nginx 配置")


def quiesce(cfg, tag):
    # 先阻断新请求、撤销验收凭据，再停止容器和确认双库停写。
    LIVE.unlink(missing_ok=True)
    ACCEPTED.unlink(missing_ok=True)
    require_maintenance(cfg)
    compose(cfg, tag, "stop", "-t", "45", *NAMES)
    if current_images(cfg, tag):
        raise Error("应用容器尚未全部停止")
    assert_stopped(cfg)
    # 隔离探活与公网共用首页键，必须冷启动验证新版本。
    clean_page_cache()


@contextmanager
def owner_bootstrap(password):
    # 正常退出立即清除一次性配置。进程被强制终止后，下次启动也先清掉遗留文件。
    files = {BOOTSTRAP / "portfolio.bootstrap.initial-password": password,
             BOOTSTRAP / "portfolio.bootstrap.enabled": "true"}
    with contextlib.ExitStack() as cleanup:
        for path in files:
            path.unlink(missing_ok=True)
            cleanup.callback(path.unlink, missing_ok=True)
        if password is not None:
            redactions.add(password)
            if not BOOTSTRAP.is_dir():
                raise Error("引导目录未安装，请先完成 setup")
            for path, value in files.items():
                atomic(path, value.encode(), 0o640)
                os.chown(path, 0, BOOTSTRAP.stat().st_gid)
        yield


def resume_service(cfg, tag, service, changes):
    if service in changes:
        compose(cfg, tag, "up", "-d", "--no-deps", "--force-recreate", service)
    else:
        compose(cfg, tag, "start", service)
    wait_ready(cfg, tag, service)


def start(cfg, tag, *, migrate=False, password=None, changes=None):
    if migrate:
        say("  执行 AI Alembic 迁移")
        compose(cfg, tag, "run", "--rm", "--no-deps", "-T", "ai", "python", "-m", "alembic", "upgrade", "head")
    if changes is not None:
        with owner_bootstrap(None):
            resume_service(cfg, tag, "spring", changes)
        for service in ("ai", "web"):
            resume_service(cfg, tag, service, changes)
        return
    # 首次 Spring 仍运行 prod，Flyway 完成后才创建 owner。清除引导配置后重建 Spring。
    with owner_bootstrap(password):
        compose(cfg, tag, "up", "-d", "--force-recreate", "spring")
        wait_ready(cfg, tag, "spring")
    if password is not None:
        say("  使用日常配置重建 Spring")
        compose(cfg, tag, "up", "-d", "--force-recreate", "spring")
        wait_ready(cfg, tag, "spring")
    compose(cfg, tag, "up", "-d", "ai", "web")
    for service in ("ai", "web"):
        wait_ready(cfg, tag, service)


def validate_candidate(cfg, tag):
    if not release_matches(cfg, tag):
        raise Error("运行中的三端版本与候选不一致")
    for service in NAMES:
        wait_ready(cfg, tag, service)
    for path in ("/?mai-check=1", "/api/v1/profile", "/healthz"):
        if gateway_code(cfg, path, port=8443) != "200":
            raise Error(f"隔离 HTTPS 验收失败 {path}")


def pending_release():
    return json.loads(PENDING.read_text(encoding="ascii")) if PENDING.exists() else {}


def stage_full_recovery(tag):
    # A full recovery can change the databases. Replace the incremental journal
    # before any operation that could make the old release unsafe to reopen.
    atomic(PENDING, json.dumps({"full_recovery": tag}).encode())
    LIVE.unlink(missing_ok=True)
    ACCEPTED.unlink(missing_ok=True)
    # Flush the journal and the public marker removal before starting database work.
    with PENDING.open("rb") as journal:
        os.fsync(journal.fileno())
    gateway_directory = os.open(PENDING.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(gateway_directory)
    finally:
        os.close(gateway_directory)


def ready_full_recovery(cfg, tag):
    if not compose_matches(cfg, tag):
        raise Error("完整恢复后的 Compose 配置校验失败")
    require_maintenance(cfg)
    atomic(ACCEPTED, tag.encode())
    atomic(PENDING, json.dumps({"full_recovery": tag, "ready": True}).encode())


def open_gate(cfg):
    tag = marker(ACCEPTED)
    full_recovery = False
    if PENDING.exists():
        pending = pending_release()
        full_recovery = isinstance(pending, dict) and bool(pending.get("full_recovery"))
        if not full_recovery:
            raise Error("上一次增量切换未完成，请先执行 deploy 或 rollback 恢复")
        if pending.get("ready") is not True or tag != pending["full_recovery"]:
            LIVE.unlink(missing_ok=True)
            raise Error("完整恢复尚未通过隔离验活，请先完成分阶段重建或双库恢复")
    if not tag:
        raise Error("没有通过完整验收的候选，请先完成 init、deploy 或 rollback")
    if marker(LIVE) != tag:
        require_maintenance(cfg)
    try:
        validate_candidate(cfg, tag)
        if full_recovery and not compose_matches(cfg, tag):
            raise Error("隔离验活后的 Compose 配置已变化")
        publish(cfg, tag, refresh=marker(LIVE) != tag)
        if full_recovery:
            PENDING.unlink()
    except (Error, OSError, KeyboardInterrupt):
        LIVE.unlink(missing_ok=True)
        raise


def publish(cfg, tag, *, refresh):
    versions = history()
    prior = versions.get("current")
    if tag != prior:
        versions = {"current": tag, "previous": prior}
    try:
        if refresh:
            clean_page_cache()
        atomic(LIVE, (tag + "\n").encode(), 0o644)
        if gateway_code(cfg) != "200" or gateway_code(cfg, "/healthz") != "200":
            raise Error("公网 HTTPS 首页或 healthz 未通过")
        atomic(HISTORY, json.dumps(versions).encode())
    except (Error, OSError, KeyboardInterrupt):
        LIVE.unlink(missing_ok=True)
        raise
    say(f"  {tag} 已开放")


def changed_services(cfg, tag):
    running = containers(cfg, tag)
    changes = []
    for service in NAMES:
        target = image_metadata(image(tag, service))
        if target is None:
            raise Error(f"缺少 {tag} 的 {service} 镜像")
        if service not in running or running[service][0] != target[0]:
            changes.append(service)
    return changes


def replace_services(cfg, tag, changes):
    if changes:
        compose(cfg, tag, "up", "-d", "--no-deps", "--force-recreate", *changes)


def accept(cfg, tag, *, staged, refresh):
    validate_candidate(cfg, tag)
    if staged and refresh:
        clean_page_cache()
    atomic(ACCEPTED, tag.encode())
    if staged:
        require_maintenance(cfg)
        say("  公网保持 503，验收后执行 mai open")
    else:
        publish(cfg, tag, refresh=refresh)


def compose_hashes(cfg, tag):
    # Only ask Compose for hashes. The rendered configuration contains secrets.
    output = compose(cfg, tag, "config", "--hash", "*", quiet=True).decode().splitlines()
    return dict(line.split() for line in output)


def recovery_services(cfg, tag):
    running = containers(cfg, tag)
    hashes = compose_hashes(cfg, tag)
    if set(hashes) != set(NAMES) or not compose_matches(cfg, tag, running=running):
        raise Error("无法记录已验收的三端 Compose 配置")
    return {service: {"image": image_id, "reference": reference, "running": config_hash,
                      "restore": hashes[service]}
            for service, (image_id, reference, config_hash) in running.items()}


def verify_recovery_targets(cfg, tag, saved):
    if not isinstance(saved, dict) or set(saved) != set(NAMES):
        raise Error("中断记录缺少已验收的三端配置哈希")
    hashes = {service: data["restore"] for service, data in saved.items()}
    if compose_hashes(cfg, tag) != hashes:
        raise Error("当前 Compose 配置与中断前已验收配置不同")
    for service, data in saved.items():
        metadata = image_metadata(image(tag, service))
        if not metadata or metadata[0] != data["image"]:
            raise Error(f"{service} 的恢复镜像与中断前不同")


def verify_recovered_containers(cfg, tag, saved, *, replacing=()):
    running = containers(cfg, tag)
    for service in set(NAMES) - set(replacing):
        data = saved[service]
        original = (data["image"], data["reference"], data["running"])
        restored = (data["image"], image(tag, service), data["restore"])
        if running.get(service) not in (original, restored):
            raise Error(f"{service} 容器与中断前已验收配置不同")


def recover_release(cfg, *, staged=False):
    if not PENDING.exists():
        return
    try:
        prior = pending_release()
    except (OSError, ValueError):
        prior = {}
    if isinstance(prior, dict) and prior.get("full_recovery"):
        LIVE.unlink(missing_ok=True)
        if prior.get("ready") is True and marker(ACCEPTED) == prior["full_recovery"]:
            raise Error("完整恢复正在等待隔离验收，确认后执行 mai open")
        ACCEPTED.unlink(missing_ok=True)
        raise Error("完整恢复未完成，请重试 mai deploy <tag> --full --stage，"
                    "或执行 mai rollback --with-db <backup> 恢复双库")
    try:
        old = prior["tag"]
        keep_closed = staged or not prior["live"]
        saved = prior.get("services")
        verify_recovery_targets(cfg, old, saved)
        changes = changed_services(cfg, old)
        verify_recovered_containers(cfg, old, saved, replacing=changes)
        if keep_closed:
            LIVE.unlink(missing_ok=True)
            require_maintenance(cfg)
        replace_services(cfg, old, changes)
        verify_recovered_containers(cfg, old, saved)
        # Restore the published history before reopening the old release.
        atomic(HISTORY, json.dumps(prior["history"]).encode())
        accept(cfg, old, staged=keep_closed, refresh=True)
        PENDING.unlink()
        say(f"  已恢复 {old}")
        return True
    except (Error, OSError, ValueError, KeyError, TypeError, AttributeError, KeyboardInterrupt) as error:
        LIVE.unlink(missing_ok=True)
        ACCEPTED.unlink(missing_ok=True)
        raise Error(f"增量切换恢复失败，已关闭公网：{error}。"
                    "恢复原配置后重试，或指定已知版本执行 mai deploy <tag> --full --stage，"
                    "隔离验收后再运行 mai open。") from error


def switch_release(cfg, tag, old, changes, *, staged):
    live = marker(LIVE)
    if tag == old and not changes and (not staged or not live):
        accept(cfg, tag, staged=staged, refresh=not live)
        return
    if changes and gateway_code(cfg, "/_mai-release-switch", port=8443) != "204":
        raise Error("网关缺少发布缓存旁路，请先执行 mai setup")
    # The journal also tells Nginx to bypass page cache until validation and cleanup finish.
    saved = recovery_services(cfg, old)
    atomic(PENDING, json.dumps({"tag": old, "target": tag, "history": history(), "live": live == old,
                               "services": saved}).encode())
    try:
        if staged:
            LIVE.unlink(missing_ok=True)
            require_maintenance(cfg)
        if changes:
            ACCEPTED.unlink(missing_ok=True)
        replace_services(cfg, tag, changes)
        accept(cfg, tag, staged=staged, refresh=bool(changes or not live))
        PENDING.unlink()
    except (Error, OSError, ValueError, KeyboardInterrupt):
        recover_release(cfg)
        raise


def can_switch(cfg, old):
    return bool(old and old == marker(ACCEPTED) and marker(LIVE) in (None, old)
                and release_matches(cfg, old) and compose_matches(cfg, old))


def deploy(cfg, tag, *, staged, password=None, full=False):
    full_recovery = full and staged
    with step(1, 6, f"准备并验证 {tag} 制品"):
        if full_recovery:
            stage_full_recovery(tag)
            require_maintenance(cfg)
        else:
            recover_release(cfg, staged=staged)
        old = actual_tag(cfg)
        prepare(cfg, tag, source=old)
        backup_kind = "release" if old and old == marker(ACCEPTED) else "rescue"
    changes = NAMES if full_recovery else None
    migrations = {"spring", "ai"}
    if not full and password is None and can_switch(cfg, old):
        changes = changed_services(cfg, tag)
        migrations = changed_migrations(old, tag, changes)
        if not migrations:
            with step(2, 2, "按服务切换并验活"):
                switch_release(cfg, tag, old, changes, staged=staged)
            return
    with step(2, 6, "切 503 并停止应用写入"):
        quiesce(cfg, tag)
    with step(3, 6, "归档发版前停写双库"):
        backup_pair(cfg, backup_kind, old)
    with step(4, 6, "迁移数据库并启动三端"):
        options = {"changes": changes} if changes is not None else {}
        start(cfg, tag, migrate="ai" in migrations, password=password, **options)
    with step(5, 6, "核验三端和隔离 HTTPS"):
        validate_candidate(cfg, tag)
        if full_recovery:
            ready_full_recovery(cfg, tag)
        else:
            atomic(ACCEPTED, tag.encode())
    with step(6, 6, "确认公网状态"):
        if staged:
            require_maintenance(cfg)
            say("  公网保持 503，验收后执行 mai open")
        else:
            open_gate(cfg)


def confirm_restore(meta, yes):
    say(f"  目标 {meta['time']}（UTC），版本 {meta['version']}。此后双库写入将被覆盖。")
    if not yes and input("  输入 restore 继续 > ") != "restore":
        raise Error("已取消双库恢复")


def rollback(cfg, args):
    recovery_with_db = bool(args.with_db and PENDING.exists())
    if not recovery_with_db and recover_release(cfg) and not args.tag:
        return
    with validated_rollback(cfg, args) as (tag, pair):
        if recovery_with_db:
            stage_full_recovery(tag)
        old = actual_tag(cfg)
        changes = None
        if not pair and can_switch(cfg, old):
            changes = changed_services(cfg, tag)
            if not changed_migrations(old, tag, changes):
                switch_release(cfg, tag, old, changes, staged=False)
                return
        rollback_from_target(cfg, tag, pair, old, changes=changes, recovery_with_db=recovery_with_db)


@contextmanager
def validated_rollback(cfg, args):
    with contextlib.ExitStack() as resources:
        with step(1, 5, "校验恢复目标及回退镜像"):
            pair = None
            if args.with_db:
                pair, meta = resources.enter_context(verified_target(cfg, args.with_db))
                tag = args.tag or meta["version"]
                if not tag or tag != meta["version"] or not re.fullmatch(TAG, tag):
                    raise Error("双库回滚必须匹配归档记录的版本")
                prepare(cfg, tag, reuse=True)
                confirm_restore(meta, args.yes)
            else:
                versions = history()
                opened = versions.get("current")
                tag = args.tag or versions.get("previous" if opened == marker(ACCEPTED) else "current")
                if not tag:
                    raise Error("没有可用的上一版，请指定 tag")
                prepare(cfg, tag, reuse=True)
        yield tag, pair


def rollback_from_target(cfg, tag, pair, old, *, changes=None, recovery_with_db=False):
    with step(2, 5, "切 503 并确认停写"):
        quiesce(cfg, tag)
    with step(3, 5, "处理双库和本站缓存"):
        if pair:
            backup_pair(cfg, "rescue", old)
            restore(cfg, pair)
            clear_redis(cfg)
            # 恢复旧记录可能改变公开性，移除本站专用缓存目录内的旧正文。
            for path in CACHE.iterdir():
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink()
        else:
            say("  仅回退代码，沿用现有数据库")
        # 两种回滚都会切换构建资源哈希。
        clean_page_cache()
    with step(4, 5, "启动目标版本并验活"):
        options = {"changes": changes} if changes is not None else {}
        start(cfg, tag, **options)
        validate_candidate(cfg, tag)
        if recovery_with_db:
            ready_full_recovery(cfg, tag)
        else:
            atomic(ACCEPTED, tag.encode())
    with step(5, 5, "确认回退后的公网状态"):
        if pair:
            require_maintenance(cfg)
            say("  公网保持 503，抽查恢复内容后执行 mai open")
        else:
            open_gate(cfg)


def status(cfg):
    live = marker(LIVE)
    public = "切换中，请求仍转发" if live and PENDING.exists() else ("开放 " + live if live else "维护")
    say(f"公网状态 {public}，HTTPS HTTP {gateway_code(cfg)}")
    say(f"运行版本 {actual_tag(cfg) or '无匹配发布'}，已验候选 {marker(ACCEPTED) or '无'}")
    if PENDING.exists():
        say("存在发布恢复记录，请按 deploy、rollback 或 open 的提示完成隔离恢复与验收")
    for service in NAMES:
        try:
            code = ready_code(service)
        except Error:
            code = "000"
        say(f"{service}: {'ready' if code == '200' else '未就绪 HTTP ' + code}")
    page_status()
    pages = [str(PAGE_CACHE)] if PAGE_CACHE.is_dir() else []
    say(run("df", "-h", str(STATE), str(CACHE), *pages).decode().strip())
    say(run("openssl", "x509", "-enddate", "-noout", "-in", cfg["TLS_CERT"]).decode().strip())
    for kind in ("daily", "release", "rescue"):
        recent = max((STATE / "backups").glob(f"{kind}-*"), default=None)
        say(f"最近 {kind} 备份 {recent.name if recent else '无'}（UTC）")


def dispatch(cfg, args):
    if args.action == "deploy":
        deploy(cfg, args.tag, staged=args.stage, full=args.full)
    elif args.action == "init":
        if not sys.stdin.isatty():
            raise Error("mai init 需要交互终端输入站长密码")
        password = getpass.getpass("初始站长密码（隐藏输入）> ")
        if len(password) < 12 or len(password.encode()) > 190:
            raise Error("站长密码须至少 12 字符且最多 190 UTF-8 字节")
        deploy(cfg, args.tag, staged=True, password=password)
    elif args.action == "rollback":
        if args.yes and not args.with_db:
            raise Error("--yes 只用于确认 --with-db 恢复")
        rollback(cfg, args)
    elif args.action == "backup":
        with step(1, 2, "读取备份来源版本"):
            tag = marker(ACCEPTED)
        with step(2, 2, "归档和校验每日双库备份"):
            backup_pair(cfg, "daily", tag)
    elif args.action == "open":
        with step(1, 1, "复验候选并开放"):
            open_gate(cfg)
    else:
        status(cfg)


def main(args):
    if os.geteuid() != 0:
        raise Error("请使用 sudo mai")
    os.umask(0o077)
    # 紧急旁路独立于发版锁和应用配置。
    if args.action == "cache":
        return cache_command(args.operation)
    STATE.mkdir(exist_ok=True)
    # 一个锁覆盖操作、备份与候选凭据，避免并行发版破坏备份时点。
    with (STATE / "operations.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Error("另一个 mai 操作正在执行") from None
        if args.action == "close":
            with step(1, 1, "关闭公网并验证 503"):
                LIVE.unlink(missing_ok=True)
                if PENDING.exists():
                    prior = pending_release()
                    if not prior.get("full_recovery"):
                        atomic(PENDING, json.dumps(prior | {"live": False}).encode())
                require_maintenance(config(read_env(ROOT / ".env")))
            return
        cfg = config(read_env(ROOT / ".env"))
        saved = read_env(KEYS) if KEYS.exists() else {}
        if args.action == "setup":
            setup(cfg, saved)
            return
        if any(not saved.get(key) for key in SECRET_NAMES):
            raise Error("请先完成 mai setup")
        cfg = config(cfg | saved)
        cfg.update(dedicated_user())
        dispatch(cfg, args)


def interrupted(*_):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    try:
        main(parser().parse_args())
    except (Error, OSError, ValueError, KeyError, EOFError, KeyboardInterrupt) as error:
        say("mai 失败 · " + (clean(str(error)) or "操作中断"))
        if not LIVE.exists():
            say("  公网放行标记不存在")
        sys.exit(1)
