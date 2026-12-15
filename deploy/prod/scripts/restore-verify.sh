#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
[[ $# == 1 && $1 =~ ^pair-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}$ ]] ||
    die "Usage: restore-verify.sh <pair-directory-name>"
load_config
lock_state
pair="state/backups/$1"
# 重算固定文件清单，避免校验文件将读操作引向其他路径。
(
    cd "$pair"
    sha256sum site.dump ai.dump databases | cmp -s - SHA256SUMS
) || die "Backup checksum mismatch."
printf '%s\n%s\n' "$SITE_DB_NAME" "$AI_DB_NAME" | cmp -s - "$pair/databases" ||
    die "Backup database identities differ from production configuration."

# 非生产 PostgreSQL 实例，没有网络、生产凭据或生产数据卷。
sandbox=$(docker run -d --rm --network none --memory 512m \
    --tmpfs /var/lib/postgresql/data:size=768m -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg16)
trap 'docker stop "$sandbox" >/dev/null 2>&1 || true' EXIT
trap 'exit 1' HUP INT TERM
deadline=$((SECONDS + 45))
until docker exec "$sandbox" pg_isready -h 127.0.0.1 -U postgres >/dev/null; do
    (( SECONDS < deadline )) || die "Restore sandbox did not initialize."
    sleep 1
done
for db in site ai; do
    docker exec "$sandbox" createdb -U postgres "verify_$db"
    docker exec -i "$sandbox" pg_restore -U postgres --exit-on-error --single-transaction \
        --no-owner --no-privileges -d "verify_$db" < "$pair/$db.dump"
done
printf '[prod] Both archives restored into isolated verification databases.\n'
