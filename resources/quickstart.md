# 从空库启动三端

以下为本地开发步骤，命令按 PowerShell 编写，每个服务从仓库根目录另开终端。静态核对，未实跑冷启动。先验证服务可达，再配置真实模型和 OSS，这两项需要自己的服务账号。

## 1. 准备开发环境

- 安装 JDK 21（`JAVA_HOME` 指向该 JDK）、Python 3.12、uv、Node.js 24、pnpm 12.4.1、OpenSSL 和 PostgreSQL 客户端。Java 用仓库 Maven Wrapper，首次需联网下载。Windows 建议克隆到短路径，避免深层 Java 包超长。
- 启动 PostgreSQL 与 Redis。准备两个独立空库并分配各自的库所有者。业务库固定叫 `portfolio_dev`，AI 库示例叫 `mai_portfolio_ai`，可在同一实例。AI 库所在服务器要安装 pgvector 和 pg_trgm 支持。若从空实例开始，可用有创建数据库和角色权限的账号连接 `psql`，逐行执行下例。`\password` 交互设密，已有角色或库跳过对应创建步骤。仅在 AI 库安装扩展，见[两套迁移](database/README.md)。

```text
CREATE ROLE portfolio_dev LOGIN;
\password portfolio_dev
CREATE DATABASE portfolio_dev OWNER portfolio_dev;
CREATE ROLE portfolio_ai LOGIN;
\password portfolio_ai
CREATE DATABASE mai_portfolio_ai OWNER portfolio_ai;
\connect mai_portfolio_ai
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
```

在仓库外安全目录生成登录用 RSA-2048 密钥对（新文件名，勿覆盖已有密钥）。下一条命令输出的单行公钥给 Nuxt，PKCS#8 私钥只给 Java。

```powershell
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out auth.pem
openssl pkey -in auth.pem -pubout -outform DER -out public.der
[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path public.der).Path))
```

## 2. 启动 AI 服务

按 [AI README](../mai-portfolio-ai-server/README.md) 安装、生成凭据、填写数据库连接、迁移至 head 并启动 9344。确认 `/internal/v1/health/ready` 返回 `ready`。首次先保持知识同步关闭，等 Java 和模型就绪后再启用。

## 3. 启动网站后端

对照[根模板](../.env.example)、[公共配置](../mai-portfolio-backend/mai-portfolio-launch/src/main/resources/application.yml)和 [dev 配置](../mai-portfolio-backend/mai-portfolio-launch/src/main/resources/application-dev.yaml) 向 **Java 进程** 注入变量。根目录的 `.env` 不会自动加载。PowerShell 可用 `$env:REDIS_PORT='6379'` 这样的进程变量，敏感值通过本地安全配置注入。

