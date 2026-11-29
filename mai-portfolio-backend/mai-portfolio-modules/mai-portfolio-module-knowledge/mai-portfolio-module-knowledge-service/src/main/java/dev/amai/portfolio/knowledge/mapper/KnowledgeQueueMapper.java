package dev.amai.portfolio.knowledge.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.entity.model.KnowledgeQueueTarget;
import java.time.Instant;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** 读写知识同步队列，并提供依赖 PostgreSQL 行锁与冲突处理的原子操作。 */
@Mapper
public interface KnowledgeQueueMapper extends BaseMapper<KnowledgeSyncQueueDO> {
    /**
     * 使用 PostgreSQL {@code FOR UPDATE} 锁定来源对应的队列行。
     * 调用方须先开启事务，并按来源行、队列行的顺序取锁。
     *
     * @param type 知识源类型编码
     * @param id 源记录 ID
     * @return 锁定的队列记录，尚未登记时为空
     */
    KnowledgeSyncQueueDO lockSource(@Param("type") int type, @Param("id") long id);

    /**
     * 使用 PostgreSQL {@code FOR UPDATE} 锁定队列行，供同一事务核对和更新租约。
     *
     * @param id 队列行 ID
     * @return 锁定的队列记录，队列行不存在时为空
     */
    KnowledgeSyncQueueDO lockLease(@Param("id") long id);

    /**
     * 使用 PostgreSQL {@code FOR UPDATE SKIP LOCKED} 选出可回收的租约，跳过其他事务持有的行。
     * 调用方在同一事务中完成回收，每批最多 128 条。
     *
     * @param now 本批使用的过期判断时刻
     * @param type 允许领取的知识源类型编码
     * @return 按租约到期时间和队列 ID 排序的锁定记录
     */
    List<KnowledgeSyncQueueDO> expired(@Param("now") Instant now, @Param("type") int type);

    /**
     * 使用 PostgreSQL {@code FOR UPDATE SKIP LOCKED} 锁定到期且仍可尝试的任务，支持并发领取。
     * 调用方在同一事务中完成调度检查与租约写入。
     *
     * @param now 本批使用的到期判断时刻
     * @param type 允许领取的知识源类型编码
     * @param limit 本批最多锁定的行数
     * @return 按到期时间、来源类型和来源 ID 排序的锁定任务
     */
    List<KnowledgeSyncQueueDO> due(@Param("now") Instant now, @Param("type") int type,
            @Param("limit") int limit);

    /**
     * 使用 PostgreSQL {@code INSERT ... ON CONFLICT} 原子登记同步目标。
     * 正常登记在冲突时递增序号并重置租约，补录在冲突时保留现有任务。
     *
     * @param target 当前来源应同步的目标
     * @param insertOnly 是否仅补录尚未入队的来源
     * @return 写入行数，补录遇到已有记录时为 0
     */
    int register(@Param("target") KnowledgeQueueTarget target, @Param("insertOnly") boolean insertOnly);
}
