# 单机 2C4G 生产部署

宿主 PostgreSQL 16、Redis 7.x 或 8.x 和 Nginx 独立于应用发版。Compose 常驻服务只有 Spring、AI 和 Nuxt，共享宿主网络，分别绑定 `127.0.0.1:9333`、`127.0.0.1:9344` 和 `127.0.0.1:3000`。公网只开放 Nginx 的 80/443，SSH 限维护来源。

| 组件 | 首发参数 |
| --- | --- |
| Spring | 1050 MiB，JVM Xms256/Xmx640、Serial GC，Java SSE 新提交 12、续订预留 4 |
| AI | 640 MiB，单 worker，执行并发 12、短队列 4 |
| Nuxt | 480 MiB，Node 老生代 320 MiB |
| 宿主 PG / Redis | PG 60 连接、256 MiB shared buffers。Redis 数据内存目标上限 160 MiB、AOF、noeviction |
| 宿主 Nginx | 公开媒体磁盘缓存 5 GiB，保留空间给日志、数据库、备份与发版资产 |

应用限额沿用生产候选配置。宿主 PG 参数沿用 2C4G 测试基线。两端聊天容量由运行态探针核对，客户端饱和行为见[对话契约](../../resources/site-guide-chat-contract.md)。正式机仍需测内存、Swap、磁盘、并发和延迟。

## 宿主准备

1. 使用受支持的 Linux 主机。本文命令采用 Debian/Ubuntu 的 PostgreSQL 16 `main` 集群和 Nginx 路径。安装 Docker Engine、Compose 2.30+、Bash、Python 3.9+、OpenSSL、curl、util-linux、coreutils、PostgreSQL 16 客户端和服务端、Redis 7.x 或 8.x、Nginx 1.25.1+。确认 `flock`、`runuser`、`setpriv` 与 Nginx `auth_request`、HTTP/2 模块可用。启用时钟同步、日志轮转与系统服务，给 4 GiB 主机预留 2 GiB Swap，监控实际换页。部署目录和 `.env` 由 root 管理，`.env` 权限为 0600。
2. PG 安装带 `pgvector >= 0.7` 的包及 `pg_trgm`，必要时使用 PGDG。配置 `listen_addresses = '127.0.0.1'`、端口 5432、`max_connections = 60`、`shared_buffers = 256MB`、`work_mem = 4MB`、`maintenance_work_mem = 64MB`、`effective_cache_size = 768MB`、`password_encryption = 'scram-sha-256'`。保留 `local all postgres peer`，只给两个应用各自的库和角色开放回环 SCRAM 规则。应用角色使用独立非管理员 LOGIN，用 `\password` 交互设置口令，分别创建各自拥有的库，并撤销两个库的 PUBLIC CONNECT。以 postgres 身份在 AI 库的 `public` schema 预装扩展。AI 应用迁移会校验 `public.vector_norm`。

   ```sql
   CREATE EXTENSION IF NOT EXISTS vector SCHEMA public;
   CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
   ```