| 用途 | 首次启动填写 |
| --- | --- |
| 数据 | `PSQL_HOST`、`PSQL_PORT`（默认 5432）、`PSQL_USERNAME`、`PSQL_PASSWORD`。Redis 用 `REDIS_HOST`、`REDIS_PORT`、`REDIS_PASSWORD`、`REDIS_DATABASE` 和独立 `REDIS_KEY_PREFIX`。dev 未注入端口时用 **6380**，模板为 **6379**，按实际实例显式设置 |
| 站长 | 空库设置 `PORTFOLIO_BOOTSTRAP_ENABLED=true`，并用 `SPRING_APPLICATION_JSON` 注入 `{"portfolio":{"bootstrap":{"initial-password":"<替换为随机初始密码>"}}}`。至少 12 字符且不超过 190 个 UTF-8 字节。dev 单设模板中的 `OWNER_PASSWORD` 不会绑定 [BootstrapProperties.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-system/mai-portfolio-module-system-service/src/main/java/dev/amai/portfolio/system/config/BootstrapProperties.java)。首次登录后关闭初始化并移除初始密码，已有账号不会重置 |
| 认证与助手 | `AUTH_RSA_PRIVATE_KEY_LOCATION` 填私钥绝对文件 URI（如 `file:///C:/keys/auth.pem`）。`SITE_GUIDE_AI_TOKEN` 与 AI 的 `AI_SERVER_TOKEN` 一致，`SITE_GUIDE_AI_BASE_URL` 默认 `http://127.0.0.1:9344` |
| 存储 | 默认 `MEDIA_STORAGE=oss`，必须填自己的 `OSS_ENDPOINT`（HTTPS 根地址）、`OSS_BUCKET_NAME`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`。只做离线排障可显式用 `MEDIA_STORAGE=local`，不能据此验证签名直连 |

```powershell
cd mai-portfolio-backend
$env:SPRING_PROFILES_ACTIVE = "dev"
.\mvnw.cmd -v
.\mvnw.cmd -pl mai-portfolio-launch -am clean package -DskipTests
java -jar .\mai-portfolio-launch\target\mai-portfolio-launch-0.1.0-SNAPSHOT.jar
```

Linux/macOS 用 `sh mvnw` 或已安装的 `mvn`，路径分隔符换为 `/`。也可导入 [pom.xml](../mai-portfolio-backend/pom.xml) 运行 [PortfolioApplication.java](../mai-portfolio-backend/mai-portfolio-launch/src/main/java/dev/amai/portfolio/PortfolioApplication.java)。启动入口要求显式选定 `dev` 或 `prod`。Flyway 随启动执行。新终端执行 `Invoke-RestMethod http://127.0.0.1:9333/api/v1/profile` 应得到站点资料。失败先看启动日志中的迁移、Redis 和初始化错误。

## 4. 启动前端并验收

按[前端 README](../mai-portfolio-frontend/README.md) 配置公钥与代理，进入 `mai-portfolio-frontend` 执行 `pnpm install --frozen-lockfile` 和 `pnpm dev`。从 3000 的登录页以 `owner` 登录，检查 `GET /api/v1/auth/session` 返回站长身份。新建纯文本草稿、发布后在匿名窗口打开，确认读到正式正文。再按[助手联调](site-guide-ai-local.md)验证一轮对话。仅出现登录页不能证明数据库或模型可用。

单机生产首次初始化使用 [生产部署手册](../deploy/prod/README.md) 的 `mai init`，在真实 `prod` 环境下短暂开启站长引导。已有同名账号不会被重置。引导完成后以默认关闭引导的配置启动。模型和文章都可在完成隔离验收并开放站点后添加。

## 接口速查

后端 `prod` profile 关闭 Springdoc 文档路由、Knife4j UI 和默认静态资源映射。带 `@ApiLog` 的入口只记录 HTTP 方法、路由模板、耗时和异常类型，生产日志的异常格式也省略可能回显请求数据的异常消息与堆栈。开发环境仍可使用本地 API 文档和脱敏载荷日志。

`POST /api/v1/assets` 在会话鉴权后按用途分流。头像使用登录账号 ID 作为 Redis 固定窗口的键，首次提交起 10 分钟内最多受理 5 次，后续返回 HTTP 429 和 `RATE_LIMITED`。文章插图和附件继续走 OWNER 授权和文件校验流程。

前端开发地址：<http://127.0.0.1:3000>，通用登录页：<http://127.0.0.1:3000/login>，普通用户注册页：<http://127.0.0.1:3000/register>。后端本地 Knife4j 可视化文档：<http://127.0.0.1:9333/doc.html>，原始 OpenAPI 数据：<http://127.0.0.1:9333/v3/api-docs>。普通用户和站长共用会话接口，只有有效 OWNER 能访问管理页面和接口；公开阅读不要求登录。正式部署前需同时关闭或保护 Knife4j 页面与 OpenAPI 数据端点。

