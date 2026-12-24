# 从发布到回答中的文章引用

发布成功只保证正式内容已写入网站。索引异步更新，模型也可能仅凭站点目录推荐文章。判断是否真正使用新版正文，要沿 **Document ID → change_seq → 空间 → 授权结果** 追踪，不能只看回答里有没有链接。

```mermaid
flowchart TD
  A[发布或可见性变化] --> B[Java 登记来源及序号]
  B --> C[Python 领取并核对投影]
  C -->|建索引| D[切块并批量向量化]
  C -->|撤下| E[停用或清理]
  D --> F[提交来源状态与块]
  F --> G[回报 complete]
  E --> G
  H[离线重建目标空间] --> I{版本覆盖且载荷完整}
  I -->|是| J[事务切换指针]
  I -->|否| K[保留原空间]
  J --> L[活动空间混合检索]
  G --> L
  L --> M{Java 复核权限和版本}
  M -->|通过| N[组装证据和允许引用的 slug]
  M -->|失败| O[舍弃未授权证据]
  N --> P[流式签发编号并补齐公开标题]
```

## 写入和切流

知识批写使用独立的 8 秒事务预算，单条语句最多 5 秒。切流在锁住空间指针后重新请求 Java 的当前来源版本，回调总预算 3 秒，超时回滚指针和清理操作。运维锁已有任务时立即返回 409。

同步工作器的首个成功领取（含空批）才允许 readiness 变绿。连续领取失败使就绪检查返回 503，真实领取成功后恢复。收到 401/403 时工作器结束，修复内部服务令牌后重启 AI。liveness 仍用于区分进程和工作器状态，向量状态为 `AVAILABLE` 才表示指定空间可服务。

1. [DocumentServiceImpl.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-document/mai-portfolio-module-document-service/src/main/java/dev/amai/portfolio/document/service/impl/DocumentServiceImpl.java) 的 `changePublication` 在发布、状态或索引选项变化时更新 `document`。`registerPublication` 将来源交给 [KnowledgeSyncService.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-knowledge/mai-portfolio-module-knowledge-service/src/main/java/dev/amai/portfolio/knowledge/service/KnowledgeSyncService.java) 的 `register`。[KnowledgeQueueMapper.xml](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-knowledge/mai-portfolio-module-knowledge-service/src/main/resources/mapper/KnowledgeQueueMapper.xml) 按来源更新 `knowledge_source_sync_queue`，推进 `change_seq` 并使旧领取失效。常规构建保留 `ready_change_seq`，避免更新期间丢失仍可用的上一版，撤下时不能沿用该许可。只保存草稿正文不会发布。
2. 开启 `KNOWLEDGE_SYNC_ENABLED` 后，[worker.py](../mai-portfolio-ai-server/app/knowledge/worker.py) 的 `KnowledgeWorker.run` 通过 [client.py](../mai-portfolio-ai-server/app/knowledge/client.py) 调 Spring [KnowledgeController.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-knowledge/mai-portfolio-module-knowledge-service/src/main/java/dev/amai/portfolio/knowledge/controller/KnowledgeController.java) 的 `POST /internal/v1/knowledge/sync/claims`。`handle` 在任务期间续期，`apply` 按动作处理，构建前核对投影哈希，撤下无需调用 Embedding。旧序号或丢失租约时不要手改完成标记。
3. [projection.py](../mai-portfolio-ai-server/app/knowledge/projection.py) 的 `projection_chunks` 按预处理版本选择切块方式。结构化路径由 [chunking.py](../mai-portfolio-ai-server/app/knowledge/chunking.py) 的 `markdown_chunks` 按段落、表格、围栏代码等边界处理。`prepare_chunks` 分批生成向量，校验空间一致。[store.py](../mai-portfolio-ai-server/app/knowledge/store.py) 的 `KnowledgeStore.apply` 在 AI 库写 `knowledge_source_state` 和 `knowledge_chunk`，已提交的相同结果可由 `committed_count` 核实。随后才向 `/sync/claims/{queueId}/complete` 回报块数，成功后释放旧代。失败走 `/fail`，两库间可能出现已写块但回报未确认的状态。
4. 换模型、维度或预处理时，先离线建目标空间，原 `knowledge_space_pointer` 继续服务。内部 [维护接口](../mai-portfolio-ai-server/app/api/routes/knowledge.py) 提供 `POST /internal/v1/knowledge/rebuild` 和 `/internal/v1/knowledge/cutover`。[maintenance.py](../mai-portfolio-ai-server/app/knowledge/maintenance.py) 的 `cutover` 确认目标匹配配置，存储层锁住指针，在一个事务内向 Java 取当前版本、检查覆盖和有效载荷再切换。缺块时保留旧指针。这种切流避免先清空再建库，仍需保留能查询旧空间的模型。禁止清理活动空间。

