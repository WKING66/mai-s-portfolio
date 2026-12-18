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
uv run --frozen python -m uvicorn app.main:app_factory --factory --host 127.0.0.1 --port 9344
```

[app_factory](app/main.py) 由 Uvicorn 调用，端口由命令指定。Windows 若 psycopg 提示不支持 Proactor，用以下命令替换最后一行，在 Python 3.12 先设置事件循环策略。

```powershell
uv run --frozen python -c "import asyncio,uvicorn; asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy()); uvicorn.run('app.main:app_factory', factory=True, host='127.0.0.1', port=9344, loop='asyncio')"
```

## 逐层定位

`app/workflow/chat_graph.py` 在组装模型请求时只把完整的用户问答对带入历史。用户消息固定截至 600 字符，助手消息去掉展示脚注后固定截至 900 字符。历史窗口最多留最近 3 轮、共 3000 字符，超预算时整轮移出最旧问答，以保持仍在窗口内的消息字节稳定。工具结果只追加到当前轮的第二拍用户消息，划词摘录仍作为当前用户消息的 JSON 上下文。缓存使用情况继续从 `chat_kv_cache` 和 `chat_timing` 日志观察。

1. 打开 <http://127.0.0.1:9344/internal/v1/health/live> 看 `live`，再访问 [ready](http://127.0.0.1:9344/internal/v1/health/ready) 看 `ready`。[就绪检查](app/service/health.py) 读执行、路由和 Persona，不调用供应商。连接失败核对库名、端口和 schema。迁移报 vector 或 pg_trgm 缺失时在 **AI 库** 检查 `SELECT extname FROM pg_extension;` 和 public 下的扩展权限。
2. 按[站点联调](../resources/site-guide-ai-local.md)启动 Java 和 Nuxt。Spring 用 Bearer 访问 `/internal/v1/executions` 及配置，Python 反向访问 Java 的 `/internal/v1/mcp` 和知识接口。健康通过但内部鉴权失败时，检查两端令牌是否相同、地址方向及进程环境覆盖，更新后重启双方。Redis 连接和额度恢复在 Java 侧排查。
3. 运行 `uv run --frozen pytest tests/test_model_routing.py tests/test_knowledge_chunking.py` 做定向回归。真实模型、MCP 和浏览器 SSE 要另按[维护指南](../resources/homepage-agent.md)验证。
