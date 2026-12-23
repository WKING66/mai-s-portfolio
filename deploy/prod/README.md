# 单机生产运维

公网由宿主 Nginx 提供，PostgreSQL 16 和 Redis ≥ 7 也运行在宿主。Docker Compose 只跑 Spring、AI 和 Web。三端使用 host 网络，分别监听 `127.0.0.1:9333`、`9344`、`3000`。公网只开放 HTTP(S) 和受限 SSH。操作通过同一把本地锁串行执行。

## 一次配置

1. 准备 Linux（systemd、cron、Python ≥ 3.10、curl、OpenSSL、Docker Compose、Nginx ≥ 1.25.1）。PostgreSQL 16 安装 pgvector ≥ 0.7 和 pg_trgm，监听 `127.0.0.1:5432`，保留本地 `postgres` peer 管理和回环 SCRAM 认证。Redis 监听回环 6379，启用 `appendonly yes` 和 `maxmemory-policy noeviction`。Nginx worker 使用 `www-data`，启用 `http_auth_request` 模块。开放两个域名的 DNS，并准备覆盖两者的证书和续期 reload。默认用 `www.` 作为别名，启用 IPv6 时设 `IPV6=1`。
2. 在受信任的固定安装路径放置仓库，保留 `deploy/test-4c4g/docker/` 中的运行镜像构建文件。将安装目录交给可信运维账户管理。创建 Spring 专用用户，安装入口并准备配置。

   ```bash
   cd deploy/prod
   sudo useradd --system --user-group --shell /usr/sbin/nologin mai-spring
   sudo ln -s "$PWD/scripts/mai" /usr/local/bin/mai
   sudo install -m 0600 .env.example .env
   sudoedit .env
   ```

   填主域名和 OSS 授权。有对象前缀授权时填写 `OSS_KEY_PREFIX`。自定义别名用 `SITE_ALIAS`，非默认证书位置用 `TLS_CERT` / `TLS_KEY`。默认读取 Certbot 的主域名证书目录。公开仓下载无需令牌。私有仓填写具备该仓 Contents 只读权限的 `GITHUB_TOKEN`，仓库变更时一起设置 `GITHUB_REPO=owner/repo`。

3. 从旧部署迁入时，先停写并保留旧网关配置、密钥及数据库备份。移出旧站点和重复的媒体缓存区声明。保留已有 DB 和 Redis 口令，在首次 setup 前按需填写 `SITE_DB_NAME/USER/PASSWORD`、`AI_DB_NAME/USER/PASSWORD`、`REDIS_PASSWORD`。默认新库和各自角色为 `mai_site`、`mai_ai`，AI schema 固定 `site_guide`。已有站点还要导入 `CONFIG_ENCRYPTION_KEY`、`MEDIA_PATH_SECRET` 和 `IMPORT_RSA_KEY`（PKCS#8 私钥绝对路径）。可导入已有的 `AI_SERVER_TOKEN`，两端从同一值派生。应用已在运行时先关闭旧网关、停止旧应用，并确认对应 DB 身份和 Redis 前缀是本站专用的。
4. 执行 `sudo mai setup`。生成的凭据存入 `state/secrets.env` 与 `state/auth.pem`。角色和库不存在时会创建，已有库会验证归属与认证。新机回环 Redis 未开启认证时，setup 设置口令并写回配置。它还安装 Nginx 配置和每天 03:17 的备份定时项。把 `.env`、两个凭据文件和双库归档加密备份到独立位置。Fernet 和媒体密钥要随恢复的数据库一起保留。

## 首次上线及发版

GitHub Release 每个 tag 需要 `spring.jar`、含 wheelhouse 的 `ai.tar.gz`、含 Nitro `.output` 的 `web.tar.gz` 和对应的 `SHA256SUMS`，同时兼容 CI 自动发布的 4 文件清单（含溯源 `manifest.json`）与手工/离线构建的 3 文件清单（无 `manifest.json`）。清单仅允许上述三个核心制品及可选的 `manifest.json`，拒绝未知文件名、重复项或缺失任一核心制品。手工构建可用 `sha256sum spring.jar ai.tar.gz web.tar.gz > SHA256SUMS` 生成；若含 `manifest.json` 则一并写入校验文件并在拉取和校验时验证摘要。离线时将清单中的文件与 `SHA256SUMS` 放到 `artifacts/<tag>/`。标签对应的内容固定，后续发版使用新标签。发布前先确保 Docker 可取得构建文件中固定摘要的基础镜像。

