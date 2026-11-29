package dev.amai.portfolio.knowledge.entity.model;

import java.time.Instant;

/**
 * 准备登记的知识同步目标。序号和租约状态由队列写入时确定。
 *
 * @param sourceType 知识源类型编码
 * @param sourceId 源记录 ID
 * @param projectionHash BUILD 对应的投影指纹，撤回和清除时为空
 * @param action 同步动作编码
 * @param buildMode 调度模式编码
 * @param dueAt 最早领取时间
 */
public record KnowledgeQueueTarget(
        int sourceType,

        long sourceId,

        byte[] projectionHash,

        int action,

        int buildMode,

        Instant dueAt) {}
