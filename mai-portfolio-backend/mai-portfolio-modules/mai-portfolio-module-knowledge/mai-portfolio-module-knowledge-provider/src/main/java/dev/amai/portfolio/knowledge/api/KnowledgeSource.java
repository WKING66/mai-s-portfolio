package dev.amai.portfolio.knowledge.api;

import java.util.List;

/** 知识同步队列使用的来源身份、行锁和枚举契约。 */
public interface KnowledgeSource {
    /**
     * 返回来源身份在同步队列中所属的类型。
     *
     * @return 与内部接口及队列存储编码对应的来源类型
     */
    KnowledgeSourceType sourceType();

    /**
     * 在调用方的写事务中锁定来源主行，使同步目标计算和登记与来源变更串行执行。
     * 行锁由数据库在事务提交或回滚时释放。
     *
     * @param id 来源记录 ID
     * @return 来源存在并已加锁时返回 true，来源不存在时返回 false
     */
    boolean lock(long id);

    /**
     * 枚举当前存在的来源 ID，供补录和对账扫描使用。
     * 结果包含暂不可索引的来源，调用方在后续事务中判断当前索引资格。
     *
     * @return 当前存在的来源 ID
     */
    List<Long> sourceIds();
}
