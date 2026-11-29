package dev.amai.portfolio.knowledge.component;

import dev.amai.portfolio.knowledge.api.KnowledgeBuildMode;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** 计算立即任务、离峰任务及失败重试的可领取时间。 */
@Component
public class KnowledgeSchedule {
    private final ZoneId zone;
    private final LocalTime start;
    private final LocalTime end;

    /**
     * 按配置建立每日离峰窗口，支持跨午夜。
     *
     * @param zone 计算窗口使用的时区
     * @param start 当地窗口开始时间，包含该时刻
     * @param end 当地窗口结束时间，到达该时刻后关闭窗口
     */
    public KnowledgeSchedule(@Value("${knowledge.off-peak.zone:Asia/Shanghai}") String zone,
            @Value("${knowledge.off-peak.start:02:00}") String start,
            @Value("${knowledge.off-peak.end:05:00}") String end) {
        this.zone = ZoneId.of(zone);
        this.start = LocalTime.parse(start);
        this.end = LocalTime.parse(end);
        if (this.start.equals(this.end)) {
            throw new IllegalArgumentException("Knowledge off-peak start and end must differ");
        }
    }

    /**
     * 计算任务在给定时刻之后最早可领取的时间。
     *
     * @param now 计算起点
     * @param mode 构建调度模式编码
     * @return 立即任务或窗口内任务返回计算起点，其他任务返回下次窗口起点
     */
    public Instant due(Instant now, int mode) {
        if (mode != KnowledgeBuildMode.OFF_PEAK.code()) {
            return now;
        }
        var date = now.atZone(zone).toLocalDate();
        // 同时检查前一天开始的跨午夜窗口，按 Instant 比较窗口边界。
        for (int day = -1; day <= 2; day++) {
            var windowDate = date.plusDays(day);
            var from = windowDate.atTime(start).atZone(zone).toInstant();
            var until = windowDate.plusDays(start.isAfter(end) ? 1 : 0).atTime(end).atZone(zone).toInstant();
            if (from.isBefore(until) && now.isBefore(until)) {
                return now.isBefore(from) ? from : now;
            }
        }
        throw new IllegalStateException("No knowledge indexing window found");
    }

    /**
     * 对失败任务应用指数退避和随机抖动，再按调度模式调整到可领取时间。
     *
     * @param now 失败处理时间
     * @param attempts 已完成的领取次数
     * @param mode 构建调度模式编码
     * @return 退避和离峰窗口约束后的可领取时间
     */
    public Instant retry(Instant now, int attempts, int mode) {
        long seconds = Math.min(15L << (attempts - 1), 900L);
        return due(now.plusSeconds(seconds + ThreadLocalRandom.current().nextInt(4)), mode);
    }
}
