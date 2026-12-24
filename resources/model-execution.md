# 从模型候选到网站终态

先区分两条流。浏览器到 Spring 的中断可以[续订](homepage-agent.md)。供应商到 Python 的流一旦交付正文，就不能让另一模型续写同一回答。后者的排查从 AI 库的执行开始。

```mermaid
flowchart TD
  A[登记执行并取得执行位] --> B{本轮有工具}
  B -->|否| C[按配置生成正文]
  B -->|是| D[第一拍允许工具并开启思考]
  D -->|正文先确定| E[直接回答]
  D -->|工具片段先确定| F[校验并调用检索或 MCP]
  D -->|工具不可用| G[标明工具不可用]
  F --> H[第二拍关闭思考生成正文]
  G --> H
  C --> I[流式处理引用和提交正文]
  E --> I
  H --> I
  I -->|正常且有正文| J[完成]
  I -->|出字后上游异常| K[失败并保留已提交正文]
  I -->|用户停止| L[中断]
  J --> M[Java 对账后发送终态]
  K --> M
  L --> M
```

## 受理与模型选择

1. Spring 向 [executions.py](../mai-portfolio-ai-server/app/api/routes/executions.py) 的 `POST /internal/v1/executions` 发送 requestId、输入、历史和受理截止时间。[execution.py](../mai-portfolio-ai-server/app/service/execution.py) 的 `Executions.submit` 处理重复请求、容量和受理窗口，在 `model_execution` 登记后返回 202。`run` 取得执行位后进入 running。超时未拿到回包时先按原 requestId 查询，避免重复生成。
2. [服务装配](../mai-portfolio-ai-server/app/main.py) 的 `configured_chat` 读取配置与 Prompt 快照。供应商、模型和候选顺序由 OWNER 在[配置中心](site-guide-ai-local.md)管理。站点适配器 [model_access.py](../mai-portfolio-ai-server/app/service/model_access.py) 的 `ModelRouting` 是执行入口：先从[网关路由](../mai-portfolio-ai-server/app/gateway/model_routing.py)的 `available` 过滤冷却中的候选，再由 [chat_context.py](../mai-portfolio-ai-server/app/workflow/chat_context.py) 按上下文窗口裁剪候选，随后经网关 `stream_chat` 依序尝试。[openai_compat.py](../mai-portfolio-ai-server/app/gateway/openai_compat.py) 的 `chat_extra_body` 将思考选择映射为供应商参数，通用单拍沿用模型配置，具体支持取决于供应商。
3. `can_retry` 仅把限流拒绝及明确的建连失败或建连超时列为可在同一候选重试的情况。等待响应超时可能已经发生生成。正文交付前可按错误类型结束当前尝试、冷却并转下一候选，全部不可用时报告 `MODEL_UNAVAILABLE`。诊断看候选和尝试顺序，不能把一次问答等同于一次供应商调用。

## 第一拍如何决定是否需要第二拍

- [chat_graph.py](../mai-portfolio-ai-server/app/workflow/chat_graph.py) 的 `ConfiguredChat._stream_turn` 取站点目录并组装可用工具。无工具直接 `generate_answer`。有工具时先固定共享历史，第一拍传 `enable_think=True`。`ChatOpenAIWithThinkingProgress` 将思考信号转为 thinking，外部只看 queued、thinking、tool 等公开阶段。
- `_ChatAttempt.feed` 缓冲正文前缀。允许工具时，可见文本达到 `DIRECT_ANSWER_PREFIX`（30）后走直答，正常结束的短答由 `short_answer_at_eof` 释放。先收到工具帧则清前缀、聚合调用参数。已交付正文后忽略迟到的工具调用，防止先展示答案又改成检索。
- `parse_tool_calls` 按本拍可用集合解析。`_execute_tools` 并行安排 `search_knowledge` 的[混合检索](knowledge.md)及 [portfolio_mcp.py](../mai-portfolio-ai-server/app/workflow/portfolio_mcp.py) 经 Java `/internal/v1/mcp` 调用的 `get_site_profile`、`list_public_projects`。实际调用前发 tool 阶段。工具不受支持或计划无效时带不可用信息继续。第二拍复用历史、带工具结果，关闭思考，输出上限 1024，不再递归选工具。直答不会进入第二拍。

## 落盘与断流排障

首个供应商块有 5 秒候选预算。接收首块后，供应商实际块（包括仅思考的块）刷新 30 秒续块窗口，SSE 心跳不参与。取得运行槽并提交运行状态后开启 180 秒单调总期限，覆盖工具往返、派发等待与后续模型。到期结束当前供应商流，先关闭上游、刷存已接收尾段与用量，再保存唯一失败终态。Java SSE 读等待为 45 秒，控制请求的 8 秒预算独立。

Python 在超时时返回 `MODEL_STREAM_INTERRUPTED`。有已提交的正文时，Python 保存 `STREAM_INTERRUPTED`（4）。零正文兼容原表约束，执行列记录 `UNSPECIFIED`（0），仍在途的模型尝试记录 4。Java 保存 Python 已确认的正文、来源与用量，按 V24 约束写入网站失败码 `EXECUTION_FAILED`，并在实时 SSE 与终态重放中显示“模型输出已中断。”。客户端断开只关闭订阅，主动停止使用独立接口。

`ConfiguredChat.stream` 过滤引用，`record_usage` 累计实际报告的输入输出 token，缺报标记未知，缓存观测只统计报告过的拍次。`Executions.flush_body` 提交片段，`finish_owned` 在仍持有执行权时保存终态、用量和诊断。正常但空正文按失败处理。`events` 从数据库快照向订阅者发送变化。[AgentConversationServiceImpl.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/service/impl/AgentConversationServiceImpl.java) 的 `reconcile` 和 `saveTerminal` 将正文、来源、状态、错误及用量写到 `agent_turn` 后才回传终态。用量缺失不能当成消耗为零，也不改变按轮计数的配额。

出现“回答一半后停止”时，以同一 requestId 和 executionId 对照两端。若 Python 已完成，查 Java 正式轮次和 SSE 续订。若上游出字后报错，`stream_chat` 不拼接备用模型，检查 `MODEL_STREAM_INTERRUPTED` 和实际 finish reason，区分输出上限、拒答和传输中断。`run` 捕获执行失败写 failed，已提交片段可回读。主动停止走 `Executions.stop`，与供应商故障分开判断。若连终态也写不入，查数据库连接和执行所有权，不能将连接结束当成成功。

改分流或降级先在 AI 目录运行 `uv run --frozen pytest tests/test_model_routing.py tests/test_single_step_rag.py tests/test_portfolio_mcp.py tests/test_execution_resilience.py`。真实供应商验证按[计时说明](site-guide-ai-local.md)分别观察直答和工具调用，核对终态及两端用量，日志不得记录密钥或思考原文。
