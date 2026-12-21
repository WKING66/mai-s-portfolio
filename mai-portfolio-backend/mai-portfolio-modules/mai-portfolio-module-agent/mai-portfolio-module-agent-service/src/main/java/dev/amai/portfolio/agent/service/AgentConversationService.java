package dev.amai.portfolio.agent.service;

import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.entity.request.SubmitRequest;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.function.BiConsumer;

public interface AgentConversationService {
    AgentStatus status(String owner, boolean anonymous);

    /** 当前请求的助手状态，额度仅按请求身份统计。 */
    record AgentStatus(
            boolean enabled,

            String offlineText,

            DailyQuota dailyQuota) {}

    /** 滚动 24 小时内的个人对话额度，匿名标记无需暴露身份键。 */
    record DailyQuota(
            boolean anonymous,

            int limit,

            long used,

            long remaining) {}

    String create(String owner, boolean anonymous);

    String claimAnonymous(String visitor, String account);

    ConversationPage list(String owner, Long cursor);

    ConversationDetails details(Long id, String owner, Long before);

    TurnView readTurn(Long conversationId, String owner, String requestId);

    ConversationDetails clear(Long id, String owner);

    /** 受理已通过入口校验的提问及可选摘录，使用原请求号恢复同一问题。 */
    AgentTurn submit(Long conversation, String owner, boolean anonymous, SubmitRequest input);

    /**
     * 按请求号取消当前所有者会话中的轮次。未知请求返回 {@code not_found}，已结束轮次返回原终态。
     *
     * @param conversationId 会话编号，非当前所有者的会话返回 404
     * @param owner 当前访客或账号的所有者键
     * @param requestId 已校验并转为小写的原轮次请求号
     * @return 轮次状态和可选执行编号，例如未绑定轮次取消后返回 {@code interrupted} 和空编号。
     *         已绑定且上游停止无法确认时，返回网站已知的活动状态。
     */
    Cancellation cancel(Long conversationId, String owner, String requestId);

    Receipt receipt(AgentTurn turn);

    AgentTurn ownedExecution(Long execution, String owner);

    AgentExecutionSnapshot snapshot(AgentTurn turn);

    AgentExecutionSnapshot stop(AgentTurn turn);

    void events(AgentTurn turn, BiConsumer<String, String> output, Runnable keepAlive);

    /**
     * 按请求号取消轮次后的确认结果。
     * 未知请求返回 not_found；已绑定但上游暂不可达时返回网站已知状态。
     */
    record Cancellation(
            // 取消后的轮次状态编码（如 interrupted、completed 或 not_found）
            String status,

            // 已绑定的上游执行编号，未绑定或未找到时为空
            String executionId) {}

    /**
     * 提交轮次后通过 SSE accepted 事件立即下发的受理收据。
     * 供前端记录执行编号，在断流后按执行编号续订或查证结果。
     */
    record Receipt(
            // 本轮客户端幂等请求号
            String requestId,

            // 上游分配的执行编号，静态命中或尚未绑定时可能为空
            String executionId,

            // 受理时的轮次状态编码
            String status) {}

    /**
     * 登录用户历史会话列表中的单条摘要项。
     */
    record ConversationSummary(
            // 会话编号（字符串形式避免前端大整数精度丢失）
            String conversationId,

            // 会话标题（默认取首轮提问截断，敏感词命中时回退通用标题）
            String title,

            // 会话创建时间
            OffsetDateTime createdAt,

            // 会话最近活跃时间
            OffsetDateTime updatedAt) {}

    /**
     * 基于游标倒序分页返回的会话摘要页。
     */
    record ConversationPage(
            // 当前页的会话摘要列表
            List<ConversationSummary> items,

            // 下一页游标，已到末尾时为空
            String nextCursor) {}

    /**
     * 单个会话的一页历史视图，每页最多 10 轮，可逐页访问已保留且未删除的轮次。
     */
    record ConversationDetails(
            // 会话编号
            String conversationId,

            // 会话标题
            String title,

            // 会话创建时间
            OffsetDateTime createdAt,

            // 本页轮次，按会话内顺序正序展示
            List<TurnView> turns,

            // 请求更早轮次的排他游标；已到可见范围起点时为空
            String olderCursor) {}

    /**
     * 会话历史中的问答轮次，来源保留该轮提交终态时记录的公开文档 Slug。
     *
     * @param sources 按脚注编号排列的来源，正文中的 {@code [N]} 对应 {@code sources[N - 1]}。
     *                例如「项目使用 PostgreSQL[1]」的 {@code [1]} 指向首个 Slug。
     *                未保存来源的旧轮次返回空列表。文档撤回后历史来源仍保留，
     *                链接能否访问取决于文档当前的公开状态。
     */
    record TurnView(
            // 本轮客户端幂等请求号
            String requestId,

            // 上游分配的执行编号，静态命中或未绑定时为空
            String executionId,

            // 本轮展示用用户提问（含独立摘录格式化文本）
            String question,

            // 助手已生成的回答正文
            String text,

            // 按脚注编号排列的公开文档 Slug 列表
            List<String> sources,

            // 网站持久化轮次状态编码（对应 AgentTurnState：pending/accepted/completed/failed/interrupted，不含上游实时 running）
            String status,

            // 失败或中断时面向用户的错误提示，正常完成时为空
            String errorMes,

            // 本轮消耗的输入 Token 数，未采集时为空
            Long inputTokens,

            // 本轮消耗的输出 Token 数，未采集时为空
            Long outputTokens,

            // 用量统计状态编码（0=未结算/进行中，1=完整，2=部分，3=未知）
            Integer usageStatus,

            // 回复来源类型（模型/黑名单/FAQ）
            AgentResponseKind responseKind,

            // 失败轮次的公开错误码，旧记录可能为空
            @Schema(nullable = true, description = "失败轮次的公开错误码，旧记录可能为空")
            String errorCode) {}
}