通用认证协议：前端从 `NUXT_PUBLIC_AUTH_RSA_PUBLIC_KEY` 读取固定 SPKI 公钥，后端从 `AUTH_RSA_PRIVATE_KEY_LOCATION` 读取外部 PKCS#8 RSA-2048 私钥。前端用 Web Crypto 的 RSA-OAEP SHA-256 加密密码，`POST /api/v1/auth/session` 仅提交 `username`、`encryptedPassword`；校验后设置 HttpOnly Cookie，并返回角色和 CSRF 令牌。`GET` 查询会话，`DELETE` 注销且要求 `X-CSRF-Token`。没有挑战、公钥获取接口或客户端 SHA-256 密码摘要。RSA 单次明文上限为 190 个 UTF-8 字节；Knife4j 不自动加密密码，请用登录页验证。

普通用户注册：`POST /api/v1/auth/register` 使用相同的密文请求字段和来源校验，不要求预先登录或 CSRF。用户名去首尾空格后须为 3–64 位 ASCII 字母、数字、下划线或连字符；不区分大小写判重，重复返回 `409`。密码至少 12 位，仅支持英文字母、数字、下划线及可见 ASCII 英文标点；受 RSA 密文流程限制，上限仍为 190 字节，注册密码先去首尾空白后校验及加密，服务端同样规范化后保存；不允许内部空格、其他空白或控制字符。登录维持实际密码匹配，不改已有账号密码。以上规则均由服务端校验；账号固定为启用的 NORMAL，额外的类型/状态/角色字段不能改变这些值。数据库只保存 Argon2id 哈希。注册成功返回用户名，不自动登录；普通账号没有管理权限。注册与登录的限流规则由接口注解统一声明，不再读取旧的 `portfolio.security.*attempt*` 配置。当前尚未实现邮件验证或找回密码。

网站资料：公开调用 `GET /api/v1/profile` 读取当前资料和 `updatedAt`；`PATCH /api/v1/profile` 仅限 OWNER，须提交全部五个可编辑文本字段、原样带回 `updatedAt`，并附上会话中的 `X-CSRF-Token`。GitHub、邮箱传 `null` 或空白可取消公开；过期的 `updatedAt` 返回 `409`，头像、简历和 SEO 配置不会被此接口修改。

统一资产：`POST /api/v1/assets` 接收 multipart 的 `file`、`usage`；AVATAR 允许有效登录账号，IMAGE/ATTACHMENT 要求 OWNER。头像、封面、博客插图和附件共用一套上传链路，返回资产 ID、`resourceUrl`。头像通过 `PUT /api/v1/account/avatar {"assetId":...}` 绑定本人上传的头像资产，项目封面随项目快照的 `coverMediaId` 绑定。浏览器直接使用同源路径，上传者或 OWNER 可读取私有文件。开发可用 local 走代理。生产设置 `SITE_ORIGIN` 和固定的 `MEDIA_PATH_SECRET`，详见[媒体分发与公开读取](api/media-delivery.md)。

项目业务统一在 `/api/v1/projects`，标签在 `/api/v1/tags`；角色由操作权限体现。博客已接入统一 Document：支持 Markdown 导入、唯一工作草稿、显式发布/下架/恢复、草稿与文章删除、标签与导入追踪、资源直连展示及登录后的 MD/ZIP 导出。完整链路及流程图见 [文档导入导出说明](architecture/document-import-export.md)。

本地开发启动成功后，终端会打印 Knife4j 与 OpenAPI 地址。开发后端仅监听 `127.0.0.1`；`portfolio.api-log.enabled` 在 `dev` 环境默认开启，其余环境默认关闭。AOP 只记录显式标注 `@ApiLog` 且已经进入 Controller 的接口调用，记录路由、耗时及截断后的入参/出参；密码、令牌、Cookie、邮箱、Markdown 正文及 OSS 签名地址内置脱敏，文件/字节流直接省略。需要额外隐藏业务字段时配置 `portfolio.api-log.additional-sensitive-fields`，单条内容上限由 `portfolio.api-log.max-payload-length` 控制。未标注接口以及鉴权拦截阶段拒绝的请求不经过 Controller AOP。

