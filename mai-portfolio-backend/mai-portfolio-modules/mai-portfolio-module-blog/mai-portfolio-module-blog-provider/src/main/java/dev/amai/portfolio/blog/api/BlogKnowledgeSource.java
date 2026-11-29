package dev.amai.portfolio.blog.api;

import java.time.Instant;
import java.util.List;

/** 向知识模块提供正式文档的博客渠道元数据。文档发布状态和可见性由文档来源提供。 */
public interface BlogKnowledgeSource {
    /**
     * 博客渠道的引用元数据。
     *
     * @param documentId 博客关联的文档 ID
     * @param slug 博客链接标识
     * @param publishedAt 博客发布时间，尚未发布时为空
     */
    record Metadata(
            long documentId,

            String slug,

            Instant publishedAt) {}

    /**
     * 读取一个文档对应的博客元数据。
     *
     * @param documentId 文档 ID
     * @return 博客元数据，文档未关联博客时为空
     */
    Metadata metadata(long documentId);

    /**
     * 批量读取博客渠道元数据，供知识授权快照组装引用。
     *
     * @return 当前博客元数据列表
     */
    List<Metadata> metadataSnapshot();
}