```bash
sudo mai init v1.0.0
sudo mai status
```

在提示中输入密码管理器生成的初始站长密码，至少 12 字符且最多 190 UTF-8 字节。引导走真实 prod，已有 `owner` 时跳过创建。完成后 Spring 使用关闭引导的配置重启。公网保持维护页 503，`/healthz` 此时也返回 503。

维护电脑通过 SSH 将本地 `127.0.0.1:443` 转发到主机 `127.0.0.1:8443`，临时将主域名解析至本地回环。在原 HTTPS 域名验证站长登录、改密、上传小图并经同源媒体路径读取。验收后撤销临时域名映射。无需提前添加文章或配置模型。助手默认关闭，后台配好并试调后可随时启用。

站长从隧道打开 `/admin/profile`。公网 443 对管理页面、管理 API 和管理视图返回 404，访客仍可登录、注册、管理自己的账号及上传头像。Nginx 按监听端口覆盖入口标记，Spring 用该标记在解析上传用途后拒绝公网素材写入。启用隔离时须同时部署含此规则的 Spring 制品与新版网关配置，Spring 继续仅监听主机回环。站长会话与权限检查继续由应用执行。

```bash
sudo mai open
sudo mai deploy v1.1.0
sudo mai deploy v1.2.0 --stage
sudo mai deploy v1.2.0 --full
sudo mai open
sudo mai close
```

日常 deploy 先拉取并验证制品。公网已开放、运行镜像与 Compose 配置可核对、网关已支持切换旁路，且只有 Web 制品摘要变化时，Spring 和 AI 原镜像取得新 tag，只重建 Web 容器。Web 切换期间旁路匿名页面缓存，确认新版本三端和内外 HTTPS 健康后清理旧页面，再记录新 tag。此流程跳过双库停写归档和迁移。验活失败会尝试恢复旧 Web，恢复失败则关闭公网并保留上次成功发布记录。

后端制品变化、镜像构建配方变化、旧镜像缺少配方摘要、配置未知或使用 `--full` 时，按全量流程进入 503，停止三端并确认双库无客户端，再保存发版前停写归档。Alembic 和 Flyway 完成、三端 ready、隔离 HTTPS 首页和资料返回成功后自动开放。`--stage` 选择全量流程并保留 503，直到手动 open。close 撤销公网放行并保留服务供隔离验收。代码回滚仍可按任一完整发布 tag 恢复三端，双库回滚继续要求对应的停写归档。

测试候选先核对最近发布的候选是否为当前提交的祖先。只有变更全部位于前端目录、且来源清单、提交和两个后端制品都通过校验时，才能复用原始 Spring 与 AI 制品并跳过它们的构建。候选仍包含三端制品和统一校验清单，`manifest.json` 记录复用来源。宿主机也会按新清单复用已缓存且摘要相同的后端文件。正式 Release 使用手工打包时，在确认候选与来源只存在前端变更后，原样保留上一正式 Release 的两份后端制品，再生成新标签的完整校验清单。重新打包后端即使源码相同，也可能因构建时间戳改变摘要并触发全量部署。

### 已有主机更新维护页与网关配置

日常 `mai deploy`、`mai init` 和 `mai rollback` 不会重新调用 `setup_host.gateway()`，因此拉取最新仓库后**不会**自动覆盖 `/var/lib/mai-prod/gateway/maintenance.html` 或 `/etc/nginx/conf.d/mai-prod.conf`：

- **同时同步维护页与网关配置**：重新执行 `sudo mai setup`。该操作会核对现有密钥、双库归属与 Redis 配置（不覆盖存量凭据、不重置角色），原子写入 `0644` 权限的 `maintenance.html` 与 `/etc/nginx/conf.d/mai-prod.conf`，执行 `nginx -t && systemctl reload nginx` 并复验公网/别名/隔离入口；若校验失败会自动回滚站点配置。
- **仅更新维护页**：站点模板已配置 `open_file_cache off`，无需重载 Nginx，直接以 `0644` 权限安装即可：

  ```bash
  sudo install -m 0644 deploy/prod/nginx/maintenance.html /var/lib/mai-prod/gateway/maintenance.html
  ```

