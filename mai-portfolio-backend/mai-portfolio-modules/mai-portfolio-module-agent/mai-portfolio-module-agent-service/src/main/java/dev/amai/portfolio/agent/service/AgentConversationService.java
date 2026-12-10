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
    boolean enabled();

    String offlineText();

    String create(String owner, boolean anonymous);

    String claimAnonymous(String visitor, String account);

    ConversationPage list(String owner, Long cursor);

    ConversationDetails details(Long id, String owner);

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

    record Cancellation(
            String status,

            String executionId) {}

    record Receipt(
            String requestId,

            String executionId,

            String status) {}

    record ConversationSummary(
            String conversationId,

            String title,

            OffsetDateTime createdAt,

            OffsetDateTime updatedAt) {}

    record ConversationPage(
            List<ConversationSummary> items,

            String nextCursor) {}

    record ConversationDetails(
            String conversationId,

            String title,

            OffsetDateTime createdAt,

            List<TurnView> turns) {}

    /**
     * 会话历史中的问答轮次，来源保留该轮提交终态时记录的公开文档 Slug。
     *
     * @param sources 按脚注编号排列的来源，正文中的 {@code [N]} 对应 {@code sources[N - 1]}。
     *                例如「项目使用 PostgreSQL[1]」的 {@code [1]} 指向首个 Slug。
     *                未保存来源的旧轮次返回空列表。文档撤回后历史来源仍保留，
     *                链接能否访问取决于文档当前的公开状态。
     */
    record TurnView(
            String requestId,

            String executionId,

            String question,

            String text,

            List<String> sources,

            String status,

            String errorMes,

            Long inputTokens,

            Long outputTokens,

            Integer usageStatus,

            AgentResponseKind responseKind,

            @Schema(nullable = true, description = "失败轮次的公开错误码，旧记录可能为空")
            String errorCode) {}
}
