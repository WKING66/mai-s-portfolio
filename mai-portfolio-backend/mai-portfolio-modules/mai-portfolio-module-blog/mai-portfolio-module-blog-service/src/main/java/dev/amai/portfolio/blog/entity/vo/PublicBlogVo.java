package dev.amai.portfolio.blog.entity.vo;

import dev.amai.portfolio.system.api.TagData;
import java.time.LocalDateTime;
import java.util.List;

/** 访客只接收正式正文和公开元数据，不携带编辑状态与资产清单。 */
public record PublicBlogVo(
        // 博客身份
        long id,

        // 公开状态，用于 SSR 接收校验
        String status,

        // 正式槽位
        String stage,

        // 正式版本缓存标识
        long contentId,

        // 固定访问标识
        String slug,

        // 正式标题
        String title,

        // 公开摘要
        String summary,

        // 已投影的 Markdown
        String content,

        // 正式标签
        List<TagData> tags,

        // 访客下载开关
        boolean allowDownload,

        // 累计浏览量
        Long viewCount,

        // 发布时间
        LocalDateTime publishedAt,

        // 更新时间
        LocalDateTime updatedAt) {}