3. Redis 绑定 `127.0.0.1`、端口 6379，启用 `protected-mode yes`、`appendonly yes`、`maxmemory 160mb`、`maxmemory-policy noeviction` 和 `requirepass`。仅通过受限文件保存密码。发版检查 Redis 主版本至少为 7、无密为 NOAUTH、有密为 PONG，以及 AOF 和 noeviction。另用认证后的 `CONFIG GET maxmemory` 核对 2C4G 单机生产/测试环境的预算，`0` 代表未设上限。160 MiB 是建议的 Redis 内存限制，进程 RSS 还需为 AOF 缓冲、重写和分配器开销留空间。达到限制时，noeviction 可能拒绝写入，应同时监控内存和写入错误。用 `ss -lnt` 复核 PG、Redis 和三个应用绑定回环。
4. 建立专用非 root 的 `mai-spring` 用户和主组。将[模板](.env.example)复制为 `.env`，填入两个数据库的名字、角色及独立 URL 安全随机口令，使用同一组 AI 内部 token。准备独立备份的 Fernet 密钥及两端认证使用的配对 PKCS#8 私钥与 SPKI 公钥。私钥建议为 `0640 root:mai-spring`，发版解析宿主 UID/GID，Spring 只读挂载私钥。配置完整 TLS 证书链、配套私钥、站点 HTTPS origin 和管理允许来源。使用宿主绝对路径。证书续签后执行 `nginx -t && systemctl reload nginx`，从公网确认生效链路。
5. OSS 使用私有 Bucket、生产专用前缀和受限访问凭据。`MEDIA_PATH_SECRET` 为 64 位小写 hex，迁移与回滚均沿用持久化值，以保持已发出的媒体 URL。Compose 用无尾斜线的 `NUXT_PUBLIC_SITE_URL` 同时注入 Java 的 `SITE_ORIGIN`，`MEDIA_SIGNED_URL_TTL` 沿用应用默认 5 分钟。配置 `MEDIA_OSS_BROWSER_ORIGIN` 为 Spring 短签名实际输出的公网 HTTPS origin，含 Bucket 主机名或绑定的自定义域名。存储访问端点与浏览器 origin 按部署实际配置，字段映射见下节。
6. 首次安装网关时执行以下步骤。缓存目录归宿主 Nginx worker 独占，命令中的用户和组按本机替换。曾按共享目录模板初始化的环境需收回 Spring 的附加组及缓存访问权限。网关目录供 Nginx 检查 `live` 和 `media-direct` 两个哨兵文件。证书自动续签使用 HTTP-01 时，将 ACME webroot 指向 `/var/www/certbot`。

   ```bash
   install -d -o root -g root -m 0755 /etc/nginx/mai-media /srv/mai-portfolio/gateway
   install -d -o www-data -g www-data -m 0700 /var/cache/mai-media
   install -m 0644 nginx/media-*.conf /etc/nginx/mai-media/
   install -m 0644 nginx/maintenance.html /srv/mai-portfolio/gateway/
   python3 scripts/config.py render-gateway > /etc/nginx/sites-available/mai-portfolio.conf.next
   mv -T /etc/nginx/sites-available/mai-portfolio.conf.next /etc/nginx/sites-available/mai-portfolio.conf
   ln -s /etc/nginx/sites-available/mai-portfolio.conf /etc/nginx/sites-enabled/mai-portfolio.conf
   nginx -t && systemctl reload nginx
   ```

   首次启用前确认网关目录无 `live`，与旧默认站点的监听配置无冲突。后续更新模板保留上一份站点配置和 include 集合，校验通过后重载。外部探测首页应为 503 维护页，`/healthz` 为 503 JSON。曾运行六容器方案的环境，先停旧入口与应用并完成配对导出，再把两库及角色迁到宿主。清点 Redis AOF 数据的迁移需求并保留旧数据卷供恢复。宿主网关接管 80/443 前须释放旧端口。

### 公开网关和环境变量

`.env` 采用白名单，以 [模板](.env.example) 中的键为准。空行及以 `#` 开头的注释行可保留，值不加引号，键不可重名。除网关的两个可选项外，填写模板中的空项。历史配置省略 `MEDIA_DELIVERY_MODE` 时沿用 `proxy`。

| 键 | 值与去向 |
| --- | --- |
| `NUXT_PUBLIC_SITE_URL` | 规范 HTTPS origin，例如 `https://example.com`。用于 Nuxt 站点 URL、Spring `SITE_ORIGIN` 和 Nginx 主域名 |
| `ADMIN_ALLOWED_ORIGINS` | 逗号分隔的 HTTPS origin，必须包含规范站点 origin。别名经重定向访问主站，无需把别名加入允许列表 |
| `OSS_ENDPOINT` | Spring OSS SDK 的 HTTPS origin，写明 `https://`，例如 `https://oss.example.com` |
| `MEDIA_OSS_BROWSER_ORIGIN` | 短签名 URL 在浏览器实际访问的 HTTPS origin，例如 `https://media.example.com`。用于网关的 `media-src` 和 `connect-src` |
| `OSS_BUCKET_NAME`、`OSS_KEY_PREFIX`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET` | Spring 使用的私有 Bucket、以 `/` 结尾的前缀和受限凭据 |
| `GATEWAY_ALIAS_ORIGIN` | 可选第二域名，例如 `https://www.example.com`。同一 TLS 证书必须覆盖两域。别名 HTTPS 返回 308 跳转规范域，保留路径和查询串，管理会话使用规范域 |
| `GATEWAY_IPV6` | 默认 `off`。设为 `on` 后，渲染器增加 `[::]:80` 和 `[::]:443`，应用仍使用 IPv4 回环 |

