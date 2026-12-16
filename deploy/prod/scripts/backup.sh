#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

dump_database() {
    local db=$1 target=$2 details
    compose exec -T postgres pg_dump -U postgres --lock-wait-timeout=10s -Fc -d "$db" > "$target"
    [[ -s $target ]] || die "Empty PostgreSQL archive."
    details=$(compose exec -T postgres pg_restore --list < "$target")
    [[ $(awk '/^;[[:space:]]+dbname:/ {print $3}' <<< "$details") == "$db" ]] ||
        die "Unexpected archive database."
}
backup_pair() (
    # 只将完整配对原子发布。失败的临时目录不算每日成功备份。
    local work pair
    work=$(mktemp -d state/backups/.pending.XXXXXXXX)
    trap 'rm -f -- "$work"/{site.dump,ai.dump,SHA256SUMS,databases}; rmdir -- "$work"' EXIT
    pair="state/backups/pair-$(date -u +%Y%m%dT%H%M%SZ)-${work##*.}"
    dump_database "$SITE_DB_NAME" "$work/site.dump"
    dump_database "$AI_DB_NAME" "$work/ai.dump"
    printf '%s\n%s\n' "$SITE_DB_NAME" "$AI_DB_NAME" > "$work/databases"
    (cd "$work"; sha256sum site.dump ai.dump databases > SHA256SUMS; sha256sum -c --status SHA256SUMS)
    mv -T -- "$work" "$pair"
    trap - EXIT
    printf '[prod] Complete backup %s\n' "$pair"
)

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    [[ $# == 0 ]] || die "Usage: backup.sh"
    load_config
    lock_state
    verify_databases
    backup_pair
    # 巡检只认定时备份成功，发布备份不会掩盖 cron 失效。
    touch state/daily-backup.next
    mv -T state/daily-backup.next state/daily-backup
fi
