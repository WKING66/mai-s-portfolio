#!/usr/bin/env bash
# 统一在仓内生产目录执行。敏感值始终通过环境或标准输入传递。
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
unset BASH_ENV ENV DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROJECT_NAME
readonly GATEWAY_DIR=/srv/mai-portfolio/gateway
readonly PG_SOCKET=/var/run/postgresql
die() { printf '[prod] %s\n' "$*" >&2; exit 1; }
compose() { docker compose --env-file /dev/null -f docker-compose.yml "$@"; }
load_config() {
    local validated line
    validated=$(python3 scripts/config.py export) || exit 1
    while IFS= read -r line; do
        export "$line"
    done <<< "$validated"
    SPRING_UID=$(id -u mai-spring) && SPRING_GID=$(id -g mai-spring) ||
        die "Missing dedicated mai-spring account."
    [[ $SPRING_UID != 0 && $SPRING_GID != 0 ]] || die "Spring must use an unprivileged account."
    export SPRING_UID SPRING_GID
    compose config --quiet >/dev/null 2>&1 || die "Compose configuration rejected."
}
lock_state() {
    mkdir -p state/backups
    exec 9>state/operations.lock
    flock -n 9 || die "Another maintenance operation holds the lock."
}
as_postgres() {
    # 宿主本地 peer 管理，不在发版环境持久保存 PostgreSQL 管理员密码。
    runuser -u postgres -- env -i PATH="$PATH" "$@"
}
admin_sql() {
    as_postgres psql -X -At -h "$PG_SOCKET" -p 5432 -U postgres -v ON_ERROR_STOP=1 "$@"
}
database_access() {
    # 与 host 网络应用使用同一回环端点，核对独立库和角色。
    local name=$1 role=$2
    local password=$3 identity
    identity=$(PGPASSWORD="$password" PGCONNECT_TIMEOUT=4 psql -w -X -At \
        -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U "$role" -d "$name" \
        -c "SELECT current_database() || chr(58) || current_user" 2>/dev/null) ||
        die "Application database authentication failed."
    [[ $identity == "$name:$role" ]] || die "Unexpected application database or role."
}
verify_databases() {
    database_access "$SITE_DB_NAME" "$SITE_DB_USER" "$SITE_DB_PASSWORD"
    database_access "$AI_DB_NAME" "$AI_DB_USER" "$AI_DB_PASSWORD"
}
verify_postgres() {
    local version extensions
    version=$(admin_sql -d postgres -c 'SHOW server_version_num')
    [[ $version =~ ^16[0-9]{4}$ ]] || die "PostgreSQL 16 required."
    extensions=$(admin_sql -d "$AI_DB_NAME" -c "
        SELECT count(*) FROM pg_extension
        WHERE (extname = 'vector' AND
            string_to_array(split_part(extversion, '-', 1), '.')::int[] >= ARRAY[0,7])
            OR extname = 'pg_trgm'")
    [[ $extensions == 2 ]] || die "AI database requires pgvector >= 0.7 and pg_trgm."
    [[ $(admin_sql -d "$AI_DB_NAME" -c "SELECT to_regprocedure('public.vector_norm(public.vector)') IS NOT NULL") == t ]] ||
        die "AI database requires public.vector_norm."
}
probe_ready() {
    local target=$1
    if [[ $target == ai || $target == ai-bootstrap ]]; then
        compose exec -T ai python -c "$(cat scripts/probe.py)" "$target"
    else
        python3 scripts/probe.py "$target"
    fi
}
wait_ready() {
    local target=$1 deadline=$((SECONDS + 150))
    while (( SECONDS < deadline )); do
        if probe_ready "$target" >/dev/null 2>&1; then
            return
        fi
        sleep 3
    done
    die "$target readiness failed."
}
redis_local() {
    REDISCLI_AUTH=$REDIS_PASSWORD timeout 5 redis-cli --raw -h 127.0.0.1 -p 6379 "$@"
}
check_redis() {
    local info version
    [[ $(env -u REDISCLI_AUTH timeout 5 redis-cli --raw PING) == NOAUTH* &&
        $(redis_local PING 2>/dev/null) == PONG ]] || die "Redis authentication failed."
    info=$(redis_local INFO server) || die "Redis version unavailable."
    version=$(sed -n 's/^redis_version:\([0-9][0-9]*\)\..*/\1/p' <<< "$info")
    [[ $version =~ ^([7-9]|[1-9][0-9]+)$ ]] || die "Redis 7 or later required."
    [[ $(redis_local CONFIG GET appendonly) == $'appendonly\nyes' &&
        $(redis_local CONFIG GET maxmemory-policy) == $'maxmemory-policy\nnoeviction' ]] ||
        die "Redis AOF and noeviction required."
}
gateway_curl() {
    curl -q --silent --show-error --noproxy '*' --max-time 8 \
        --resolve "${NUXT_PUBLIC_SITE_URL#https://}:443:127.0.0.1" "$@"
}
