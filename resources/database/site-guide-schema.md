# 站点助手与知识数据归属

先看[迁移入口](README.md)。网站库和 AI 库独立迁移，跨库通过内部 HTTP 和稳定标识对账。以下按一次操作查数据，不需要额外建表脚本。[v1 草案](site-guide-schema-v1.md)仅供历史比较，其中金额预占等设计不适用于当前运行环境。

## 网站保存用户看到的结果

- `site_config` 保存开关和额度，`agent_conversation` 保存归属。`agent_turn` 用 `request_id` 防重，以 `quota_at` 统计窗口，关联执行编号并保留正式正文、来源、用量和终态。清空影响展示，不释放额度。查询见 [AgentTurnMapper.xml](../../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/resources/mapper/AgentTurnMapper.xml) 和 [AgentTurnMapper.java](../../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/mapper/AgentTurnMapper.java)。
- [V24__agent_deterministic_protection.sql](../../mai-portfolio-backend/mai-portfolio-launch/src/main/resources/db/postgresql/V24__agent_deterministic_protection.sql) 引入 `site_static_template`、`agent_match_rule`。静态答复直接落轮次，执行编号可为空。排查缺失执行前先看 `response_kind`，再区分未绑定与已完成静态回复。见[发送与恢复](../homepage-agent.md)。
- [V20__document_knowledge_sync.sql](../../mai-portfolio-backend/mai-portfolio-launch/src/main/resources/db/postgresql/V20__document_knowledge_sync.sql) 建立 `knowledge_source_sync_queue`。来源标识指向 Document，序号约束同步和授权，正文仍以网站的正式槽位为准。当前范围结合 V21 和 V23 阅读，勿只看首次建表定义。

## AI 保存运行配置和可恢复执行

- [0007_site_guide_v3_tables.py](../../mai-portfolio-ai-server/migrations/versions/0007_site_guide_v3_tables.py) 中的 `model_provider`、`model_config`、`model_route` 决定可选模型和顺序。`prompt_config` 指向生效的 `prompt_version`。后续版本调整默认提示词，实际值以管理接口为准。
- `model_execution` 保存执行状态、临时正文、来源和诊断。按 requestId 查询受理结果，按 executionId 订阅。[0014_execution_owner.py](../../mai-portfolio-ai-server/migrations/versions/0014_execution_owner.py) 约束谁能写终态。临时内容会清理，历史回放读 Java，不把 AI 快照当成永久消息库。见[模型执行](../model-execution.md)。
- [0013_knowledge_vector_store.py](../../mai-portfolio-ai-server/migrations/versions/0013_knowledge_vector_store.py) 与 [0016_knowledge_spaces.py](../../mai-portfolio-ai-server/migrations/versions/0016_knowledge_spaces.py) 定义来源状态、切块和活动空间指针。用空间键、来源类型、来源 ID、变更序号定位 `knowledge_chunk`。命中向量仍须回网站复核版本与可见性，详见[知识链路](../knowledge.md)。

站点轮次已登记但找不到执行时，先核对两库环境和原 requestId，再查受理截止时间及恢复日志。恢复备份必须对齐同一停写窗口，不能手工拼接两套编号。
