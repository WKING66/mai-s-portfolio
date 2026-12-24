package dev.amai.portfolio.portfolio.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;

/**
 * 项目封面图片引用视图。
 * 公开视图使用公开媒体路径，管理视图使用私有媒体路径。
 */
@Schema(description = "项目封面引用；对象地址不随项目上下架而变化")
public record ProjectCoverVo(
        // 绑定的封面资产 ID
        Long assetId,

        // 与业务视图对应的同域媒体路径
        @Schema(description = "与业务视图对应的同域媒体路径")
        String url,

        // 封面图片的替代描述文本
        String alt
) { }