表中的域名为说明占位符。填写实际 HTTPS origin 时省略端口、路径、查询串及尾斜线。变更域名、IPv6 或 TLS 配置后重新渲染站点，安装同版本 include，再执行 `nginx -t && systemctl reload nginx`。发布 AAAA 记录前，从 IPv6 网络复核防火墙、证书、重定向和维护页。TLS 入口启用 HTTP/2，并在 HTTPS 成功、维护及错误响应上发送 HSTS、nosniff 和 Referrer-Policy。

## 发版与恢复

1. 可信构建机生成 `spring.jar`、带 wheelhouse 的 `ai.tar.gz`、带 Nitro `.output` 的 `web.tar.gz`。Nuxt 构建使用 `NUXT_BACKEND_URL=http://127.0.0.1:9333` 或其回环默认值。按 `sha256sum spring.jar ai.tar.gz web.tar.gz > SHA256SUMS` 生成校验文件。核对资产架构、候选 SHA 和来源，将四个文件放到 `artifacts/<完整 SHA>/`。候选包含媒体契约、三端 readiness 和受保护的内部探针契约。
2. 更新 `.env` 的 `RELEASE`，执行 `bash scripts/release.sh --dry-run` 检查配置、证书、密钥、Compose 插值及资产摘要。正式调用 `bash scripts/release.sh` 时，脚本额外检查运行中的应用使用的目标库、回环认证、扩展、Redis 和宿主 Nginx。已有数据的环境在切流前核对模型路由、有效向量空间和公开来源。两个库首次为空时按下节引导。
3. 正式发布撤回 `live`，在 HTTPS 确认进入维护，停止三个应用并确认两库无客户端连接。维护期间停止所有人工和外部写方。对两库生成同一停写窗口的归档与校验和，随候选和旧版本记到 `state/pending`。随后逐个组装镜像、运行 Alembic，由 Spring 启动运行 Flyway。三端内网 readiness、有效模型路由、向量空间及内部请求拒绝路径通过后，按媒体模式设置旁路，原子发布 `live`。负向探针与公共 200 检查是切流条件。
4. 故障时保持维护并保留 `state/pending`。从 `state/pending` 查失败候选对应的旧 SHA 和停写配对。成功切流后的回滚参考 `state/rollback` 中的版本和配对。先判断迁移与旧候选的兼容性。兼容时切回旧 SHA，走下次正式发版流程。已有数据将回退到配对归档时刻时，明确批准该次数据恢复并先额外备份当前状态。维护者须确认两个库使用同一配对，任何一库恢复失败都保持维护，排除原因后从同一归档重新恢复两库。只在确认兼容或恢复完毕时归档 `state/pending`，再以旧 SHA 重跑完整验活。
5. 每日 `bash scripts/backup.sh`。两份在线快照各自一致，发版前停写备份用于跨库回滚。只在双库导出、摘要校验和原子发布均成功后更新每日成功标记或继续发版。将完整配对和独立备份的 Fernet 密钥传到受限异机位置。低峰执行 `bash scripts/restore-verify.sh <pair-目录名>`，校验库名和文件摘要，以宿主 PG16 二进制在受限临时目录启动仅 Unix socket 的演练实例并回放两份归档，退出后销毁实例。恢复演练不会验证独立应用身份或密钥解密，须在隔离应用环境补验。
6. 每日 `bash scripts/retention.sh`，可先加 `--dry-run`。保留最新七对、上次切流对应的回滚配对、活动镜像和上次切流镜像，待恢复时保留全部。需离线保留较早候选资产时另行归档。

### 隔离验收与首次空库引导

| 模式 | 部署与验收 | 公网状态 |
| --- | --- | --- |
| `bash scripts/release.sh --no-cutover` | 停写备份、构建、迁移、启动三端并通过 readiness 和完整契约 | 保持维护 |
| `bash scripts/release.sh --bootstrap` | 首次发版在维护状态下执行同样的部署步骤。Spring readiness 及 AI、Nuxt 存活检查通过后留待初始化业务数据 | 保持维护 |
| `bash scripts/release.sh --cutover` | 核对 `.env` 的候选 SHA 与 `state/pending` 中已通过隔离阶段的记录相符。以标准 Compose 配置启动或收口容器，重新检查三端 readiness 和完整契约 | 契约通过后才原子写入 `live`，公网探针失败则撤回 |
| `bash scripts/release.sh` | 已初始化环境的常规发布，部署当次执行完整切流流程 | 完整验收后开放 |

