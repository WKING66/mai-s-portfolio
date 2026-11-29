package dev.amai.portfolio.document.api;

import dev.amai.portfolio.document.enums.DocumentPublishStatus;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.api.KnowledgeSource;
import java.util.List;

/**
 * 向知识模块提供文档的授权状态和正式正文。
 * 跨多次读取需要一致视图时，由调用方开启事务并选择相应隔离级别。
 */
public interface DocumentKnowledgeSource extends KnowledgeSource {
    /**
     * 决定文档是否可进入知识索引的当前状态。
     *
     * @param id 文档 ID
     * @param publishStatus 发布状态编码
     * @param visibilityLevel 可见性等级编码
     * @param aiIndexEnabled 是否允许 AI 索引
     */
    record Access(
            long id,

            int publishStatus,

            int visibilityLevel,

            boolean aiIndexEnabled) {
        /**
         * 检查文档是否已上架、启用 AI 索引且可见性允许检索。
         *
         * @return 满足全部索引条件时返回 true
         */
        public boolean indexable() {
            return publishStatus == DocumentPublishStatus.PUBLISHED.code() && aiIndexEnabled
                    && (visibilityLevel == DocumentVisibilityLevel.L1.code()
                    || visibilityLevel == DocumentVisibilityLevel.L2.code());
        }
    }

    /**
     * 从正式正文槽位读取的索引内容。
     *
     * @param id 文档 ID
     * @param title 正式标题
     * @param summary 正式摘要
     * @param markdown 正式 Markdown 正文
     * @param tags 正式标签名称
     */
    record Formal(
            long id,

            String title,

            String summary,

            String markdown,

            List<String> tags) {}

    /**
     * 读取指定文档当前的授权状态。
     *
     * @param id 文档 ID
     * @return 当前授权状态，文档不存在时为空
     */
    Access access(long id);

    /**
     * 批量读取文档身份和当前授权状态，供引用授权快照使用。
     *
     * @return 当前文档授权状态列表
     */
    List<Access> accessSnapshot();

    /**
     * 批量读取指定文档的正式正文和对应标签。
     *
     * @param ids 需读取的文档 ID，空列表表示无需查询
     * @return 存在正式正文的文档投影
     */
    List<Formal> formalSnapshot(List<Long> ids);

    /**
     * 读取单篇文档的正式正文和对应标签。
     *
     * @param id 文档 ID
     * @return 正式正文投影，尚无正式正文时为空
     */
    Formal formal(long id);
}
