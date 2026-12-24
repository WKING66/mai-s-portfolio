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

站长从隧道打开 `/admin/profile`。执行 `sudo mai setup` 即可更新网关规则，无需发布应用制品。公网 443 对管理页面、管理 API、标签与管理写入返回 404。共享的资料、项目、文章接口开放公开列表、文章元数据与 slug 正文、公开导出和浏览计数。登录、注册和访客自己的账号操作继续可用。上传继续按 Spring 原有的会话、CSRF 和用途权限处理，素材上传仍要求 OWNER。通过隧道访问管理入口仍须应用鉴权。

```bash
sudo mai open
sudo mai deploy v1.1.0
sudo mai deploy v1.2.0 --stage
sudo mai deploy v1.2.0 --full
sudo mai open
sudo mai close
```

日常 deploy 校验完整发布标签和三份制品。Spring、AI、Web 分别比较解包内容和镜像配方，同内容镜像通过新标签引用，Compose 只替换镜像有变化的服务。重复部署同一标签或给同一组三端镜像发布新标签时保留容器。普通兼容切换保持公网放行、旁路匿名页面缓存，三端与内外 HTTPS 验活后清理旧页面并更新发布记录。单实例重建期间，调用正在替换的服务可能短暂失败。`--stage` 可对兼容更新显式关闭公网并等待 `mai open`。

数据库迁移输入变化、当前配置或版本无法核对、首次部署或显式 `--full` 时，进入 503，停止三端并核对停写，随后保存发版前双库归档。能核对 Compose 配置的迁移发布继续沿用未变化的容器，停写完成后启动这些容器。Spring 启动时执行 Flyway 校验。AI 迁移输入包含 Alembic 配置、迁移脚本、Settings 及其本地依赖，以及实际安装的迁移依赖 wheel 与版本约束。输入变化、无法安全比较、首次启动或显式全量部署时执行 Alembic。兼容的代码回滚也按服务切换。跨迁移回滚代码前须确认旧版能读取现库，恢复旧库仍须指定对应停写归档。已知不兼容的跨服务改动使用 `--full` 安排维护窗口。旧镜像只有制品摘要、没有构建配方摘要时，新标签会重建无法确认配方的镜像。更新运维脚本后执行一次 `sudo mai setup`，安装用于增量切换的缓存旁路规则。

候选 CI 按三端实际构建输入分别检查与可信祖先发布的差异，复用每份通过校验的原始制品。`manifest.json` 在同一标签下记录提交和各端复用来源。普通仓库文档和测试文件不影响服务构建。Java 普通注释和 AI 应用 Python 注释按解析结果比较，保留 Java 文档注释、Python 类型注释、字符串和其余构建输入。Vue、前端脚本和配置保留原文，因为注释可能参与工具链处理或输出。宿主机按发布摘要复用已缓存的三端制品，并按安装内容比较 ZIP/TAR，避免重新打包的归档时间戳导致镜像更新。手工准备正式 Release 时可原样带入未变化的制品，再生成该标签的完整校验清单。旧 `deploy/test-4c4g` 启动器仍负责旧测试环境，继续消费相同候选制品格式。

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

每条维护命令在终端显示步骤和耗时。启动等待会重复打印服务状态，失败打印对应容器的尾部日志。通过 `mai status` 看站点、运行版本、三端 ready、磁盘、证书日期和最近备份。增量切换失败时自动恢复上一个已验活版本。进程被强制终止后，`mai status` 显示未完成的切换，缓存继续旁路，`mai open` 拒绝放行。下一次 deploy 或 rollback 先核对中断记录中的三端镜像 ID 与 Compose 配置哈希。恢复前检查当前配置和将保留的容器，恢复后检查所有容器，再验活开放。记录只包含镜像标识和配置哈希等发布元数据。未指定版本且未要求恢复数据库的 rollback 在恢复结束后完成。若配置已变或旧记录缺少哈希，公网保持 503。还原原 Compose 文件及运行配置后可重试；无法核实时，选择已知且与当前数据库兼容的标签执行 `mai deploy <tag> --full --stage`，以当前配置停写、归档、完整重建。完整重建开始前会撤销旧的公网放行授权，并记录必须隔离验收的状态。重建失败后，普通 deploy、代码 rollback 和 open 都会保持维护。可重试 `mai deploy <tag> --full --stage`，或指定匹配的停写归档执行 `mai rollback --with-db <backup>`。任一路径成功后仍保持 503，核对隔离入口、迁移版本和数据后，明确执行 `mai open` 才能放行。全量操作中断时修复依赖后重做 deploy 或 rollback，并核对停写归档。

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
