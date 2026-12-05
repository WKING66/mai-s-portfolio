package dev.amai.portfolio.agent.entity;

import java.util.List;

/** 问答执行的可恢复快照，来源保存本轮经授权的文档 Slug。 */
public record AgentExecutionSnapshot(
        String requestId,

        String executionId,

        String status,

        String text,

        List<String> sources,

        ExecutionError error,

        Long inputTokens,

        Long outputTokens,

        Integer usageStatus) {

    public AgentExecutionSnapshot {
        // 兼容滚动部署期间省略 sources 的执行快照。
        sources = sources == null ? List.of() : List.copyOf(sources);
    }

    public AgentExecutionSnapshot(String requestId, String executionId, String status,
            String text, List<String> sources, ExecutionError error) {
        this(requestId, executionId, status, text, sources, error, null, null, 3);
    }

    public record ExecutionError(
            String code,

            String message,

            String requestId) {}
}
