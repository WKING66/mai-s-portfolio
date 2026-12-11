package dev.amai.portfolio.agent.entity;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import io.swagger.v3.oas.annotations.media.Schema;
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

        Integer usageStatus,

        @JsonInclude(JsonInclude.Include.NON_NULL)
        @Schema(description = "活动执行最近一次公开进度，执行终止后省略")
        AgentPublicProgress publicProgress,

        @JsonInclude(JsonInclude.Include.NON_NULL)
        @Schema(description = "网站保存的回复类型")
        AgentResponseKind responseKind) {

    public AgentExecutionSnapshot {
        // 兼容滚动部署期间省略 sources 的执行快照。
        sources = sources == null ? List.of() : List.copyOf(sources);
        if (!("accepted".equals(status) || "running".equals(status))) {
            publicProgress = null;
        }
    }

    public AgentExecutionSnapshot(String requestId, String executionId, String status,
            String text, List<String> sources, ExecutionError error) {
        this(requestId, executionId, status, text, sources, error, null, null, 3, null, null);
    }

    public record ExecutionError(
            String code,

            String message,

            String requestId) {}
}
