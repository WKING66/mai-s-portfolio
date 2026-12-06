package dev.amai.portfolio.knowledge.component;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import org.junit.jupiter.api.Test;

class KnowledgeScheduleTest {
    private final KnowledgeSchedule schedule = new KnowledgeSchedule();

    @Test
    void shortBackoffGrowsByAttemptsAndLongCooldownKeepsRetrying() {
        Instant now = Instant.parse("2026-11-28T00:00:00Z");
        // 前几次沿用短退避，首次失败最早在 15 秒后可再次领取。
        assertThat(schedule.retry(now, 1)).isBetween(now.plusSeconds(15), now.plusSeconds(18));
        assertThat(schedule.retry(now, 3)).isBetween(now.plusSeconds(60), now.plusSeconds(63));
        assertThat(schedule.retry(now, 4)).isBetween(now.plusSeconds(120), now.plusSeconds(123));
        // 尝试次数用尽后不再终止，改为 15–20 分钟长冷却并保持可重试。
        assertThat(schedule.retry(now, KnowledgeSchedule.SHORT_BACKOFF_ATTEMPTS))
                .isBetween(now.plusSeconds(900), now.plusSeconds(1200));
        assertThat(schedule.retry(now, 9)).isBetween(now.plusSeconds(900), now.plusSeconds(1200));
    }
}
