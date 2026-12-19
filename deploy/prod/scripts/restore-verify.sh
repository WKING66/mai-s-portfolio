#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/backup.sh"
[[ $# == 1 ]] || die "Usage: restore-verify.sh <pair-directory-name>"
load_config
lock_state
verify_pair "$1"
pair="state/backups/$1"

# 使用同版本宿主二进制与扩展，单独的数据目录和仅 postgres 可访问的 socket。
# 禁用 TCP 和归档钩子，演练从不连接生产实例。
pg_bin=/usr/lib/postgresql/16/bin
sandbox=$(mktemp -d /var/tmp/mai-restore.XXXXXXXX)
cleanup() {
    if as_postgres "$pg_bin/pg_ctl" -D "$sandbox/data" status >/dev/null 2>&1; then
        as_postgres "$pg_bin/pg_ctl" -D "$sandbox/data" -m fast -w stop >/dev/null ||
            die "Restore sandbox stop failed. Retained $sandbox."
    fi
    rm -rf -- "$sandbox"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
chown postgres:postgres "$sandbox"
as_postgres "$pg_bin/initdb" -D "$sandbox/data" --auth-local=peer --auth-host=reject >/dev/null
as_postgres "$pg_bin/pg_ctl" -D "$sandbox/data" -l "$sandbox/server.log" -w -t 45 \
    -o "-c listen_addresses='' -c unix_socket_directories='$sandbox' -c shared_buffers=32MB -c max_connections=10" \
    start >/dev/null
for db in site ai; do
    as_postgres "$pg_bin/createdb" -h "$sandbox" -p 5432 -U postgres "verify_$db"
    as_postgres "$pg_bin/pg_restore" -h "$sandbox" -p 5432 -U postgres \
        --exit-on-error --single-transaction \
        --no-owner --no-privileges -d "verify_$db" < "$pair/$db.dump"
done
printf '[prod] Both archives restored into isolated verification databases.\n'
