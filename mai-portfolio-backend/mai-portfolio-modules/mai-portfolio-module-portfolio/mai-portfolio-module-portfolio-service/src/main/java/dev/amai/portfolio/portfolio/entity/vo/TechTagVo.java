package dev.amai.portfolio.portfolio.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;

/**
 * 站长资料与项目卡片共用的公开技术标签视图。
 */
@Schema(description = "公开技术标签")
public record TechTagVo(
        // 技术展示名称
        @Schema(description = "技术名称", example = "Java")
        String name,

        // 标签稳定路径标识
        @Schema(description = "稳定标识", example = "tech-java")
        String slug,

        // 标签所属分类（LANGUAGE/FRAMEWORK/TOOL/INFRA/DATA）
        @Schema(description = "分类：LANGUAGE、FRAMEWORK、TOOL、INFRA、DATA", example = "LANGUAGE")
        String group,

        // 前端图标键，未配置时为 null
        @Schema(description = "图标键；未配置时为 null")
        String logoKey
) {
}
