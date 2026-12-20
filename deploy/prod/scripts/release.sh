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
check_writers_stopped() {
    local active sessions
    active=$(compose ps --status running -q spring ai web)
    [[ -z $active ]] || die "Application containers still running."
    sessions=$(admin_sql -d postgres -c "SELECT count(*) FROM pg_stat_activity
        WHERE datname IN ('$SITE_DB_NAME', '$AI_DB_NAME') AND backend_type = 'client backend'")
    [[ $sessions == 0 ]] || die "Database client sessions remain."
}
check_old_targets() {
    local ids service key expected actual
    for service in spring ai; do
        ids=$(compose ps --status running -q "$service")
        [[ -n $ids ]] || continue
        case "$service" in
            spring) key=SPRING_DATASOURCE_DRUID_URL; expected="jdbc:postgresql://127.0.0.1:5432/$SITE_DB_NAME" ;;
            ai) key=DATABASE_URL; expected="127.0.0.1:5432/$AI_DB_NAME" ;;
        esac
        actual=$(compose exec -T "$service" sh -ec 'tr "\000" "\n" < /proc/1/environ' |
            sed -n "s/^$key=//p") || die "Cannot read previous database configuration."
        if [[ $service == ai ]]; then
            # 比较实际目标库与固定网络地址。允许维护窗口内同步更换数据库密码。
            actual=${actual##*@}
        fi
        [[ $actual == "$expected" ]] || die "Previous application database target differs."
    done
}
gateway_status() {
    gateway_curl --output /dev/null --write-out '%{http_code}' "$NUXT_PUBLIC_SITE_URL$1"
}
gateway_health_is() {
    local status=$1 body=$2 actual
    actual=$(gateway_curl --write-out '\n%{http_code}' "$NUXT_PUBLIC_SITE_URL/healthz") || return 1
    [[ $actual == "$body"$'\n'"$status" ]]
}

check_contracts() {
    # Java 的实际 PID 1 配置走管道，AI 的配置从其 PID 1 读取。只输出验收结果。
    compose exec -T spring cat /proc/1/environ |
        compose exec -T ai python -c "$(cat scripts/probe.py)" contracts
}
require_maintenance() {
    local deadline=$((SECONDS + 20))
    until [[ $(gateway_status /) == 503 ]] && gateway_health_is 503 '{"status":"unavailable"}'; do
        (( SECONDS < deadline )) || die "Gateway did not enter maintenance mode."
        sleep 1
    done
}
start_candidate() {
    compose up -d spring
    wait_ready spring
    if [[ ${1:-} == --bootstrap ]]; then
        # 空库缺少模型路由和公开资料，只在维护窗口允许 AI 引导配置与存活检查。
        compose -f compose.bootstrap.yml up -d ai web
        wait_ready ai-bootstrap
        wait_ready web-bootstrap
        return
    fi
    compose up -d ai web
    for service in ai web; do wait_ready "$service"; done
}

mode=${1:-}
[[ $# -le 1 ]] || die "Pass one release mode."
case "$mode" in
    ""|--dry-run|--no-cutover|--bootstrap|--cutover) ;;
    *) die "Usage: release.sh [--dry-run|--no-cutover|--bootstrap|--cutover]" ;;
esac
load_config
if [[ $mode != --cutover ]]; then
    assets || die "Release artifacts missing or checksums differ."
fi
if [[ $mode == --dry-run ]]; then
    printf '[prod] Configuration, key material, Compose and release asset checks passed.\n'
    exit
fi
lock_state
if [[ $mode == --cutover ]]; then
    [[ ! -e $GATEWAY_DIR/live && ! -L $GATEWAY_DIR/live && -f state/pending ]] ||
        die "Cutover requires a staged release in maintenance."
    grep -Fxq "candidate=$RELEASE" state/pending && grep -Fxq 'staged=1' state/pending ||
        die "No staged candidate matches RELEASE."
