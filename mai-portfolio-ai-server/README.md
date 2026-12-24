# AI 服务

FastAPI 仅供 Spring 内部调用。网站保存正式问答，Python 负责供应商配置、执行快照、工具和检索。先按[快速开始](../resources/quickstart.md)准备单独的 PostgreSQL 库及扩展。以下命令在本目录执行，静态核对，未实跑冷启动。

## 安装与初始化

[pyproject.toml](pyproject.toml) 限定 Python 3.12。安装 uv 后执行

```sh
uv sync --frozen --python 3.12
uv run --frozen python -m app.keygen
```

第二步只用于全新环境。[keygen](app/keygen.py) 依赖 cryptography，独占创建本目录 `.env`，不要先复制 [.env.example](.env.example)。已有文件时跳过生成并保留原密钥。若已有空模板，可用 `--output` 指向仓库外的新安全文件，再将两项密钥填入模板对应的本地 `.env`。不要提交文件或输出密钥。

按 [Settings](app/config.py) 补齐变量。进程环境优先于文件，普通空值忽略。

| 配置 | 作用与默认值 |
| --- | --- |
| `DATABASE_URL` | 必填，形如 `postgresql://<用户>:<编码后的密码>@127.0.0.1:5432/mai_portfolio_ai`。端口取实际映射，模板的 5433 只是示例。兼容 `AI_DATABASE_URL` |
| `AI_DB_SCHEMA` | 默认 `site_guide`，迁移账号须可建 schema，迁移和运行使用同一值 |
| `AI_SERVER_TOKEN` | 至少 32 字符，与 Spring `SITE_GUIDE_AI_TOKEN` 相同 |
| `CONFIG_ENCRYPTION_KEY` | Fernet 密钥，保存和读取供应商密钥所需，随数据库安全备份，不能随启动重新生成 |
| `JAVA_BACKEND_BASE_URL` | 默认 `http://127.0.0.1:9333`，显式空值停用 Java 回调 |
| `EXECUTION_CONCURRENCY`、`EXECUTION_QUEUE_LIMIT` | 并发与排队上限，默认 2、8 |
| `KNOWLEDGE_SYNC_ENABLED`、`KNOWLEDGE_RAG_ENABLED` | 默认均为 false。分别控制同步与检索，先配置 Embedding 再开启 |
| `KNOWLEDGE_SYNC_POLL_SECONDS`、`KNOWLEDGE_SYNC_CHAT_THRESHOLD` | 默认 2 秒、4，控制同步节奏及聊天负载让行 |
| `CHAT_TIMING_ENABLED` | 默认 false，联调追踪首字用 |

## 迁移与启动

[迁移入口](migrations/env.py) 同样会构建 Settings。检查连接指向 AI 库，执行完整迁移，模板中的旧版本号不能用作停止点。

```sh
uv run --frozen alembic upgrade head
uv run --frozen alembic current
AI_ENVIRONMENT=dev uv run --frozen python -m uvicorn app.main:app_factory --factory --host 127.0.0.1 --port 9344
```

[app_factory](app/main.py) 由 Uvicorn 调用，端口由命令指定，启动模式须显式设置。Windows 若 psycopg 提示不支持 Proactor，用以下命令替换最后一行，在 Python 3.12 先设置事件循环策略。

```powershell
$env:AI_ENVIRONMENT = "dev"
uv run --frozen python -c "import asyncio,uvicorn; asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy()); uvicorn.run('app.main:app_factory', factory=True, host='127.0.0.1', port=9344, loop='asyncio')"
```

## 生产配置与探针

显式设置 `AI_ENVIRONMENT=prod`，通过进程环境注入 `DATABASE_URL`、`AI_DB_SCHEMA`、`AI_SERVER_TOKEN`、`CONFIG_ENCRYPTION_KEY`、`JAVA_BACKEND_BASE_URL`，并同时开启 `KNOWLEDGE_SYNC_ENABLED` 和 `KNOWLEDGE_RAG_ENABLED`。生产不加载本地 secrets 文件。旧变量 `AI_DATABASE_URL` 可以继续使用，同时提供两个 URL 时必须一致。迁移至少到 0016，生产启动真实调用 AI 库的 `public.vector` 距离与 `public.similarity`，检查空间指针和活动提示词。空模型路由、无向量空间和无文章均可就绪。助手沿用默认关闭，启用前在后台配置并试调模型。聊天请求无可用模型时返回 `503 MODEL_UNAVAILABLE`，后续配置由运行中的服务读取。连接、迁移、结构或必需密钥错误仍阻止启动或就绪。

`/internal/v1/health/live` 只查进程响应，`/internal/v1/health/ready` 在 2 秒预算内借用业务池检查数据库、配置及后台任务。工作器异常退出或连续故障返回 503，瞬态故障恢复后自动重新就绪。站间令牌被 Java 拒绝时，知识工作器结束，修复配置后重启。发布前另验带实际令牌的双向接口。

| 参数 | 2C4G 初始值 |
| --- | --- |
| `AI_DB_POOL_SIZE` / `AI_DB_MAX_OVERFLOW` | 6 / 2 |
| `AI_DB_POOL_TIMEOUT_SECONDS` / `AI_DB_CONNECT_TIMEOUT_SECONDS` | 1 / 2 |
| `AI_DB_LOCK_TIMEOUT_MS` / `AI_DB_STATEMENT_TIMEOUT_MS` | 750 / 3000 |
| `AI_STREAM_IDLE_SECONDS` / `AI_STREAM_TOTAL_SECONDS` | 30 / 180 |

