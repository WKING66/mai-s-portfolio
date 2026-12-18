# 2 核 4 GB 单机测试部署

测试机运行 Nuxt、Spring 和 AI 三个 Compose 容器，PostgreSQL 16 + pgvector、Redis 和 Nginx 由宿主机维护。各业务端口只监听回环，站点经 SSH 转发访问。

测试机 Spring / AI / Nuxt 容器限额分别为 1100 / 700 / 650 MiB。计划生产环境采用容器化中间件及不同预算，见[生产部署](../prod/README.md)，正式机需重新实测。为兼容既有脚本与发布协议，目录、工作流和标签保留历史名称。

## 首次安装与现有主机接入

在维护窗口前准备 Docker Engine、Compose 2.30 以上、PostgreSQL 客户端、jq、curl、util-linux 和 Nginx。先建立 `portfolio_test` 与 `mai_portfolio_ai_test`，分别分配应用数据库账号。向 AI 库安装 pgvector，并按 AI 环境变量约定准备测试 schema。Redis 使用单独的测试数据库、口令和键前缀。限制 PostgreSQL、Redis 和 Nginx 的业务监听为回环。云安全组只允许已核对的 SSH 出口访问 22，维护者先验证独立控制台恢复。安装过程沿用已有 SSH 账号、公钥和防火墙。

以维护者权限创建无登录 shell 的宿主账号 `mai-spring`，运行脚本会读取其实际 UID/GID。将共用的媒体和 Spring 日志目录授权给该账号，将认证私钥设为该账号可读，保留只读容器挂载。检查父目录的遍历权限，部署账号无需读取密钥或应用环境文件。Nginx 需要维护者提供适用于 localhost 和 127.0.0.1 的测试 TLS 证书，启用 `nginx/mai-portfolio.conf` 前先运行 `nginx -t`。

将三个 Dockerfile 和 `docker-compose.yml` 安装到 `/etc/mai-portfolio/`，由 root 拥有且仅 root 可修改。部署脚本安装为 `/usr/local/sbin/mai-portfolio-deploy`（root:root 0755），拉取入口安装为 `/usr/local/bin/mai-portfolio-pull`（root:root 0755）。用 `visudo` 移除旧助手及旧状态脚本的 sudo 授权，仅保留下列入口。

```sudoers
mai-deploy ALL=(root) NOPASSWD: /usr/local/sbin/mai-portfolio-deploy ^deploy\ test4c4g-[0-9a-f]{12}$, /usr/local/sbin/mai-portfolio-deploy status
```

脚本在 root 私有的 `/var/lib/mai-portfolio-deploy` 保存活动版本、未完成切换和备份。接入已有 Compose 环境前，由维护者核对三个容器镜像标签与原发布记录，将当前完整标签写入该目录的 `current.json`，例如 `{"release":"test4c4g-0123456789ab","previous":""}`。核对原 Compose 项目是 `mai-portfolio`。使用 systemd 跑应用的旧环境在切换前由维护者停用旧应用 unit 并确认 3000、9333 和 9344 均已释放。

## 运行配置

将现有配置通过安全渠道注入 `/srv/mai-portfolio/shared/env/{spring,ai,web}.env`，文件由 root 管理，只供 Compose 读取。Compose 使用原样值，每行 `NAME=value`，值里的引号会作为值的一部分。