## 检索和引用

1. `KNOWLEDGE_RAG_ENABLED` 开启且模型选中 `search_knowledge` 时，[rag.py](../mai-portfolio-ai-server/app/knowledge/rag.py) 的 `KnowledgeRag.search` 在检索预算内取得查询向量和候选。`KnowledgeStore.retrieve` 执行 [search.py](../mai-portfolio-ai-server/app/knowledge/search.py) 的 `HYBRID_RETRIEVAL`。pgvector 余弦距离找语义相近内容，词法路覆盖标识符、路径和中文片段。RRF 用两路名次的倒数相加，避免直接比较不同量纲的原始分数。
2. 候选尚不能交给模型。`validate_knowledge` 经 `POST /internal/v1/knowledge/auth/validate` 复核，`authorized_versions` 仅接收获准的当前或就绪序号，并按来源选最新获准版本。只有公开级别的证据携带 slug。无匹配和服务不可用分开记录，授权失败不得透传原始切块。
3. [chat_graph.py](../mai-portfolio-ai-server/app/workflow/chat_graph.py) 的 `chat_messages` 从目录和证据构造本拍允许的 slug。[citation_stream.py](../mai-portfolio-ai-server/app/workflow/citation_stream.py) 的 `StreamingCitations.feed` 跨片段识别 `{{cite:slug}}`（简写 `[cite:slug]` 不是当前模型协议，不能签发引用），`_issue` 仅为白名单值编号，同文复用。[citation_protocol.py](../mai-portfolio-ai-server/app/workflow/citation_protocol.py) 的 `encode_ref` 编码正文标记，来源按编号存入 `sources`，前端由 [citationProtocol.ts](../mai-portfolio-frontend/app/utils/site/citationProtocol.ts) 区分 v2 正文与旧历史。中断时不补发未完成标记。
4. [execution.py](../mai-portfolio-ai-server/app/service/execution.py) 的 `events` 先发新增来源列表再发相关正文，Java 保存到 `agent_turn`。[useAssistantCitations.ts](../mai-portfolio-frontend/app/composables/useAssistantCitations.ts) 的 `loadCatalog`、`loadBatch` 调 [blogMeta.ts](../mai-portfolio-frontend/app/api/blogMeta.ts) 的 `fetchPublicBlogMeta`，用 `GET /api/v1/blogs/meta` 预取或传重复 `slugs` 参数补齐公开标题。请求失败返回 null，成功但没有匹配返回空数组。查显示问题时对照 [assistantCitations.ts](../mai-portfolio-frontend/app/utils/site/assistantCitations.ts)、快照来源和实际元数据，不能把缺失标题当成文章仍可公开访问的凭证。

## 排障演练 · 发布后仍回答旧内容

1. 用匿名页确认新版已发布。OWNER 从 [KnowledgeAdminController.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-knowledge/mai-portfolio-module-knowledge-service/src/main/java/dev/amai/portfolio/knowledge/controller/KnowledgeAdminController.java) 的 `GET /api/v1/admin/knowledge/documents/{id}` 看索引与可见性，核对 Document ID、队列序号及就绪序号。没有新序号先查 Java 登记。
2. 有待处理任务却无进展，查开关、反向地址、令牌和 `knowledge_sync_auth_failed`。构建失败按 queue ID 查 `knowledge_sync_failed`，对比模型维度、空间、块数和回报。修正原因后对可重试文档用 `POST /api/v1/admin/knowledge/documents/{id}/retry`，不要直接更新数据库。
3. 序号已追平，再看 `GET /api/v1/admin/knowledge/vector-space`、本轮是否调用搜索、retrieve 和 validate 阶段。仅引用缺标题则查 meta 请求。AI 目录运行 `uv run --frozen pytest tests/test_knowledge.py tests/test_knowledge_chunking.py tests/test_citation_stream.py`，前端运行 `pnpm test tests/unit/site/assistantCitations.test.ts`。真实验证还要重发一条需要新版正文才能回答的问题，并确认下架后旧来源不能通过授权。
