#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

dump_database() {
    local db=$1 target=$2 details
    as_postgres pg_dump -h "$PG_SOCKET" -p 5432 -U postgres --lock-wait-timeout=10s -Fc -d "$db" > "$target" ||
        die "PostgreSQL dump failed."
    [[ -s $target ]] || die "Empty PostgreSQL archive."
    details=$(pg_restore --list < "$target") || die "PostgreSQL archive listing failed."
    [[ $(awk '/^;[[:space:]]+dbname:/ {print $3}' <<< "$details") == "$db" ]] ||
        die "Unexpected archive database."
}
backup_pair() (
    # 调用方通过命令替换取配对路径，Bash 不一定继承 errexit。每步显式中止，仅清理创建成功的目录。
    local work pair timestamp
    work=$(mktemp -d state/backups/.pending.XXXXXXXX) || die "Could not create backup staging directory."
    trap 'rm -f -- "$work"/{site.dump,ai.dump,SHA256SUMS,databases}; rmdir -- "$work"' EXIT
    timestamp=$(date -u +%Y%m%dT%H%M%SZ) || die "Could not timestamp backup."
    pair="state/backups/pair-$timestamp-${work##*.}"
    dump_database "$SITE_DB_NAME" "$work/site.dump"
    dump_database "$AI_DB_NAME" "$work/ai.dump"
    printf '%s\n%s\n' "$SITE_DB_NAME" "$AI_DB_NAME" > "$work/databases" || die "Could not record database identities."
    (cd "$work" && sha256sum site.dump ai.dump databases > SHA256SUMS && sha256sum -c --status SHA256SUMS) ||
        die "Could not create or verify backup checksums."
    mv -T -- "$work" "$pair" || die "Could not publish backup pair."
    trap - EXIT
    printf '%s\n' "$pair"
)

verify_pair() {
    local name=$1
    [[ $name =~ ^pair-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}$ ]] || die "Invalid backup pair name."
    # 重算固定清单，校验文件不能将读操作引向其他路径。
    (
        cd "state/backups/$name" || exit 1
        sha256sum site.dump ai.dump databases | cmp -s - SHA256SUMS
    ) || die "Backup checksum mismatch."
    printf '%s\n%s\n' "$SITE_DB_NAME" "$AI_DB_NAME" | cmp -s - "state/backups/$name/databases" ||
        die "Backup database identities differ from production configuration."
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    [[ $# == 0 ]] || die "Usage: backup.sh"
    load_config
    lock_state
    verify_databases
    pair=$(backup_pair) || die "Daily backup failed. Success marker was not updated."
    printf '[prod] Complete backup %s\n' "$pair"
    # 巡检只认定时备份成功，发布备份不会掩盖 cron 失效。
    touch state/daily-backup.next
    mv -T state/daily-backup.next state/daily-backup
fi
