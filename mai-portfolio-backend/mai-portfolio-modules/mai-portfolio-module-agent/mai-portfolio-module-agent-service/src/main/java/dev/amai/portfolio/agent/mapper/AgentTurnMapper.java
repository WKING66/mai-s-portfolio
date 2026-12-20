package dev.amai.portfolio.agent.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import dev.amai.portfolio.agent.enums.AgentTurnState;
import java.time.OffsetDateTime;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface AgentTurnMapper extends BaseMapper<AgentTurn> {
    AgentTurn byExecution(@Param("id") Long executionId, @Param("owner") String owner);

    default AgentTurn byRequestId(String requestId) {
        return selectOne(Wrappers.lambdaQuery(AgentTurn.class).eq(AgentTurn::getRequestId, requestId));
    }

    /** 读取指定会话中仍可见的请求。会话归属由调用方在同一事务内校验。 */
    default AgentTurn byRequestId(Long conversationId, String requestId) {
        return selectOne(Wrappers.lambdaQuery(AgentTurn.class)
                .eq(AgentTurn::getConversationId, conversationId)
                .eq(AgentTurn::getRequestId, requestId)
                .eq(AgentTurn::isDeleted, false));
    }

    int insertPending(@Param("turn") AgentTurn turn);

    /** 直接保存已完成的静态轮次，同号请求仍由统一的唯一键判定。 */
    int insertStatic(@Param("turn") AgentTurn turn);

    // 访客与账号使用不同锁命名空间，认领固定按访客、账号顺序取得两把锁。
    @Select("SELECT clock_timestamp() FROM pg_advisory_xact_lock("
            + "CASE WHEN starts_with(#{owner}, 'visitor:') THEN 713742601 ELSE 713742602 END, hashtext(#{owner}))")
    OffsetDateTime lockOwner(@Param("owner") String owner);

    // 与个人锁使用不同命名空间，串行全站额度恢复与 MODEL 轮次提交。
    @Select("SELECT clock_timestamp() FROM pg_advisory_xact_lock(713742603, 0)")
    OffsetDateTime lockGlobalQuota();

    long countModelQuotaSince(@Param("cutoff") OffsetDateTime cutoff,
            @Param("responseKind") int responseKind);

    default List<AgentTurn> quotaHistorySince(OffsetDateTime cutoff) {
        return selectList(Wrappers.lambdaQuery(AgentTurn.class)
                .select(AgentTurn::getRequestId, AgentTurn::getQuotaAt)
                .gt(AgentTurn::getQuotaAt, cutoff)
                .eq(AgentTurn::getResponseKind, AgentResponseKind.MODEL.getCode()));
    }

    long countOwnerQuota(@Param("owner") String owner, @Param("asOf") OffsetDateTime asOf,
            @Param("windowHours") int windowHours);

    default List<AgentTurn> turns(Long conversationId, Long before, int limit) {
        // 沿用会话顺序索引，游标为排他上界，已清空轮次始终排除。
        return selectList(new Page<>(1, limit, false), Wrappers.lambdaQuery(AgentTurn.class)
                .eq(AgentTurn::getConversationId, conversationId)
                .eq(AgentTurn::isDeleted, false)
                .lt(before != null, AgentTurn::getId, before)
                .orderByDesc(AgentTurn::getId));
    }

    /** 读取最近可进入模型上下文的模型轮次：已完成与访客主动中止，排除清空和静态答复。 */
    default List<AgentTurn> recentHistory(Long conversationId, int limit) {
        return selectList(new Page<>(1, limit, false), Wrappers.lambdaQuery(AgentTurn.class)
                .eq(AgentTurn::getConversationId, conversationId)
                .eq(AgentTurn::isDeleted, false)
                .in(AgentTurn::getStatus, AgentTurnState.COMPLETED.getCode(), AgentTurnState.INTERRUPTED.getCode())
                .eq(AgentTurn::getResponseKind, AgentResponseKind.MODEL.getCode())
                .orderByDesc(AgentTurn::getId));
    }

    default boolean active(Long conversationId) {
        return exists(Wrappers.lambdaQuery(AgentTurn.class)
                .eq(AgentTurn::getConversationId, conversationId)
                .in(AgentTurn::getStatus, AgentTurnState.activeCodes()));
    }

    default int clear(Long conversationId) {
        // 只移出用户可读内容，配额查询仍需统计已受理的轮次。
        return update(Wrappers.lambdaUpdate(AgentTurn.class)
                .set(AgentTurn::isDeleted, true)
                .eq(AgentTurn::getConversationId, conversationId)
                .eq(AgentTurn::isDeleted, false));
    }

    default int attach(String requestId, Long executionId) {
        return update(Wrappers.lambdaUpdate(AgentTurn.class)
                .set(AgentTurn::getExecutionId, executionId)
                .set(AgentTurn::getStatus, AgentTurnState.ACCEPTED.getCode())
                .eq(AgentTurn::getRequestId, requestId)
                .isNull(AgentTurn::getExecutionId)
                .eq(AgentTurn::getStatus, AgentTurnState.PENDING.getCode()));
    }

    /** 将已校验归属且仍未绑定的轮次结束为失败或中断，同时关闭待汇总用量。 */
    default int finishUnbound(String requestId, AgentTurnState state, String error) {
        return finishUnbound(requestId, state, error, null);
    }

    /** 保存已确认未受理的轮次及其可公开失败原因。 */
    default int finishUnbound(String requestId, AgentTurnState state, String error, String errorCode) {
        return update(Wrappers.lambdaUpdate(AgentTurn.class)
                .set(AgentTurn::getStatus, state.getCode())
                .set(AgentTurn::getErrorMes, error)
                .set(AgentTurn::getErrorCode, errorCode)
                .set(AgentTurn::getUsageStatus, 3)
                .eq(AgentTurn::getRequestId, requestId)
                .isNull(AgentTurn::getExecutionId)
                .eq(AgentTurn::getStatus, AgentTurnState.PENDING.getCode()));
    }

    /**
     * 按数据库时钟结束本会话过期且未绑定的轮次，释放单会话活动轮次名额。
     *
     * @param conversationId 已校验归属并持有个人锁的会话编号
     * @return 本次结束的轮次数，例如旧请求过期时返回 1
     */
    int failExpiredUnbound(@Param("conversationId") Long conversationId);

    /**
     * 将匹配原请求和执行编号的活动轮次更新为终态，同时保存正文、公开来源和用量。
     *
     * @param sources 本轮经授权的公开文档 Slug，按检索顺序排列
     * @param state 上游执行对应的终态
     * @return 更新轮数。已被恢复或其他订阅提交的终态返回零
     */
    int saveTerminal(@Param("requestId") String requestId, @Param("executionId") Long executionId,
            @Param("answer") String answer, @Param("sources") List<String> sources,
            @Param("state") AgentTurnState state, @Param("errorMes") String errorMes,
            @Param("inputTokens") Long inputTokens, @Param("outputTokens") Long outputTokens,
            @Param("usageStatus") int usageStatus, @Param("errorCode") String errorCode);

    /**
     * 按轮次主键从上次补偿位置继续读活动轮次。例如从 0 开始读取第一批。
     *
     * @param afterId 已扫描到的轮次主键
     * @param limit 本批最多读取的轮次数
     * @return 递增排列的活动轮次，空列表表示已到当前扫描范围末尾
     */
    default List<AgentTurn> unfinished(long afterId, int limit) {
        return selectList(new Page<>(1, limit, false), Wrappers.lambdaQuery(AgentTurn.class)
                .gt(AgentTurn::getId, afterId)
                .in(AgentTurn::getStatus, AgentTurnState.activeCodes())
                .orderByAsc(AgentTurn::getId));
    }
}
