#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
[[ $# == 0 || ($# == 1 && $1 == --dry-run) ]] || die "Usage: host-health-alert.sh [--dry-run]"
# 巡检依赖实际容器与状态文件，证书或候选配置失效时仍能采集硬指标。
project_label=label=com.docker.compose.project=mai-portfolio-prod
mkdir -p state
alerts=()

# 仅检查部署目录和 Docker 数据目录所在文件系统。
docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) || die "Docker unavailable."
disk=$(df -P -- . "$docker_root" /var/cache/mai-media /var/lib/postgresql /var/lib/redis)
inodes=$(df -Pi -- . "$docker_root" /var/cache/mai-media /var/lib/postgresql /var/lib/redis)
if awk 'NR>1 && $5+0>80 {red=1} END {exit !red}' <<< "$disk"; then alerts+=(DISK_OVER_80); fi
if awk 'NR>1 && $5+0>80 {red=1} END {exit !red}' <<< "$inodes"; then alerts+=(INODE_OVER_80); fi

# 查近期 OOM 事件及当前容器累计重启计数。维护窗口内停机属于预期。
window_end=$(date +%s)
oom=$(docker events --since "$((window_end - 600))" --until "$window_end" \
    --filter type=container --filter event=oom --filter "$project_label" \
    --format '{{.Action}}') || die "Docker event query failed."
[[ -z $oom ]] || alerts+=(CONTAINER_OOM)
ids=$(docker ps -aq --filter "$project_label")
for id in $ids; do
    state=$(docker inspect --format '{{.State.OOMKilled}} {{.RestartCount}}' "$id")
    [[ $state != true* ]] || alerts+=(CONTAINER_OOM)
    [[ ${state##* } == 0 ]] || alerts+=(CONTAINER_RESTART)
done
for middleware in postgresql@16-main redis-server nginx; do
    if ! systemctl is-active --quiet "$middleware"; then
        alerts+=("HOST_SERVICE_DOWN_${middleware%%@*}")
    fi
done
if [[ -f $GATEWAY_DIR/live ]]; then
    for service in spring web; do
        if ! probe_ready "$service" >/dev/null 2>&1; then
            alerts+=("READINESS_${service^^}")
        fi
    done
    # 从运行中的 AI 容器读取实际令牌。容器缺失或探针失败均记为不就绪。
    if ! ai_id=$(docker ps -q --filter "$project_label" \
        --filter label=com.docker.compose.service=ai) ||
        [[ -z $ai_id ]] ||
        ! docker exec "$ai_id" python -c "$(cat scripts/probe.py)" ai >/dev/null 2>&1; then
        alerts+=(READINESS_AI)
    fi
fi

if [[ ! -f state/daily-backup ]] ||
    (( window_end - $(stat -c %Y state/daily-backup) > 26 * 3600 )); then
    alerts+=(DAILY_BACKUP_OVER_26H)
fi
if (( ${#alerts[@]} == 0 )); then
    printf '[prod-health] OK\n'
    exit
fi
message="mai-portfolio prod $(printf '%s\n' "${alerts[@]}" | sort -u | paste -sd ' ')"
if [[ ${1:-} == --dry-run ]]; then
    printf '[prod-health] %s\n' "$message"
    exit
fi

# Webhook 地址由受限文件提供，curl 参数列表与正常输出都不含签名 URL。
read -r webhook < state/wecom-url || die "Missing alert credential."
[[ $(stat -c %a state/wecom-url) == 600 &&
    $webhook =~ ^https://qyapi\.weixin\.qq\.com/cgi-bin/webhook/send\?key=[[:xdigit:]-]+$ ]] ||
    die "Invalid alert credential."
response=$(printf 'url = "%s"\n' "$webhook" |
    curl -q --config - --silent --fail --noproxy '*' --max-time 8 \
        -H 'Content-Type: application/json' \
        --data-binary "{\"msgtype\":\"text\",\"text\":{\"content\":\"$message\"}}") ||
    die "Alert delivery failed."
python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("errcode") != 0)' <<< "$response" \
    2>/dev/null || die "Alert rejected."
