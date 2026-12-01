package dev.amai.portfolio.knowledge.mapper;

import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.DocumentCounts;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.DocumentIndex;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.IndexStatus;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.QueueCount;
import java.time.Instant;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** 读取 Java 侧文档与队列快照。列表分页和计数使用同一过滤条件。 */
@Mapper
public interface KnowledgeAdminMapper {
    /**
     * 分页读取文档管理摘要，例如 visibility=2 只读 L2 文档。
     *
     * @param keyword 标题和 slug 的字面子串，空值不搜索
     * @param visibility 可见等级编码，空值不限
     * @param status 展示状态，空值不限
     * @param now 判断离峰作业是否可领取的时刻
     * @param offset 跳过的匹配记录数
     * @param limit 返回条数
     * @return 按更新时间和 ID 倒序排列的页面
     */
    List<DocumentIndex> documents(@Param("keyword") String keyword, @Param("visibility") Integer visibility,
            @Param("status") IndexStatus status, @Param("now") Instant now,
            @Param("offset") long offset, @Param("limit") int limit);

    /** 统计同一列表过滤条件命中的文档数，分页范围不影响计数。 */
    long countDocuments(@Param("keyword") String keyword, @Param("visibility") Integer visibility,
            @Param("status") IndexStatus status, @Param("now") Instant now);

    /** 按文档 ID 读取一条索引属性，供博客属性表单读取，文档不存在时为空。 */
    DocumentIndex document(@Param("id") long id, @Param("now") Instant now);

    /** 统计全部文档、当前目标已同步的文档及 AI 被禁用的文档。 */
    DocumentCounts documentCounts();

    /** 读取存在队列记录的状态及计数，缺少的状态由调用方补零。 */
    List<QueueCount> queueCounts();
}