两个空库仍须先创建角色、数据库和 AI 扩展。运行 `--bootstrap` 后，Alembic 与 Flyway 已执行，回环服务可用于初始化，公网首页和 `/healthz` 维持 503。隔离阶段通过 `compose.bootstrap.yml` 临时以 `AI_ENVIRONMENT=test` 启动 AI，绕开生产启动对已配置路由的前置依赖。Nuxt 此时仅检查存活，因为公开个人资料尚未建立。切流必须使用生产模式和完整 readiness。空库的业务数据准备顺序如下。

1. 创建站长时复用[首次站长初始化配置](../../resources/quickstart.md)。在生产目录临时使用 root 专用的 Compose 覆盖文件，仅为 Spring 通过 `env_file` 注入 `PORTFOLIO_BOOTSTRAP_ENABLED=true` 和该指南中的 `SPRING_APPLICATION_JSON`。凭据文件权限设为 0600。用新的 root Bash 运行以下命令，选择已准备的覆盖文件路径。额外的 `-f` 只用于这次 Spring 重建。

   ```bash
   source scripts/common.sh
   load_config
   lock_state
   [[ ! -e "$GATEWAY_DIR/live" ]] || die "Gateway must be in maintenance."
   grep -Fxq "candidate=$RELEASE" state/pending && grep -Fxq staged=1 state/pending ||
       die "No matching staged candidate."
   docker compose --env-file /dev/null -f docker-compose.yml -f "$BOOTSTRAP_OVERRIDE" up -d --no-deps spring
   wait_ready spring
   ```

2. 经 SSH 将 Nuxt 和 Spring 的两个宿主回环端口转发到运维工作站的回环地址。在工作站使用仅监听回环的 HTTPS 反向代理，以规范站点域名和受信任的证书访问本地代理，保留浏览器安全 Cookie 和 Origin 校验。将 `/api/_nuxt_icon/` 和页面转发到 Nuxt，其他 `/api/` 转发到 Spring，保持规范 Host 和 HTTPS 转发协议。只在运维工作站覆盖域名解析。登录后更改初始密码，发布站长公开资料，配置聊天与向量模型路由，发布并索引至少一条可公开检索的来源，确认活动与配置向量空间一致。已有可信双库配对时，可在隔离条件下先恢复配对，再走常规发布的迁移和验收流程。
3. 用标准 Compose 配置重建 Spring，确认就绪后删除临时初始化覆盖及其凭据文件，关闭工作站代理和转发。若还需保持隔离，留存 `state/pending` 和配对备份，继续从独立客户端核对公网 503。准备开放时执行 `bash scripts/release.sh --cutover`。契约失败时修正业务配置后重试切流。故障发生在隔离阶段完成之前时，按发版恢复流程处理待恢复记录。

### 人工恢复双库

仅在已批准的停写恢复窗口运行。确认维护页生效并停止外部写方。以下命令校验配对再停止当前应用，确认无会话后才覆盖目标库。用 root 在生产目录启动新的 Bash 执行，并将 `PAIR_NAME` 设置为已批准的完整配对目录名。恢复时保持之前的数据库角色和加密密钥，完成后复核两库 ACL、扩展、迁移版本与业务数据才可开始发版。

```bash
source scripts/backup.sh
load_config
lock_state
[[ ! -e "$GATEWAY_DIR/live" ]] || die "Gateway must be in maintenance."
verify_pair "$PAIR_NAME"
compose stop -t 45 spring ai web
sessions=$(admin_sql -d postgres -c "SELECT count(*) FROM pg_stat_activity
    WHERE datname IN ('$SITE_DB_NAME', '$AI_DB_NAME') AND backend_type = 'client backend'")
[[ $sessions == 0 ]] || die "Database client sessions remain."
for archive in site ai; do
    as_postgres pg_restore -h "$PG_SOCKET" -p 5432 -U postgres -d postgres \
        --exit-on-error --clean --if-exists --create < "state/backups/$PAIR_NAME/$archive.dump"
done
```

## 媒体流量切换

