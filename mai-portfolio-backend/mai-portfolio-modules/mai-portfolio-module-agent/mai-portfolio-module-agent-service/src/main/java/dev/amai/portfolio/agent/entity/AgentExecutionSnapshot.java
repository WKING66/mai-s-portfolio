package dev.amai.portfolio.agent.entity;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import io.swagger.v3.oas.annotations.media.Schema;
import java.util.List;

/**
 * 问答执行的可恢复快照，来源保存本轮经授权的公开文档 Slug。
 * 兼容滚动部署期间缺少 sources 的旧快照，且进入终态后自动清空 publicProgress。
 */
public record AgentExecutionSnapshot(
        // 本轮客户端幂等请求号
        String requestId,

        // 上游 AI 服务分配的执行编号
        String executionId,

        // 当前执行状态编码（accepted/running/completed/failed/interrupted）
        String status,

        // 已生成的回答正文
        String text,

        // 按脚注顺序排列的已授权公开文档 Slug 列表
        List<String> sources,

        // 失败时的公开错误信息，成功或进行中为空
        ExecutionError error,

        // 本次执行消耗的输入 Token 数，未采集时为空
        Long inputTokens,

        // 本次执行消耗的输出 Token 数，未采集时为空
        Long outputTokens,

        // 用量统计状态编码（0=未结算/进行中，1=完整，2=部分，3=未知）
        Integer usageStatus,

        // 活动执行最近一次公开进度，执行终止后省略
        @JsonInclude(JsonInclude.Include.NON_NULL)
        @Schema(description = "活动执行最近一次公开进度，执行终止后省略")
        AgentPublicProgress publicProgress,

        // 网站保存的回复来源类型（模型/黑名单/FAQ）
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

    /**
     * 执行失败时对外暴露的脱敏错误详情。
     */
    public record ExecutionError(
            // 机器可读的公开错误码
            String code,

            // 面向用户的错误提示文案
            String message,

            // 关联的本轮请求号
            String requestId) {}
}
