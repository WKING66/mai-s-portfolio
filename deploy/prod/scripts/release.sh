#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/backup.sh"

# 资产先在有足够资源的构建环境打包。维护窗口内逐个组装运行镜像。
assets() (
    cd "artifacts/$RELEASE"
    sha256sum spring.jar ai.tar.gz web.tar.gz | cmp -s - SHA256SUMS
)
build_images() (
    local work service artifact
    work=$(mktemp -d state/build.XXXXXXXX)
    trap 'rm -f -- "$work"/{spring.jar,ai.tar.gz,web.tar.gz}; rmdir -- "$work"' EXIT
    for service in spring ai web; do
        artifact=$service.tar.gz
        [[ $service != spring ]] || artifact=spring.jar
        cp -- "artifacts/$RELEASE/$artifact" "$work/$artifact"
        docker build --network none --label org.mai-portfolio.deployment=prod \
            -f "../test-4c4g/docker/$service.Dockerfile" \
            -t "mai-portfolio-prod-$service:$RELEASE" "$work"
        rm -- "$work/$artifact"
    done
)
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
check_writers_stopped() {
    local active sessions
    active=$(compose ps --status running -q spring ai web)
    [[ -z $active ]] || die "Application containers still running."
    sessions=$(admin_sql -c "SELECT count(*) FROM pg_stat_activity
        WHERE datname IN ('$SITE_DB_NAME', '$AI_DB_NAME') AND backend_type = 'client backend'")
    [[ $sessions == 0 ]] || die "Database client sessions remain."
}
check_old_targets() {
    local ids service key expected actual
    for service in spring ai; do
        ids=$(compose ps --status running -q "$service")
        [[ -n $ids ]] || continue
        case "$service" in
            spring) key=SPRING_DATASOURCE_DRUID_URL; expected="jdbc:postgresql://postgres:5432/$SITE_DB_NAME" ;;
            ai) key=DATABASE_URL; expected="postgresql://$AI_DB_USER:$AI_DB_PASSWORD@postgres:5432/$AI_DB_NAME" ;;
        esac
        actual=$(compose exec -T "$service" sh -ec 'tr "\000" "\n" < /proc/1/environ' |
            sed -n "s/^$key=//p") || die "Cannot read previous database configuration."
        if [[ $service == ai ]]; then
            # 比较实际目标库与固定网络地址。允许维护窗口内同步更换数据库密码。
            actual=${actual##*@}
            expected=${expected##*@}
        fi
        [[ $actual == "$expected" ]] || die "Previous application database target differs."
    done
}
gateway_status() {
    curl -q --silent --noproxy '*' --max-time 8 --output /dev/null --write-out '%{http_code}' \
        --resolve "${NUXT_PUBLIC_SITE_URL#https://}:443:127.0.0.1" "$NUXT_PUBLIC_SITE_URL$1"
}

[[ $# == 0 || ($# == 1 && $1 == --dry-run) ]] || die "Usage: release.sh [--dry-run]"
load_config
assets || die "Release artifacts missing or checksums differ."
if [[ ${1:-} == --dry-run ]]; then
    printf '[prod] Configuration, key material, Compose and release asset checks passed.\n'
    exit
fi
lock_state
[[ ! -e state/pending ]] || die "Previous release requires operator recovery."
verify_databases
check_redis
check_old_targets
compose run --rm --no-deps -T validate >/dev/null 2>&1 ||
    die "Container configuration validation failed."
# 用候选 TLS 和完整模板执行 Nginx 自检，线上网关此时不受影响。
compose run --rm --no-deps -T nginx nginx -t >/dev/null 2>&1 ||
    die "Candidate Nginx configuration rejected."

# 进入维护后任何错误都撤回放行标记。保留配对备份与候选记录供恢复。
trap 'status=$?; if (( status != 0 )); then rm -f state/gateway/live; printf "[prod] Maintenance retained. Inspect state/pending.\n" >&2; fi' EXIT
trap 'exit 1' HUP INT TERM
rm -f state/gateway/live
printf '%s\n' "$RELEASE" > state/pending
compose up -d --no-deps --force-recreate nginx
deadline=$((SECONDS + 20))
until [[ $(gateway_status /) == 503 && $(gateway_status /healthz) == 503 ]]; do
    (( SECONDS < deadline )) || die "Gateway did not enter maintenance mode."
    sleep 1
done
compose stop -t 45 spring ai web
check_writers_stopped
backup_pair
build_images

# Alembic 先升级 AI 库。Flyway 随 Java 启动、在其 readiness 放行前完成。
compose run --rm --no-deps -T ai python -m alembic upgrade head >/dev/null 2>&1 ||
    die "AI migration failed."
compose up -d spring
wait_ready spring
compose up -d ai web
for service in ai web; do wait_ready "$service"; done

# Java 的实际 PID 1 配置走管道，AI 的配置从其 PID 1 读取。只输出验收结果。
compose exec -T spring cat /proc/1/environ |
    compose exec -T ai python -c "$(cat scripts/probe.py)" contracts
printf '%s\n' "$RELEASE" > state/gateway/live.next
mv -T state/gateway/live.next state/gateway/live
[[ $(gateway_status /healthz) == 200 ]] || die "Public readiness check failed."
# Retention needs the actual previous cutover, including after a failed candidate.
previous=$(cat state/active-release 2>/dev/null || true)
if [[ $previous =~ ^[a-f0-9]{40}$ && $previous != "$RELEASE" ]]; then
    printf '%s\n' "$previous" > state/previous-release
fi
printf '%s\n' "$RELEASE" > state/active-release.next
mv -T state/active-release.next state/active-release
rm -- state/pending
printf '[prod] Release %s active.\n' "$RELEASE"
