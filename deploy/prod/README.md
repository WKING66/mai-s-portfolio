# 香港 2 核 4 GB 生产部署

公网入口是 Nginx 的 80/443。PostgreSQL、Redis、Spring、AI 和 Nuxt 通过本项目专用 Docker bridge 通信。宿主机防火墙开放 80/443，并将 SSH 限制为维护者出口。PG 与 Redis 数据卷独立于应用镜像，维护窗口只停止应用容器。

| 服务 | 内存硬限额 |
|---|---:|
| PostgreSQL / Redis | 512 / 160 MiB |
| Spring / AI / Nuxt | 1050 / 640 / 480 MiB |
| Nginx | 80 MiB |

常驻容器上限合计 2922 MiB。在 4096 MiB 主机约留 1174 MiB 给 OS、Docker 和余量。发版停应用后逐个组装镜像。高内存源码编译在预先构建资产的机器完成。这些是计划生产容器预算，正式机容量与构建峰值需重新实测。测试机使用宿主 PostgreSQL、Redis、Nginx，其 Spring / AI / Nuxt 限额为 1100 / 700 / 650 MiB，详见[测试部署](../test-4c4g/README.md)。

生产 Compose 固定 Java 的新提交 SSE 上限为 12，并为已受理轮次的续订预留 4 个线程（`SITE_GUIDE_CHAT_STREAMS_MAX_NEW`、`SITE_GUIDE_CHAT_STREAMS_RESUME_RESERVE`）。Python 执行器同时运行 12 轮，最多排队 4 轮（`EXECUTION_CONCURRENCY`、`EXECUTION_QUEUE_LIMIT`）。发版 probe 在切流前核对两个容器主进程注入的值。饱和时的客户端行为见[站点导览对话契约](../../resources/site-guide-chat-contract.md)。

## 首次安装

1. 在 Linux 主机安装 Docker Engine、Compose 2.30+、Bash、Python 3.9+、OpenSSL、curl、util-linux 和 coreutils。生产目录由维护者管理，Docker 操作权限等同 root。确认镜像与候选资产可取用，备足磁盘。
2. 复制 [配置模板](.env.example) 到同目录 `.env`，权限设为 0600。用正式 HTTPS 站点 origin 同时配置 Nuxt 与管理端允许来源。端到端使用同一组内部 token，两个应用分别注入。DB、Redis 和服务 token 使用至少 32 字符的 URL 安全随机值。加密密钥用 Fernet 格式并另行安全备份。OSS 用私有 Bucket 和专用前缀，限定密钥对象权限。
3. 证书以公开信任的完整 PEM 证书链和对应私钥配置。证书和私钥分别以单文件 bind mount 挂入容器。续签以原子重命名替换文件或切换软链时，旧容器仍绑定原文件。维护者在校验证书后须用生产配置执行 `compose up -d --no-deps --force-recreate nginx` 重新挂载，再从公网核对实际服务证书。只有原地更新同一文件时，才可在 `nginx -t` 成功后重载进程。准备 RSA PKCS#8 私钥及配对 SPKI PEM 公钥。私钥只授权容器 UID 10001 读取。启动器校验证书链、域名、TLS 密钥、RSA 私钥及配对关系，并派生 Nuxt 消费的 Base64 SPKI 公钥。证书和密钥路径必须是宿主机绝对路径。
4. 首次初始化基础服务，在此目录运行以下命令。空闲时完成镜像预拉取，并验证卷位置。公开入口初始返回维护页。

   ```bash
   bash -c 'source scripts/common.sh; load_config; lock_state; compose up -d postgres redis nginx'
   ```

5. 进入 PostgreSQL 管理会话，通过下列入口配置两个独立库与同名配置对应的独立应用角色。分别创建 LOGIN 角色，用 `\password` 交互设置对应口令，创建各自拥有的目标库。切换到 AI 库，用管理员在 `public` 安装 `vector` 和 `pg_trgm` 扩展，应用迁移负责其专用 schema。确认现有数据迁入与应用角色权限正确。已有数据的首次部署，先恢复配对数据库与之前备份的 Fernet 密钥。

   ```bash
   bash -c 'source scripts/common.sh; load_config; compose exec postgres psql -X -U postgres -d postgres'
   ```

