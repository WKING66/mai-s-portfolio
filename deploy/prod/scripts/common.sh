#!/usr/bin/env bash
# 统一在仓内生产目录执行。敏感值始终通过环境或标准输入传递。
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
unset BASH_ENV ENV DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROJECT_NAME
die() { printf '[prod] %s\n' "$*" >&2; exit 1; }
compose() { docker compose --env-file /dev/null -f docker-compose.yml "$@"; }
load_config() {
    local validated line
    validated=$(python3 scripts/config.py export) || exit 1
    while IFS= read -r line; do
        export "$line"
    done <<< "$validated"
    compose config --quiet >/dev/null 2>&1 || die "Compose configuration rejected."
}
lock_state() {
    mkdir -p state/backups
    install -d -m 0755 state/gateway
    exec 9>state/operations.lock
    flock -n 9 || die "Another maintenance operation holds the lock."
}
admin_sql() {
    compose exec -T postgres psql -X -At -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
}
database_access() {
    # 从容器网络身份走 TCP 鉴权，核对两套应用使用的库和角色。
    local name=$1 role=$2
    local password=$3 identity
    identity=$(printf '%s\n' "$password" | compose exec -T postgres sh -ec '
        IFS= read -r PGPASSWORD
        export PGPASSWORD PGCONNECT_TIMEOUT=4
        exec psql -X -At -v ON_ERROR_STOP=1 -h postgres -U "$1" -d "$2" \
            -c "SELECT current_database() || chr(58) || current_user"
    ' sh "$role" "$name" 2>/dev/null) || die "Application database authentication failed."
    [[ $identity == "$name:$role" ]] || die "Unexpected application database or role."
}
verify_databases() {
    database_access postgres postgres "$PG_ADMIN_PASSWORD"
    database_access "$SITE_DB_NAME" "$SITE_DB_USER" "$SITE_DB_PASSWORD"
    database_access "$AI_DB_NAME" "$AI_DB_USER" "$AI_DB_PASSWORD"
}
probe_ready() {
    local target=$1 code
    code=$(cat scripts/probe.py)
    if [[ $target == ai ]]; then
        compose exec -T ai python -c "$code" "$target"
    else
        # Independent checks still report accurately when the AI container is down.
        docker run --rm --pull never --memory 48m --network mai-portfolio-prod_default \
            python:3.12-slim python -c "$code" "$target"
    fi
}
check_redis() {
    local result
    result=$(printf '%s\n' "$REDIS_PASSWORD" | compose exec -T redis sh -ec '
        IFS= read -r REDISCLI_AUTH
        export REDISCLI_AUTH
        exec redis-cli -h redis PING
    ' 2>/dev/null) || die "Redis authentication failed."
    [[ $result == PONG ]] || die "Redis authentication failed."
}
