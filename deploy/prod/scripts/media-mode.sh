#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
[[ $# == 1 && $1 =~ ^/api/v1/media/public/[1-9][0-9]{0,18}/[a-f0-9]{32}$ ]] ||
    die "Usage: media-mode.sh <known-public-media-path>"
load_config
lock_state
[[ ! -e state/pending && $(cat "$GATEWAY_DIR/live" 2>/dev/null) == "$RELEASE" ]] ||
    die "The configured release must be live with no pending release."

# 先旁路，再切 Java。失败时保留旁路，重试或改回 proxy 后再收口。
touch "$GATEWAY_DIR/media-direct"
compose up -d --no-deps spring
wait_ready spring
# GET 才签发直连重定向，丢弃响应体且不跟随 OSS URL。
headers=$(gateway_curl --dump-header - --output /dev/null "$NUXT_PUBLIC_SITE_URL$1" | tr -d '\r')
if [[ $MEDIA_DELIVERY_MODE == direct ]]; then
    grep -Eq '^HTTP/[^ ]+ 302( |$)' <<< "$headers" &&
        grep -Eqi '^cache-control:.*\bno-store\b' <<< "$headers" &&
        awk -v origin="$MEDIA_OSS_BROWSER_ORIGIN/" \
            'tolower($1) == "location:" && index($2, origin) == 1 { found = 1 } END { exit !found }' <<< "$headers" ||
        die "Expected an uncached 302 to the configured OSS origin."
else
    grep -Eq '^HTTP/[^ ]+ 200( |$)' <<< "$headers" ||
        die "Expected a proxied 200 before restoring cache access."
    rm -- "$GATEWAY_DIR/media-direct"
fi
printf '[prod] Media mode %s active.\n' "$MEDIA_DELIVERY_MODE"