6. 正式候选需包含 Java、AI、Nuxt readiness 合同。将已核对候选 SHA 的 Linux 运行资产放入 `artifacts/<完整 SHA>/`，包含 `spring.jar`、`ai.tar.gz`（含 wheelhouse）、`web.tar.gz`（含 Nitro `.output`）和经可信构建机提供的 `SHA256SUMS`。校验文件按上述字典顺序用 `sha256sum spring.jar ai.tar.gz web.tar.gz` 生成。Nuxt 构建时设 `NUXT_BACKEND_URL=http://spring:9333`，因为 Nitro routeRules 在构建时读取该值。Linux 主机架构与资产保持一致。

## 夜间发版、恢复与备份

生产 Compose 直接向 AI 进程注入 `AI_ENVIRONMENT=prod`，供 `app_factory()` 显式选择生产模式，无需在 `.env` 中填写。

1. 更新 `RELEASE` 为完整候选 SHA。先运行 `bash scripts/release.sh --dry-run`，它只校验本地配置、证书和密钥材料、Compose 模板及资产摘要。正式发版在切维护页前还会核验数据库与 Redis 凭据、仍在运行的应用所用目标库、容器内 RSA 配置以及 `nginx -t`。维护页切换、停写、备份、迁移和验活只在正式发版中执行。发布窗口禁止另开写方。
2. 在窗口内执行 `bash scripts/release.sh`。Nginx 以网关目录内的放行标记控制切流，标记缺失时只提供维护页。脚本确认公网入口处于维护状态后停止旧应用，并查两库无其他客户端连接，再导出带目标库名与 SHA-256 的配对备份。
3. 脚本依次组装镜像、运行 Alembic、启动 Java 触发 Flyway。等 Java ready 后启动 AI 与 Nuxt。放行要求三端内网 ready、两方向受保护 GET 契约通过，且每个受保护接口均拒绝错密和无密请求。模型路由、知识库有效空间与公开来源应提前完成初始化。首次内容初始化仍在维护窗口内完成。
4. 切换失败时退出非零并保留维护页。通过 `state/pending` 核对候选 SHA，核查失败步骤和最近一次配对归档。任何迁移已执行的情况，先判断两个数据库能否兼容旧版本。需要恢复数据时，停写后由维护者从同一配对恢复两个数据库。确认恢复或修正完成后移走 `state/pending`，再按完整发版流程重新验活和切流。
5. 每日执行 `bash scripts/backup.sh`。两份在线快照各自一致，发版前停写备份才提供同一停写窗口的配对。将完整配对和加密密钥分别传到受限的异机备份位置。
6. 在空闲时执行 `bash scripts/restore-verify.sh <pair-目录名>`。脚本用无网络、无生产卷的临时 PostgreSQL 实例对两份归档完整回放。应用权限、使用原 Fernet 密钥解密模型配置以及真实查询需在授权的隔离演练环境另行验证。
7. 每日执行 `bash scripts/retention.sh`，也可加 `--dry-run` 查看范围。保留最近 7 对归档、活动镜像和每个应用的上次实际切流的镜像。待恢复期间保留全部资产。Docker 每容器最多 3 个 10 MiB 日志段，Java 文件日志另由 Logback 限制为 30 MB，清理范围限于生产项目。

## 公网监控与宿主巡检

在 UptimeRobot 添加 HTTPS GET 监控，目标为正式域名的 `/healthz`，用 200 状态并匹配 `{"status":"ok"}`。维护、站点 readiness 失败及限频返回 503 和 `{"status":"unavailable"}`，响应不含组件详情。另加首页及公开资料 API 拨测，证书到期阈值设为 14 天。用支持证书过期告警的监控计划或云厂商拨测。真实 SSE 检查客户端首帧及后续帧，静态 JS 检查 `Content-Encoding`、`Vary` 和解压后内容。

Nginx 通过请求的 `Via` 头判断 `gzip_proxied` 的适用范围。静态资源按现有 gzip 配置验证，SSE 继续禁用压缩。

将企业微信 Webhook 完整地址安全写进 `state/wecom-url` 并设置 0600。运行 `bash scripts/host-health-alert.sh --dry-run`，输出仅含固定指标名。告警只涵盖磁盘或 inode 超过 80%、容器 OOM 或重启、三端内网 readiness、每日配对备份间隔超过 26 小时。上线演练应触发一次受控故障，核实告警送达。以下是维护账号的 cron 示例，路径替换为真实生产目录。

```cron
*/5 * * * * cd /srv/mai-portfolio/deploy/prod && /bin/bash scripts/host-health-alert.sh
15 3 * * * cd /srv/mai-portfolio/deploy/prod && /bin/bash scripts/backup.sh
35 4 * * * cd /srv/mai-portfolio/deploy/prod && /bin/bash scripts/retention.sh
```
