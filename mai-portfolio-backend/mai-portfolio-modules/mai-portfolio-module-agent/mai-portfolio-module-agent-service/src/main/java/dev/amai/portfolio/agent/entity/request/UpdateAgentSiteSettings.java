package dev.amai.portfolio.agent.entity.request;

import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import java.time.LocalDateTime;

/**
 * 站长更新数字人站点级开关与额度配置的请求体。
 * 使用 expectedUpdatedAt 做乐观并发校验，防止覆盖他人保存的配置。
 */
public record UpdateAgentSiteSettings(
        // 是否启用站内数字人访客入口
        @NotNull
        Boolean agentEnabled,

        // 全站共享额度统计窗口时长（小时）
        @Positive
        int globalWindowHours,

        // 全站共享窗口内允许的最大请求次数
        @Positive
        int globalRequestLimit,

        // 匿名访客单日允许的最大问答轮次
        @Positive
        int visitorDailyTurnLimit,

        // 登录账号单日允许的最大问答轮次
        @Positive
        int accountDailyTurnLimit,

        // 客户端读取配置时的最近更新时间，用于并发覆盖检查
        @NotNull
        LocalDateTime expectedUpdatedAt) {}