- 默认 `MEDIA_DELIVERY_MODE=proxy`。Nginx 在同一域名代理规范无参的公开 GET/HEAD，剥离 Cookie 和 Authorization，只写入合格的 200，尊重应用的 30 天共享缓存和 7 天浏览器缓存头。普通公开图片下架后现有副本按各层缓存窗口自然失效。私有入口把 Cookie 交给 Spring 授权，网关始终流式回源，JSON 亦逐次交给应用。请求速率、连接数和下载带宽均在媒体入口限制。
- 需要降低宿主出口流量时，将 `.env` 中 `MEDIA_DELIVERY_MODE` 改为 `direct`，以已发布、仍可访问的小图片路径执行 `bash scripts/media-mode.sh /api/v1/media/public/<id>/<token>`。脚本持有发布锁，先触发 Nginx 旁路读写，再以当前发版 SHA 重建 Spring。就绪后用 GET 核对 `302`、`no-store` 和已配置的 OSS origin，HEAD 保持探测语义。切回 `proxy` 时运行同一命令。先让 Spring 恢复代理，确认旁路下返回 200 后才解除旁路。失败保持旁路，可修正后重跑。源 URL 保持稳定，浏览器已有新鲜响应会按其缓存头继续使用。单 Spring 实例重建期间部分 API 和媒体请求可能短暂返回 502，已连接的 SSE 也可能中断。选择低峰窗口。
- Nginx 透传 302。在代理和直连模式下，生产 CSP 的 `img-src` 均允许外部 HTTPS 图片，覆盖博客外链和 OSS 签名图片。`media-src` 与 `connect-src` 的跨域来源仍限已配置的签名 origin。浏览器沿重定向访问 OSS 时，仅同源入口接收站点会话。对实际需要跨域 fetch 的媒体或导出，Bucket CORS 允许正式站点 origin、GET/HEAD 以及客户端实际携带的请求头，按需暴露 `Content-Disposition` 等响应头。跨域保存文件的文件名要验 OSS 最终的 `Content-Disposition`。文章导出目前从同源 API 取 Blob，应连同包含资源的导出一并验证。[OSS CORS 配置](https://www.alibabacloud.com/help/en/oss/user-guide/configure-cross-origin-resource-sharing/) · [OSS 签名下载](https://www.alibabacloud.com/help/en/oss/user-guide/how-to-obtain-the-url-of-a-single-object-or-the-urls-of-multiple-objects)
- 用实际浏览器验公开图片、私有预览授权及拒绝路径、简历下载、含资源的文章导出。验证已有 Nginx 缓存的同一 URL 在直连时返回 302，再切回代理确认 200。检查签名过期、CSP/CORS 和费用指标。签名串不写入工单与访问日志。

## 公网监控与宿主巡检

为 `/healthz` 设置 HTTPS GET 拨测，以 200 和 `{"status":"ok"}` 为成功条件。维护、站点 readiness 失败与探测限流返回 503 和 `{"status":"unavailable"}`。另监控首页、公开资料 API、证书剩余 14 天以及实际 SSE 首帧与连续帧。网关访问日志位于 `/var/log/nginx/mai-portfolio.access.log`，只记录规范化路径、响应元数据和缓存状态。

将企业微信 Webhook 地址写到权限 0600 的 `state/wecom-url`。运行 `bash scripts/host-health-alert.sh --dry-run` 查看固定指标名，随后做一次受控故障验证送达。巡检覆盖宿主中间件 systemd 单元、磁盘/inode、容器 OOM/重启、三端 readiness 与每日备份超时。以下为 root 的 crontab，路径按实际部署位置替换。`PATH` 包含 `/usr/sbin`，备份可通过 `runuser` 使用 PostgreSQL 本地 peer 认证。

```cron
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/5 * * * * cd /srv/mai-portfolio/deploy/prod && /bin/bash scripts/host-health-alert.sh
15 3 * * * cd /srv/mai-portfolio/deploy/prod && /bin/bash scripts/backup.sh
35 4 * * * cd /srv/mai-portfolio/deploy/prod && /bin/bash scripts/retention.sh
```

本地网关回归需 Nginx 和 OpenSSL。运行 `python3 -m unittest discover -s deploy/prod/scripts -v`，可用 `NGINX_BIN` 指定可执行程序路径。
在 Linux 上从仓库根目录运行 `bash deploy/prod/scripts/test_backup_failures.sh`，通过命令替身对备份和发版入口注入归档、校验及发布故障。
