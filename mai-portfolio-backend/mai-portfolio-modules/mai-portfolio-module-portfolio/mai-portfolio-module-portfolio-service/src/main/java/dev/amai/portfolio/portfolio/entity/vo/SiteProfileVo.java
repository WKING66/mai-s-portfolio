package dev.amai.portfolio.portfolio.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.List;

/**
 * 站点公开个人资料视图。
 * 包含公开展示字段、限时 OSS 签名资源地址以及用于乐观并发控制的 updatedAt 令牌。
 */
@Schema(description = "公开个人资料")
public record SiteProfileVo(
        // 站长公开展示昵称
        @Schema(description = "公开昵称", example = "阿霾")
        String displayName,

        // 站长职业定位简介
        @Schema(description = "职业定位", example = "一名 Java 后端工程师，转型从事 AI 智能体开发。")
        String headline,

        // 站长个人介绍正文
        @Schema(description = "个人介绍")
        String intro,

        // 公开 GitHub 主页地址，未配置时为 null
        @Schema(description = "GitHub 主页；未配置时为 null", example = "https://github.com/WKING66")
        String githubUrl,

        // 公开联系邮箱，未配置时为 null
        @Schema(description = "联系邮箱；未配置时为 null", example = "2899964923@qq.com")
        String email,

        // 已就绪头像的 OSS 签名地址，未上传时为 null
        @Schema(description = "已就绪头像的OSS 签名地址；未上传时为 null")
        String avatarUrl,

        // 已就绪简历的 OSS 签名地址，未上传时为 null
        @Schema(description = "已就绪简历的OSS 签名地址；未上传时为 null")
        String resumeUrl,

        // 公开展示的技术栈标签列表
        @Schema(description = "公开技术标签")
        List<TechTagVo> techStack,

        // 并发更新乐观锁令牌
        @Schema(description = "并发更新令牌")
        LocalDateTime updatedAt,

        // 头像签名地址到期时间（UTC），无头像时为 null
        Instant avatarExpiresAt,

        // 简历签名地址到期时间（UTC），无简历时为 null
        Instant resumeExpiresAt
) {
}
