package dev.amai.portfolio.knowledge.api;

/**
 * 知识源或队列目标已变更的事务事件。授权快照监听方在来源写事务提交后清理缓存。
 *
 * @param sourceType 知识源类型
 * @param sourceId 源记录 ID
 */
public record KnowledgeSourceChanged(
        KnowledgeSourceType sourceType,

        long sourceId) {}