传输安全：本地回环 HTTP 仅供开发。请求体中的密码用固定 RSA-OAEP 公钥加密，但 HTTP 下公钥及前端脚本都可能被中间人替换，因此这**不能替代 HTTPS**；非本机 HTTP 浏览器通常也不开放 Web Crypto。生产认证拦截器仍要求 HTTPS；可信反向代理、安全 Cookie 和文档访问策略见[部署说明](../deploy/test-4c4g/README.md)，当前开发配置不得直接作为公网安全配置使用。

## V8 内容模型升级

V8 将旧当前/发布指针迁为工作草稿与正式正文槽位，删除未选中的历史版本及旧 role/alt_text 字段。升级前必须暂停旧后端写入，完成完整可恢复数据库备份，在隔离副本演练后再启动新后端执行 Flyway；不要手工重复执行 SQL。原业务数据需按旧指针核对，原 Asset 文件不删除。新后端不能和 V7 后端同时写同一库，回退需要匹配的代码与数据库备份，不能只回退应用包。

API 的 revision/contentId、标签及新状态动作见 [博客契约](api/blog-document.md)。前端完成适配后再进行页面联调。

## SEO 域名配置

正式域名确定后，在 Nuxt 运行进程中设置 `NUXT_PUBLIC_SITE_URL` 为完整 HTTP(S) 根地址（部署使用 HTTPS）。该地址只能包含协议、域名及可选端口，不接受凭据、业务路径、查询或片段；前端不会从请求 Host 推断公开域名。生产构建无需为域名重新编译，运行时读取 Nuxt `runtimeConfig.public.siteUrl`。

此项默认留空：公开页面标记 `noindex,nofollow`，不输出 canonical、`og:url` 或结构化数据；`/robots.txt` 禁止抓取，`/sitemap.xml` 与 `/llms.txt` 返回明确的 `503` 配置未就绪状态。配置有效地址后，公开页面输出规范地址、简洁分享元数据（标题、规范链接与摘要，不硬凑默认分享图）及结构化数据：首页输出 `WebSite`（`#website`）、全站唯一 `Person`（`#author`）与 `ProfilePage`；项目页输出 `ItemList`/`CreativeWork`；公开文章页输出 `BlogPosting`（`#article`）与 `BreadcrumbList`；博客搜索结果页输出 `noindex,follow` 且不将 canonical 指回普通列表。`/sitemap.xml` 与 `/llms.txt` 按需匿名拉取 `PUBLIC` 公开内容，不与 `ai_index_enabled` 耦合，上游异常时返回可重试 `503` 拒绝吐残缺结果。Nuxt 同时提供内网探针 `/health/live`（仅进程存活）与 `/health/ready`（短超时核验后端 `/api/v1/profile` 有效响应，异常脱敏返回 `503`）。后台、登录和无权限页继续禁止索引；收录、排名和 AI 引用需在部署后验证，不能由本地元数据保证。


## 最小回归

在各端目录分别运行 Java `.\mvnw.cmd -pl mai-portfolio-launch -am test-compile`（只编译）、前端 `pnpm typecheck`、`pnpm test`、`pnpm build` 和 AI `uv run --frozen pytest tests/test_model_routing.py`。按[维护地图](README.md)选择定向检查，单元测试不能代替真实联调。


在后端目录验证受理、静态规则、额度恢复和同步回报，可运行以下定向测试。它们使用测试替身，不能证明真实 PostgreSQL、Redis 或供应商可用。

```powershell
.\mvnw.cmd -pl mai-portfolio-launch -am "-Dtest=AgentConversationRecoveryTest,KnowledgeSyncServiceTest" "-Dsurefire.failIfNoSpecifiedTests=false" test
```

确认 [AgentConversationRecoveryTest.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/test/java/dev/amai/portfolio/agent/service/impl/AgentConversationRecoveryTest.java) 与 [KnowledgeSyncServiceTest.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-knowledge/mai-portfolio-module-knowledge-service/src/test/java/dev/amai/portfolio/knowledge/service/KnowledgeSyncServiceTest.java) 均有实际执行记录。
