package dev.amai.portfolio.knowledge.api;

// 知识源写入侧的同步登记入口。调用方在来源写事务中持有主行锁，
// 使源记录变更与索引目标一同提交或回滚。
public interface KnowledgeSyncRegistrar {
    /**
     * 登记知识源变更对应的索引同步目标。
     * 调用方必须在已有的源记录写事务（{@code MANDATORY}）中持有源记录行锁直至事务结束
     * 使目标投影快照和队列状态与本次源记录变更保持一致。
     * 构建始终按即时增量提交；来源失去索引资格时同步撤回或彻底清除，并立即作废检索授权。
     *
     * @param source 知识源类型
     * @param id 源记录 ID
     * @param purge 是否要求彻底清除向量数据
     * @param changed 源记录是否发生变更
     * @return 是否登记、调整或移除了实际队列目标
     */
    boolean register(KnowledgeSourceType source, long id, boolean purge, boolean changed);
}