验证真实 503 响应时，可在维护窗口内（或在允许短暂中断时执行 `sudo mai close` 后）运行 `curl -i --resolve "<SITE_HOST>:443:127.0.0.1" "https://<SITE_HOST>/"`，确认返回 HTTP `503`、`Retry-After: 300`、`Cache-Control: no-store`、完整安全响应头（含 `Content-Security-Policy`）与新版维护页正文；如曾手动执行 `mai close`，核验后执行 `sudo mai open` 恢复访问。

## 备份、回滚和排障

```bash
sudo mai status
sudo mai backup
sudo mai rollback
sudo mai rollback v1.0.0
sudo mai rollback v1.0.0 --with-db state/backups/<release-归档目录>
```

仅代码回退沿用现库，完成验活后自动开放。先判断目标版本能否读取现有迁移后的库。无 tag 时使用上一公开版本，当前候选失败时回到最后公开版本。

显式恢复双库时，校验同一份停写归档里的两份 dump、库名及摘要。提示目标 UTC 时间和被覆盖的写入窗口，交互输入 `restore` 或使用 `--yes`。确认后关门停写、备份当前现场，再依次按同配对重建双库、清理本站 Redis `mai-portfolio:*` 键及本站 Nginx 媒体缓存。三端验活后保持维护，抽查登录、文章和图片后执行 `mai open`。若某库还原失败，勿开放，修复报错后从同一对归档重新恢复。如果失败发生在 DROP 与 CREATE 之间，先以原属主重建缺失的空库，再重试。现场快照由站长保留至确认。

每日归档按顺序在线导出，存在跨库时间差。脚本保留最近 7 份在线归档和最近 1 份停写发版归档。每日归档适用于日常备份，`--with-db` 使用停写归档。归档仅含 PostgreSQL 数据，OSS 原件另做备份及版本保护。备份失败不会发布半份或轮换旧备份。对未验活候选重试发版时，现场另存为 rescue，保留最后一份正常发版归档。归档目录检查可发现头部和摘要错误，完整可恢复性以实际恢复为准。

每条维护命令在终端显示步骤和耗时。启动等待会重复打印服务状态，失败打印对应容器的尾部日志。通过 `mai status` 看站点、运行版本、三端 ready、磁盘、证书日期和最近备份。部署中断后，查看当场失败步骤和归档；修复依赖后重做 deploy 或 rollback。若失败发生在进入维护之前，原站可继续服务。

## 回归验证

在 Linux 安装 Python、Nginx ≥ 1.25.1 和 OpenSSL，从仓库根目录执行：

```bash
python3 -m unittest discover -s deploy/prod/scripts -v
bash -n deploy/prod/scripts/test_backup_failures.sh
bash deploy/prod/scripts/test_backup_failures.sh
```

网关测试运行真实 Nginx/TLS，使用本地 HTTP 上游替身。制品下载、部署与备份失败路径使用命令替身，摘要和归档目录发布使用真实文件。生产验收另跑三端真实容器、宿主双库恢复及 Redis 前缀清理，访问两个实际域名并验证 OSS 读写、SSH 隔离入口和公网放行。

## 匿名页面缓存

首次启用时先更新本机运维脚本，执行 `sudo mai cache --bypass`，再执行 `sudo mai setup` 安装网关。用 `sudo mai cache --status` 确认 BYPASS 和零文件，按上文 init 或 deploy 部署新版，验活后执行 `sudo mai cache --restore`。用两次 GET 检查访问日志 MISS → HIT，再携带弱 ETag 验证 304。冷 HEAD 不预热。登录、未知 Cookie 和查询串必须旁路。

- `sudo mai cache --status` 显示开关、文件数与字节数。ACTIVE 表示未设置旁路文件，仍需确认已安装新版网关。
- `sudo mai cache --clean` 只清理页面文件，保留目录、媒体缓存和当前开关。
- `sudo mai cache --bypass` 先原子旁路再清盘，适用于紧急下架、即时可见性验收或排障。命令不等待发版锁。确认源站正确后用 `sudo mai cache --restore` 恢复。

网关只存 Nitro 明确授信的匿名完整首页、博客列表、项目列表和文章详情，TTL 为 480 秒。过期首访同步回源，403、404、429 直接返回，刷新中的并发请求、超时和指定 5xx 可能读到旧页。旧文件不会因一次 404 自动删除，紧急撤回内容须主动旁路。停流后、回滚时及开放公网前自动清盘，防止隔离探活误命中旧版本或 HTML 引用失效资源。