池启用 pre-ping。执行控制事务 5 秒（锁 750 ms、语句 2 秒），RAG 读 2 秒，知识批写事务 8 秒（语句 5 秒）。续块预算仅由真实供应商数据刷新，整轮预算覆盖工具回合。详见[执行终态与断流排障](../resources/model-execution.md)。

## 模型目录与网关

- `app/api/routes/model_catalog.py` 承接 `/internal/v1/settings/catalog` 的目录、探活和钱包请求，内部凭证由 Settings 路由统一验证。四个 Prompt 操作由 `app/api/routes/prompts.py` 挂在同一目录下，发布和切换仍由 Prompt 服务在短事务中完成。
- 站点通过 `app/gateway/public.py` 具名访问网关。Runtime 和 Ops 使用纯 Pydantic 契约，目录导出按需加载 SQLModel。目录 DTO、三张表及写入规则分别由 `repository/catalog_models.py` 和 `repository/catalog.py` 管理。目录事务共用 advisory lock，先校验修订和链成员，再写模型或重排顺位，避免同一顺位冲突和链内配置失效。仓储错误由站点映射为原有 HTTP 状态和错误码。
- 请求探活时，目录先读取模型和凭据并复制配置，退出读事务后才请求供应商。钱包按供应商 ID 读取快照，退出读事务后每批最多查三个钱包。数据库读取和网络批次共用一个从请求开始计算的 4 秒截止点，超时仍返回已完成查询和可用缓存。旧修订的余额响应不能覆盖新修订缓存。
- 聊天和向量候选由目录按链顺序加载。聊天候选与 Prompt 在同次受理中读取，向量单独读取。生产启动只核对目录可读性与必需数据，空路由仍可就绪，实际派发时才检查候选。
- 站点从 `app/service/model_access.py` 进入模型路由。聊天流和向量批次共用同一网关实例，按模型 ID、模型修订和供应商修订隔离冷却。向量入口先过滤冷却候选，再由 `app/knowledge/embedding.py` 的空间规则确定维度和指纹。可用候选全部配置无效时报向量配置错误，可用候选耗尽时报 `503 EMBEDDING_UNAVAILABLE`。
- 聊天由 `workflow/chat_graph.py` 编排两拍，`workflow/chat_context.py` 在 32768 窗口内按 UTF-8 字节成对裁剪历史。工具首拍预留 3072 + 256，第二拍复用历史并缩减工具内容后按 1024 重新规划。DeepSeek 精确匹配主机名后另留折叠空间，避免历史助手消息缺少推理字段。
- `gateway/model_routing.py` 入口复核冷却，逐次门控后派发。首块限时 5 秒，此后仅 `gateway/openai_compat.py` 观察的真实帧可延长默认 30 秒空闲预算。正文发出后禁止切换模型。站点按尝试摘要区分跳过记账、未知与已知用量，短答恢复读取后确认成功，工具结果在交付前确认。取消由执行层裁决，末候选流内错误保留诊断并保存 EXECUTION_FAILED。
- Worker 在每批开始前执行让行检查。RAG 的派发门控在网关每次尝试前执行，包括重试。单次向量请求限时 5 秒，连接建立失败和限流最多尝试 4 次，HTTP 400 跳过当前候选并保留其可用性。网关校验响应模型和索引，只返回按输入排序的原始向量。站点整批通过 pgvector 维度、float32 和范数校验后同步清除冷却，避免在途坏响应恢复已冷却的模型。模型或索引不匹配及向量校验失败直接结束批次，供调用方保持原空间约束。

## 逐层定位

`app/workflow/chat_graph.py` 在组装模型请求时只把完整的用户问答对带入历史。用户消息固定截至 600 字符，助手消息去掉展示脚注后固定截至 900 字符。历史窗口最多留最近 3 轮、共 3000 字符，超预算时整轮移出最旧问答，以保持仍在窗口内的消息字节稳定。工具结果只追加到当前轮的第二拍用户消息，划词摘录仍作为当前用户消息的 JSON 上下文。缓存使用情况继续从 `chat_kv_cache` 和 `chat_timing` 日志观察。

1. 打开 <http://127.0.0.1:9344/internal/v1/health/live> 看 `live`，再访问 [ready](http://127.0.0.1:9344/internal/v1/health/ready) 看 `ready`。[就绪检查](app/service/health.py) 读执行、路由和 Persona，不调用供应商。连接失败核对库名、端口和 schema。迁移报 vector 或 pg_trgm 缺失时在 **AI 库** 检查 `SELECT extname FROM pg_extension;` 和 public 下的扩展权限。
2. 按[站点联调](../resources/site-guide-ai-local.md)启动 Java 和 Nuxt。Spring 用 Bearer 访问 `/internal/v1/executions` 及配置，Python 反向访问 Java 的 `/internal/v1/mcp` 和知识接口。健康通过但内部鉴权失败时，检查两端令牌是否相同、地址方向及进程环境覆盖，更新后重启双方。Redis 连接和额度恢复在 Java 侧排查。
3. 运行 `uv run --frozen pytest tests/test_model_routing.py tests/test_knowledge_chunking.py` 做定向回归。真实模型、MCP 和浏览器 SSE 要另按[维护指南](../resources/homepage-agent.md)验证。
