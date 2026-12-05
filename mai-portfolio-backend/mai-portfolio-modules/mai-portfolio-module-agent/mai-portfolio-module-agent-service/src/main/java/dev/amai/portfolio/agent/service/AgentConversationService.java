package dev.amai.portfolio.agent.service;

import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentTurn;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.function.BiConsumer;

public interface AgentConversationService {
    boolean enabled();

    String create(String owner, boolean anonymous);

    String claimAnonymous(String visitor, String account);

    ConversationPage list(String owner, Long cursor);

    ConversationDetails details(Long id, String owner);

    ConversationDetails clear(Long id, String owner);

    AgentTurn submit(Long conversation, String owner, boolean anonymous, String requestId, String question);

    Receipt receipt(AgentTurn turn);

    AgentTurn ownedExecution(Long execution, String owner);

    AgentExecutionSnapshot snapshot(AgentTurn turn);

    AgentExecutionSnapshot stop(AgentTurn turn);

    void events(AgentTurn turn, BiConsumer<String, String> output, Runnable keepAlive);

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

            Integer usageStatus) {}
}
