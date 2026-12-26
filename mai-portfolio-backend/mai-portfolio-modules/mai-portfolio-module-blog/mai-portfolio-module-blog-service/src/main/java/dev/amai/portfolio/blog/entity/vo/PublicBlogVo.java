package dev.amai.portfolio.blog.entity.vo;

import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.system.api.TagData;
import java.time.LocalDateTime;
import java.util.List;

/** revision 仅管理投影返回；公开内容不泄漏草稿状态。临时 URL 不回写正文。 */
public record PublicBlogVo(
        long id,

        String slug,

        String status,

        Long revision,

        long documentId,

        long contentId,

        ContentStage stage,

        Boolean hasDraft,

        boolean hasPublished,

        String title,

        String summary,

        String content,

        boolean hasResources,

        List<TagData> tags,

        boolean allowDownload,

        // 累计公开浏览量
        Long viewCount,

        LocalDateTime publishedAt,

        LocalDateTime updatedAt) {
    public static PublicBlogVo from(BlogVo blog, String markdown) {
        return new PublicBlogVo(blog.id(), blog.slug(), blog.status(), null, blog.documentId(),
                blog.contentId(), blog.stage(), null, blog.hasPublished(), blog.title(), blog.summary(),
                markdown, !blog.resources().isEmpty(), blog.tags(), blog.allowDownload(),
                blog.viewCount(), blog.publishedAt(), blog.updatedAt());
    }
}
