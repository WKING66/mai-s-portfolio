#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
[[ $# == 0 || ($# == 1 && $1 == --dry-run) ]] || die "Usage: retention.sh [--dry-run]"
load_config
lock_state
[[ ! -e state/pending ]] || die "Recovery pending. Preserve all rollback assets."
active=$(cat "$GATEWAY_DIR/live" 2>/dev/null || true)
[[ $active =~ ^[a-f0-9]{40}$ ]] || die "Active image could not be determined."
previous=$(cat state/previous-release 2>/dev/null || true)
rollback_pair=""
if [[ -f state/rollback ]]; then
    rollback_pair=$(sed -n 's/^backup=//p' state/rollback)
fi

# 保留最新七对备份及其校验和。只删除本目录下符合命名规则的配对。
shopt -s nullglob
pairs=(state/backups/pair-*)
for ((i=0; i<${#pairs[@]}-7; i++)); do
    pair=${pairs[i]}
    [[ $pair =~ ^state/backups/pair-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}$ && ! -L $pair ]] || continue
    [[ ${pair##*/} != "$rollback_pair" ]] || continue
    printf '[prod] Prune backup %s\n' "${pair##*/}"
    [[ ${1:-} != --dry-run ]] || continue
    rm -f -- "$pair"/{site.dump,ai.dump,SHA256SUMS,databases}
    rmdir -- "$pair"
done

# 双重限定镜像名和构建标签，保留实际切流的当前与上一版本。
# Docker 自身还会保护有容器引用的镜像。
for service in spring ai web; do
    repository="mai-portfolio-prod-$service"
    images=$(docker image ls --filter label=org.mai-portfolio.deployment=prod \
        --format '{{.Repository}}:{{.Tag}}' "$repository")
    while IFS= read -r image; do
        [[ $image =~ ^$repository:[a-f0-9]{40}$ ]] || continue
        [[ ${image##*:} != "$active" && ${image##*:} != "$previous" ]] || continue
        printf '[prod] Prune image %s\n' "$image"
        [[ ${1:-} == --dry-run ]] || docker image rm "$image"
    done <<< "$images"
done
# 容器日志由 Compose json-file 轮转，Java 文件日志由 Logback 上限回收。