| 组件 | 必须配置或核对的变量 |
| --- | --- |
| Spring | `SPRING_PROFILES_ACTIVE=prod`，`SPRING_DATASOURCE_DRUID_URL`、`SPRING_DATASOURCE_DRUID_USERNAME`、`SPRING_DATASOURCE_DRUID_PASSWORD`，`REDIS_PASSWORD`、`REDIS_DATABASE`、`REDIS_KEY_PREFIX`，`AUTH_RSA_PRIVATE_KEY_LOCATION` 指向已挂载的 PEM URI，ADMIN_ALLOWED_ORIGINS 指定实际 HTTPS 站点来源，`SITE_GUIDE_AI_TOKEN` 与 AI 侧一致。 |
| 日志与本地媒体 | `LOG_FILE=/srv/mai-portfolio/shared/logs/spring/mai-portfolio.log`，`MEDIA_LOCAL_DIRECTORY=/srv/mai-portfolio/shared/media`，`MEDIA_STORAGE=local`。 |
| OSS | 使用独立测试 Bucket，或在共享私有 Bucket 中设置专用 `OSS_KEY_PREFIX`（如 `test/mai-portfolio-a/`），并将凭据的对象权限限于该前缀。设置 `MEDIA_STORAGE=oss`、`OSS_ENDPOINT`、`OSS_BUCKET_NAME`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`。 |
| AI | `docker-compose.yml` 默认注入 `AI_ENVIRONMENT=test`。按测试库配置 `DATABASE_URL`、`AI_DB_SCHEMA`、`AI_SERVER_TOKEN` 和 `CONFIG_ENCRYPTION_KEY`，并通过管理界面配置模型。 |
| Web | 使用同机 API 地址和回环监听。 |

升级已有测试主机时，将新版 Compose 安装到 `/etc/mai-portfolio/docker-compose.yml`。若继续使用尚未声明 `AI_ENVIRONMENT` 的旧 Compose，在 `/srv/mai-portfolio/shared/env/ai.env` 补充 `AI_ENVIRONMENT=test`。

切换到 `AI_ENVIRONMENT=prod` 时，先在宿主机 Compose 的 `ai.environment` 中将该值改为 `prod`。Compose 的 `environment` 优先于 `ai.env`。启动前核对以下条件。

- 显式设置 `JAVA_BACKEND_BASE_URL`、`KNOWLEDGE_SYNC_ENABLED=true`、`KNOWLEDGE_RAG_ENABLED=true`、`AI_DB_SCHEMA` 和用于解密现有供应商密钥的 `CONFIG_ENCRYPTION_KEY`。Java 地址须为 HTTP 或 HTTPS 地址，且不含凭据、查询参数或片段。继续提供与 Spring 一致的 `AI_SERVER_TOKEN`。
- `DATABASE_URL` 指向 AI 数据库，且不含 `options` 或 `connect_timeout` 查询参数。若同时设置 `AI_DATABASE_URL`，两者必须一致。
- AI 数据库已执行 Alembic `0016` 或更高版本，应用账号可使用 `public` 下的 pgvector（扩展名 `vector`）和 `pg_trgm`。库中已有知识空间指针和生效提示词，以及已配置的 Chat 和 Embedding 路由。所有生效路由的参数须有效，供应商密钥须可解密。

GitHub 公共 Release 的元数据通过直连 TLS 核对。若大文件需要代理，由维护者在 `/etc/mai-portfolio/github-transfer.curl` 配置受信任的出站代理，文件 root-only，仅用于传输，不增加入站端口。连接失败、持续 15 秒低于 8 KiB/s 或资产校验失败时，丢弃该次代理取得的文件，当前版本余下的资产改用直连。直连同样核对 GitHub 官方大小和 SHA-256。测试主机无需 GitHub 写权限令牌。直连和代理都太慢时，可为 mai-deploy 准备可写的 /srv/mai-portfolio/incoming 目录，然后通过现有 SSH 将官方同名资产上传到该目录的完整标签子目录。部署入口仍独立向 GitHub 取证，只接受匹配摘要的私有副本。维护者在发布成功后清理已上传的临时文件。

新建数据库首次启动时，由维护者通过环境注入 PORTFOLIO_BOOTSTRAP_ENABLED=true 和 PORTFOLIO_BOOTSTRAP_INITIAL_PASSWORD，初始化站点与管理员。初始化成功后移除初始密码并关闭该开关。已有站点继续使用现有数据库与账号。

旧环境从本地存储切换到 OSS 前，按数据库的逻辑对象键把已引用文件复制到目标前缀，逐项校验内容并保留本地副本。确认发布验收通过后再处理本地数据。

## 同域媒体缓存

在 `spring.env` 中设置测试环境独立的 `MEDIA_PATH_SECRET`（`openssl rand -hex 32`）和实际访问站点的 `SITE_ORIGIN`，后者用于导出绝对链接。选择私有 OSS 时可使用生产配置档。使用 local 存储时以 dev 档启动，显式设置 `PORTFOLIO_SECURITY_REQUIRE_HTTPS=true` 并保留运行配置中的测试库、Redis 与前缀设置。

按实际 Nginx worker UID/GID 准备 `/var/cache/mai-media`，目录归 worker 所有，置为 2770。发布脚本读取目录 GID，并将其作为 Spring 容器附加组。验收时由 Nginx 创建真实缓存项并确认 Spring 能删。该目录独立于宿主本地原件和日志。

使用 `nginx -t` 校验后重载。对成功媒体验证 MISS/HIT、无关查询串同键、HEAD 与无 Range 分片；对下架后的旧路径核对 404、10 秒负缓存及再上架后的首次回源。发布及撤回前后分别测私有路径，确认 Nginx 无缓存文件、非上传者拒绝、已授权条件请求正常。网关缓存 8 GiB，成功响应留存 30 天，浏览器公开副本最长 7 天；私有浏览器缓存为 24 小时。

若需在宿主补删，维护者从仓库将 `deploy/prod/scripts/purge-media` 安装为受控运维脚本，并运行 `purge-media --cache-dir /var/cache/mai-media "$MEDIA_PATH"`。数据库恢复、回滚网关或更换密钥时，暂停访问并等待在途请求结束后清空该专用缓存目录。核对 2C4G 下慢客户端、限流和真实 64 MiB 附件的延迟、Nginx RSS 与磁盘预算后再扩大试用。

## 发布和失败恢复

1. 将 `test` 快进到 `dev` 上选定的候选提交并推送 `test`。候选须为 `test` 第一父链上的完整 SHA，并通过该 SHA 在 `test` 上的 `PR gate` push 运行。本次推进涉及 Java、Nuxt 或 AI 应用产物的源码、运行配置、迁移或构建输入时，工作流自动构建、生成资产校验值，并在资产全部上传后公开发布测试预发布版，排除在 Latest 之外。仅改文档、测试、CI 或宿主机部署脚本和配置时，PR gate 继续按范围检查。需要验证发布流程本身时，待工作流进入默认分支后，可从 `test` 手动运行 `test-4c4g release candidate`，传入完整 SHA。候选备注随清单公开，请只填可公开的测试信息。
2. 部署负责人核对候选 SHA、标签指向、门禁、构建、预发布状态和全部官方资产摘要，再在测试机运行 `mai-portfolio-pull test4c4g-<sha12>`。测试机可直接从 GitHub 匿名下载。部署助手验证官方标签、发布状态、资产长度和完整 SHA-256，并在特权目录隔离下载。镜像内使用非 root 账号解包和迁移。
3. 仅在获批窗口切换。该脚本先确认应用监听已消失，并确认两个测试库都没有其他客户端，再导出两库。切换期间确保没有外部作业重连写入。备份失败时尝试恢复切换前实际运行的版本。
4. 迁移开始后的失败会停止候选，保留 `pending.json`、该次配对备份和迁移日志。维护者核对两库状态，必要时从同一备份点恢复两库，再用记录中的 `previous` 启动切换前版本。确认健康、数据库和活动版本记录一致后才清理 `pending.json`。数据库恢复由维护者操作。
5. 部署成功后查看 `sudo -n /usr/local/sbin/mai-portfolio-deploy status`，核对活动标签、容器和业务探活。确认健康后保留当前版和一个可回退的上一版镜像。只清理属于该部署且超过保留范围的容器和镜像，避免全局清理。数据库备份按恢复需要保留。

## 验收

通过现有 SSH 白名单建立本机隧道，检查首页、公开 API、登录、跨账号和边界。用真实测试模型核对流式正文与终态，单独核对 Embedding 和 通过同域媒体端点读取私有 OSS。用外部客户端的流式负载配合宿主机资源指标报告结果。
