package dev.amai.portfolio.blog.entity.vo;

import java.time.LocalDateTime;

/** 公开正式文章的轻量展示投影。 */
public record BlogMetaVo(
        long id,

        String slug,

        String title,

        LocalDateTime publishedAt) {}
