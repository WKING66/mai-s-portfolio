package dev.amai.portfolio.knowledge.entity.model;

import java.time.Instant;

//准备登记的知识同步目标。序号和租约状态由队列写入时确定。
public record KnowledgeQueueTarget(
        //知识源类型编码
        int sourceType,

        //源记录 ID
        long sourceId,

        //BUILD 对应的投影指纹，撤回和清除时为空
        byte[] projectionHash,

        //同步动作编码
        int action,

        //调度模式编码
        int buildMode,

        //最早领取时间
        Instant dueAt) {}
