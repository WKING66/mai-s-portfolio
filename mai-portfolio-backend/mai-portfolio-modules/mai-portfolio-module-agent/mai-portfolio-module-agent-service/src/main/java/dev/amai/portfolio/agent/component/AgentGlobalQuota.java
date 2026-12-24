package dev.amai.portfolio.agent.component;

import dev.amai.portfolio.agent.entity.AgentSiteSettings;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import dev.amai.portfolio.agent.mapper.AgentSiteSettingsMapper;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.redis.rate.RedisRateLimiter;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.redisson.client.RedisException;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Component;

/** 管理全站轮次窗口。Redis 控制新轮次放行，正式轮次仍由数据库保存。 */
@Component
public class AgentGlobalQuota {
    private static final String SUBJECT = "site-guide:chat";

    private final AgentTurnMapper agentTurnMapper;
    private final AgentSiteSettingsMapper agentSiteSettingsMapper;
    private final RedisRateLimiter redisRateLimiter;

    public AgentGlobalQuota(AgentTurnMapper agentTurnMapper, AgentSiteSettingsMapper agentSiteSettingsMapper,
            RedisRateLimiter redisRateLimiter) {
        this.agentTurnMapper = agentTurnMapper;
        this.agentSiteSettingsMapper = agentSiteSettingsMapper;
        this.redisRateLimiter = redisRateLimiter;
    }

    /** 启动时在独立事务内补齐窗口，失败则拒绝启动。 */
    public void restoreAtStartup() {
        try {
            OffsetDateTime now = agentTurnMapper.lockGlobalQuota();
            AgentSiteSettings settings = agentSiteSettingsMapper.read();
            if (settings == null || !restore(settings, now, true, System.nanoTime() + TimeUnit.SECONDS.toNanos(1))) {
                throw new IllegalStateException("QUOTA_STARTUP_RESTORE_FAILED");
            }
        } catch (DataAccessException | RedisException error) {
            throw new IllegalStateException("QUOTA_STARTUP_RESTORE_FAILED: " + error.getClass().getSimpleName());
        }
    }

    public OffsetDateTime requirePermit(String requestId) {
        try {
            // 上层已拿个人锁。全局锁持续到轮次提交，拿锁后的新 SQL 才能看到先前提交。
            OffsetDateTime now = agentTurnMapper.lockGlobalQuota();
            AgentSiteSettings settings = agentSiteSettingsMapper.read();
            if (settings == null) {
                throw unavailable();
            }
            if (!settings.agentEnabled()) {
                throw new ApiException(ApiErrorCode.FORBIDDEN, "网站 AI 功能未开启。");
            }
            Duration window = Duration.ofHours(settings.globalWindowHours());
            int limit = settings.globalRequestLimit();
            if (agentTurnMapper.countModelQuotaSince(now.minus(window), AgentResponseKind.MODEL.getCode()) >= limit) {
                throw exhausted();
            }

            RedisRateLimiter.SlidingWindowResult result = acquire(requestId, settings, now, window, limit);
            return switch (result) {
                case ALLOWED -> now;
                case EXHAUSTED -> throw exhausted();
                case UNINITIALIZED, HISTORY_REQUIRED -> throw unavailable();
            };
        } catch (DataAccessException | RedisException error) {
            throw unavailable();
        }
    }

    private RedisRateLimiter.SlidingWindowResult acquire(String requestId, AgentSiteSettings settings,
            OffsetDateTime now, Duration window, int limit) {
        // 两次许可调用和中间恢复共用预算，避免全局事务依次等待三个完整 Redis 超时。
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        RedisRateLimiter.SlidingWindowResult result = redisRateLimiter.acquireSlidingWindow(
                SUBJECT, requestId, window, limit, deadline);
        // 重启、丢键或窗口扩张时合并已受理记录，保留 Redis 事件，并且只重试一次。
        if (result == RedisRateLimiter.SlidingWindowResult.UNINITIALIZED
                || result == RedisRateLimiter.SlidingWindowResult.HISTORY_REQUIRED) {
            if (!restore(settings, now, result == RedisRateLimiter.SlidingWindowResult.UNINITIALIZED, deadline)) {
                throw unavailable();
            }
            return redisRateLimiter.acquireSlidingWindow(SUBJECT, requestId, window, limit, deadline);
        }
        return result;
    }

    private boolean restore(AgentSiteSettings settings, OffsetDateTime now, boolean initialize, long deadline) {
        Duration window = Duration.ofHours(settings.globalWindowHours());
        Map<String, Long> history = new HashMap<>();
        for (var turn : agentTurnMapper.quotaHistorySince(now.minus(window))) {
            history.put(turn.getRequestId(), turn.getQuotaAt().toInstant().toEpochMilli());
        }
        return redisRateLimiter.restoreSlidingWindow(SUBJECT, window, history, initialize, deadline);
    }

    private static ApiException exhausted() {
        return new ApiException(ApiErrorCode.RATE_LIMITED, "站点对话额度暂已用完，请稍后再试。");
    }

    private static ApiException unavailable() {
        return new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, "站点对话暂不可用，请稍后重试。");
    }
}
