package dev.amai.portfolio;

import dev.amai.portfolio.agent.component.AgentGlobalQuota;
import java.util.concurrent.TimeUnit;
import org.redisson.api.RedissonClient;
import org.redisson.api.redisnode.RedisNodes;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.env.Environment;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

@Component
@ConditionalOnProperty(name = "spring.flyway.enabled", havingValue = "true", matchIfMissing = true)
class QuotaStartup implements ApplicationRunner {
    private static final Logger log = LoggerFactory.getLogger(QuotaStartup.class);

    private final AgentGlobalQuota quota;
    private final TransactionTemplate transactionTemplate;
    private final JdbcTemplate jdbc;
    private final Environment environment;
    private final RedissonClient redis;

    QuotaStartup(AgentGlobalQuota quota, TransactionTemplate transactionTemplate, JdbcTemplate jdbc,
            Environment environment, RedissonClient redis) {
        this.quota = quota;
        this.transactionTemplate = transactionTemplate;
        this.jdbc = jdbc;
        this.environment = environment;
        this.redis = redis;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        boolean production = environment.matchesProfiles("prod");
        try {
            if (production) {
                jdbc.queryForObject("SELECT version FROM flyway_schema_history "
                        + "WHERE success AND (CASE WHEN version ~ '^[0-9]+$' THEN version::int END) >= 16 LIMIT 1",
                        String.class);
                if (!redis.getRedisNodes(RedisNodes.SINGLE).pingAll(500, TimeUnit.MILLISECONDS)) {
                    throw new IllegalStateException("REDIS_STARTUP_UNAVAILABLE");
                }
            }
            // Runner 完成前应用仍未就绪。生产 Redis 的 INFO、TIME 和窗口写权限由实际恢复验证。
            transactionTemplate.executeWithoutResult(status -> quota.restoreAtStartup());
        } catch (RuntimeException error) {
            if (production) {
                throw new IllegalStateException("QUOTA_OR_DATABASE_STARTUP_FAILED: "
                        + error.getClass().getSimpleName());
            }
            log.warn("开发环境未恢复对话额度 errorType={}", error.getClass().getSimpleName());
        }
    }
}