else
    [[ ! -e state/pending ]] || die "Previous release requires operator recovery or cutover."
    if [[ $mode == --bootstrap ]]; then
        [[ ! -e state/active-release && ! -e $GATEWAY_DIR/live && ! -L $GATEWAY_DIR/live ]] ||
            die "Bootstrap requires a first release in maintenance."
    fi
fi
[[ -d $GATEWAY_DIR && -r $GATEWAY_DIR/maintenance.html ]] || die "Host gateway is not installed."
nginx -t >/dev/null 2>&1 || die "Host Nginx configuration rejected."
verify_databases
verify_postgres
check_redis
check_old_targets
# 在进入维护前验证最终应用 UID/GID 可读认证私钥。
setpriv --reuid "$SPRING_UID" --regid "$SPRING_GID" --clear-groups \
    test -r "$AUTH_RSA_PRIVATE_KEY_PATH" || die "Spring cannot read its mounted private key."

# 接管放行标记后，任何失败都保留维护与候选备份。
trap 'status=$?; if (( status != 0 )); then rm -f "$GATEWAY_DIR/live"; printf "[prod] Maintenance retained. Inspect state/pending.\n" >&2; fi' EXIT
trap 'exit 1' HUP INT TERM
if [[ $mode == --cutover ]]; then
    require_maintenance
    previous=$(sed -n 's/^previous=//p' state/pending)
    # 用标准 Compose 配置收口临时初始化覆盖，再验实际运行配置与业务契约。
    start_candidate
else
    previous=$(cat state/active-release 2>/dev/null || true)
    printf 'candidate=%s\nprevious=%s\n' "$RELEASE" "$previous" > state/pending
    rm -f -- "$GATEWAY_DIR/live"
    require_maintenance
    compose stop -t 45 spring ai web
    check_writers_stopped
    pair=$(backup_pair) || die "Stopped-writer backup failed. No migrations were attempted."
    printf 'backup=%s\n' "${pair##*/}" >> state/pending
    printf '[prod] Complete stopped-writer backup %s\n' "$pair"
    build_images

    # Alembic 先升级 AI 库。Flyway 随 Java 启动、在其 readiness 放行前完成。
    compose run --rm --no-deps -T ai python -m alembic upgrade head >/dev/null 2>&1 ||
        die "AI migration failed."
    start_candidate "$mode"
    if [[ $mode == --bootstrap || $mode == --no-cutover ]]; then
        # 空库先完成迁移与 readiness，业务契约延后到显式切流。
        if [[ $mode == --no-cutover ]]; then check_contracts; fi
        require_maintenance
        printf 'staged=1\n' >> state/pending
        printf '[prod] Release %s staged in maintenance. Run release.sh --cutover when ready.\n' "$RELEASE"
        exit
    fi
fi
check_contracts
# 网关放行前先匹配媒体交付模式，避免直连部署意外命中旧缓存。
touch "$GATEWAY_DIR/media-direct"
if [[ $MEDIA_DELIVERY_MODE == proxy ]]; then
    rm -- "$GATEWAY_DIR/media-direct"
fi
printf '%s\n' "$RELEASE" > "$GATEWAY_DIR/live.next"
chmod 0644 "$GATEWAY_DIR/live.next"
mv -T "$GATEWAY_DIR/live.next" "$GATEWAY_DIR/live"
gateway_health_is 200 '{"status":"ok"}' || die "Public readiness check failed."
# Retention needs the actual previous cutover, including after a failed candidate.
if [[ $previous =~ ^[a-f0-9]{40}$ && $previous != "$RELEASE" ]]; then
    printf '%s\n' "$previous" > state/previous-release
    cp -- state/pending state/rollback.next
    mv -T state/rollback.next state/rollback
fi
printf '%s\n' "$RELEASE" > state/active-release.next
mv -T state/active-release.next state/active-release
rm -- state/pending
printf '[prod] Release %s active.\n' "$RELEASE"
