# 数据库初始化与迁移

先按[快速开始](../quickstart.md)创建两个独立空库。结构和顺序以各自迁移目录为唯一权威源。下列范围便于定位历史，启动时应用当前全部迁移。

| 归属 | 初始化和核验 | 当前范围 |
| --- | --- | --- |
| Spring 业务库 | 默认 dev 的 `portfolio_dev`，Spring 启动运行 [Flyway](../../mai-portfolio-backend/mai-portfolio-launch/src/main/resources/db/postgresql/)，从 `flyway_schema_history` 核对版本与 success | V1–V9 站点、账号、Asset 与 Document，V10–V19 会话、额度和旧账本退出，V20–V23 知识队列与来源，V24 静态保护，V25 博客浏览量 |
| Python AI 库 | 默认 schema `site_guide`，按 [AI 安装说明](../../mai-portfolio-ai-server/README.md)执行 Alembic 并核对 current 与 heads | [0001–0021](../../mai-portfolio-ai-server/migrations/versions/) 包括配置、模型执行、清理和执行权、向量与空间、Prompt 演进。0013 需要 vector，0016 需要 pg_trgm |

[博客表关系](blog-schema.md)和 [SQL 快照](blog-schema.sql)用于阅读历史设计，不能替代迁移。V8 将旧版本改为草稿和正式槽位。助手和知识数据的两库关系见[数据归属](site-guide-schema.md)。

已有库升级前停写、备份并在隔离副本演练。检查 [V8](../../mai-portfolio-backend/mai-portfolio-launch/src/main/resources/db/postgresql/V8__document_content_slots.sql) 的历史版本处理和[助手切换条件](../site-guide-ai-local.md)。禁止修改已执行迁移或手动重放初始化 SQL。
