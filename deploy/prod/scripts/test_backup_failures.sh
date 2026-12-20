#!/usr/bin/env bash
# 执行实际备份和发版入口，只替换外部命令。所有状态写入临时目录。
set -euo pipefail
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export REAL_MKTEMP REAL_MV REAL_SHA256SUM
REAL_MKTEMP=$(command -v mktemp)
REAL_MV=$(command -v mv)
REAL_SHA256SUM=$(command -v sha256sum)
mkdir -p "$fixture/bin" "$fixture/scripts" "$fixture/gateway" "$fixture/artifacts/candidate"
for script in common backup release; do
    sed 's/\r$//' "$scripts/$script.sh" > "$fixture/scripts/$script.sh"
done
sed -i 's|^readonly GATEWAY_DIR=.*|readonly GATEWAY_DIR=$FIXTURE/gateway|' "$fixture/scripts/common.sh"

export FIXTURE=$fixture FAULT REDIS_VERSION=7.0.0
cat > "$fixture/bin/command" <<'SH'
#!/usr/bin/env bash
set -eu
case "${0##*/}" in
    python3)
        printf '%s\n' RELEASE=candidate SITE_DB_NAME=site AI_DB_NAME=ai SITE_DB_USER=site AI_DB_USER=ai \
            SITE_DB_PASSWORD=fixture AI_DB_PASSWORD=fixture REDIS_PASSWORD=fixture \
            AUTH_RSA_PRIVATE_KEY_PATH=/unused NUXT_PUBLIC_SITE_URL=https://site.invalid MEDIA_DELIVERY_MODE=proxy
        ;;
    id) printf '10001\n' ;;
    runuser)
        shift 6
        exec "$@"
        ;;
    psql)
        while [[ $1 != -d ]]; do shift; done
        case "${*:2}" in
            *current_database*) printf '%s:%s\n' "$2" "$2" ;;
            *server_version_num*) echo 160016 ;;
            *pg_extension*) echo 2 ;;
            *vector_norm*) echo t ;;
            *pg_stat_activity*) echo 0 ;;
        esac
        ;;
    pg_dump)
        # 即使失败也留下非空、可被列表命令读取的输出。
        printf '%s\n' "${@: -1}"
        [[ $FAULT != dump || ${@: -1} != ai ]]
        ;;
    pg_restore) read -r name; printf '; dbname: %s\n' "$name" ;;
    mktemp)
        if [[ $FAULT == mkdir && $* == *backups/.pending* ]]; then
            printf '%s\n' "$FIXTURE/decoy"
            exit 61
        fi
        exec "$REAL_MKTEMP" "$@"
        ;;
    sha256sum)
        if [[ $FAULT == check && $1 == -c ]]; then exit 62; fi
        "$REAL_SHA256SUM" "$@"
        [[ $FAULT != checksum || $1 != site.dump ]]
        ;;
    mv)
        if [[ $FAULT == move && $* == *backups/.pending* ]]; then exit 63; fi
        exec "$REAL_MV" "$@"
        ;;
    docker)
        if [[ " $* " == *" run "* && " $* " == *" alembic "* ]]; then
            touch "$FIXTURE/migration-attempted"
            [[ $FAULT == none ]] || exit 64
        fi
        if [[ " $* " == *"-f compose.bootstrap.yml up "* ]]; then
            touch "$FIXTURE/bootstrap-started"
        fi
        if [[ " $* " == *" up "* ]]; then
            printf '%s\n' "${*: -2}" >> "$FIXTURE/started"
        fi
        if [[ ${@: -1} == ai-bootstrap ]]; then
            [[ -e $FIXTURE/bootstrap-started && ! -e $FIXTURE/gateway/live ]]
        fi
        if [[ ${@: -1} == contracts ]]; then
            touch "$FIXTURE/contracts-attempted"
            [[ ! -e $FIXTURE/gateway/live && ! -e $FIXTURE/contracts-rejected ]]
        fi
        ;;
    redis-cli)
        case "$*" in
            *"INFO server") printf '# Server\r\nredis_version:%s\r\n' "$REDIS_VERSION" ;;
            *"CONFIG GET appendonly") printf 'appendonly\nyes\n' ;;
            *"CONFIG GET maxmemory-policy") printf 'maxmemory-policy\nnoeviction\n' ;;
            *PING) [[ -v REDISCLI_AUTH ]] && echo PONG || echo NOAUTH ;;
        esac
        ;;
    curl)
        if [[ -f $FIXTURE/gateway/live ]]; then
            printf '{"status":"ok"}\n200'
        elif [[ ${@: -1} == */healthz ]]; then
            printf '{"status":"unavailable"}\n503'
        else
            printf '503'
        fi
        ;;
    nginx|setpriv) ;;
    *) exit 65 ;;
