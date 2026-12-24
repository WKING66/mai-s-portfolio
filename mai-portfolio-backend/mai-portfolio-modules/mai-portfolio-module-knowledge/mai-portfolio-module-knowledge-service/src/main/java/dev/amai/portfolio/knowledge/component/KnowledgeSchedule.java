package dev.amai.portfolio.knowledge.component;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.stereotype.Component;

// 计算失败任务的可领取时间：先短退避，尝试次数用尽后转入长冷却持续重试。
@Component
public class KnowledgeSchedule {
    //短退避生效的领取次数上限
    public static final int SHORT_BACKOFF_ATTEMPTS = 5;

    //长冷却的基础与抖动时间，避免多个任务在同一时刻集中重试
    private static final Duration LONG_COOLDOWN = Duration.ofMinutes(15);

    private static final Duration LONG_COOLDOWN_JITTER = Duration.ofMinutes(5);

    /**
     * 对失败任务安排下一次可领取时间。
     * 前几次按指数退避快速恢复；达到上限后转入长冷却，瞬时故障不再终止任务。
     *
     * @param now 失败处理时间
     * @param attempts 已完成的领取次数，至少为 1
     * @return 本次失败后的可领取时间
     */
    public Instant retry(Instant now, int attempts) {
        if (attempts >= SHORT_BACKOFF_ATTEMPTS) {
            return now.plus(LONG_COOLDOWN)
                    .plusSeconds(ThreadLocalRandom.current().nextInt((int) LONG_COOLDOWN_JITTER.toSeconds()));
        }
        long seconds = Math.min(15L << (attempts - 1), 900L);
        return now.plusSeconds(seconds + ThreadLocalRandom.current().nextInt(4));
    }
}