esac
SH
chmod +x "$fixture/bin/command"
for command in python3 id runuser psql pg_dump pg_restore mktemp sha256sum mv docker redis-cli curl nginx setpriv; do
    ln -s command "$fixture/bin/$command"
done
export PATH="$fixture/bin:$PATH"
cd "$fixture"
touch gateway/maintenance.html
(
    cd artifacts/candidate
    touch spring.jar ai.tar.gz web.tar.gz
    "$REAL_SHA256SUM" spring.jar ai.tar.gz web.tar.gz > SHA256SUMS
)

exercise_failure() {
    local entry=$1 expected=$2
    rm -f -- state/pending migration-attempted
    touch gateway/live
    if bash "scripts/$entry.sh" > failure.log 2>&1; then
        printf 'Unexpected success for %s with %s\n' "$entry" "$FAULT" >&2
        return 1
    fi
    grep -Fq "$expected" failure.log || return 1
    ! grep -q 'Complete .*backup' failure.log || return 1
    [[ $(stat -c %Y state/daily-backup) == "$marker_time" && ! -e migration-attempted ]] || return 1
    [[ -z $(find state/backups -mindepth 1 -maxdepth 1 -print -quit) ]] || return 1
    [[ $(cat decoy/site.dump) == untouched ]] || return 1
    if [[ $entry == release ]]; then
        [[ -f state/pending && ! -f gateway/live ]] || return 1
        ! grep -q '^backup=' state/pending || return 1
    fi
}

mkdir -p state decoy
printf 'untouched\n' > decoy/site.dump
touch -t 200001010000 state/daily-backup
marker_time=$(stat -c %Y state/daily-backup)
for FAULT in dump mkdir checksum check move; do
    case "$FAULT" in
        dump) expected='PostgreSQL dump failed.' ;;
        mkdir) expected='Could not create backup staging directory.' ;;
        checksum|check) expected='Could not create or verify backup checksums.' ;;
        move) expected='Could not publish backup pair.' ;;
    esac
    for entry in backup release; do
        if ! exercise_failure "$entry" "$expected"; then
            printf 'Failed: %s with %s\n' "$entry" "$FAULT" >&2
            cat failure.log >&2
            exit 1
        fi
    done
done
FAULT=none bash scripts/backup.sh
[[ $(stat -c %Y state/daily-backup) != "$marker_time" ]]
[[ -n $(find state/backups -name SHA256SUMS -print -quit) ]]
printf 'Backup and release failure injection passed.\n'

# 验证发布入口控制真实标记文件，外部容器、探针和数据库以命令替身隔离。
touch scripts/probe.py
rm -- state/pending
for REDIS_VERSION in 6.2.0 invalid; do
    if FAULT=none bash scripts/release.sh --bootstrap > failure.log 2>&1; then
        exit 1
    fi
    grep -Fq 'Redis 7 or later required.' failure.log
    [[ ! -e state/pending && ! -e gateway/live ]]
done
REDIS_VERSION=8.0.5
export FAULT=none
if bash scripts/release.sh --cutover > failure.log 2>&1; then exit 1; fi
grep -Fq 'requires a staged release' failure.log

for mode in --bootstrap --no-cutover; do
    rm -f -- state/active-release started migration-attempted contracts-attempted bootstrap-started
    bash scripts/release.sh "$mode"
    [[ $(cat started) == $'-d spring\nai web' && -f migration-attempted ]]
    grep -Fxq 'staged=1' state/pending
    [[ ! -e gateway/live && ! -e state/active-release ]]
    if [[ $mode == --bootstrap ]]; then
        [[ ! -e contracts-attempted && -e bootstrap-started ]]
    else
        [[ -e contracts-attempted && ! -e bootstrap-started ]]
    fi
    rm -f -- migration-attempted contracts-attempted
    touch contracts-rejected
    if bash scripts/release.sh --cutover > failure.log 2>&1; then exit 1; fi
    [[ -e contracts-attempted && -f state/pending && ! -e gateway/live && ! -e migration-attempted ]]
    rm -- contracts-rejected contracts-attempted
    bash scripts/release.sh --cutover
    [[ -e contracts-attempted && ! -e migration-attempted && ! -e state/pending ]]
    [[ $(cat gateway/live) == candidate && $(cat state/active-release) == candidate ]]
    rm -- gateway/live
done
printf 'Isolated release and cutover checks passed.\n'
