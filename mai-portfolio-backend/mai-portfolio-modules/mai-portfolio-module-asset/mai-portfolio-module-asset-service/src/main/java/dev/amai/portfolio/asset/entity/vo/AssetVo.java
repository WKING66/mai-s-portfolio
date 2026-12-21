package dev.amai.portfolio.asset.entity.vo;

import dev.amai.portfolio.asset.api.AssetUsage;
import io.swagger.v3.oas.annotations.media.Schema;

/**
 * 就绪资产及 私有媒体路径视图。
 * 上传成功仅生成资产记录，不自动绑定具体业务对象。
 */
@Schema(description = "就绪资产及 私有媒体路径；上传不自动绑定业务对象")
public record AssetVo(
        // 业务绑定使用的资产 ID
        @Schema(description = "业务绑定使用的资产 ID")
        Long id,

        // 根相对的私有媒体路径
        @Schema(description = "根相对的私有媒体路径")
        String resourceUrl,

        // 资产真实 MIME 类型
        String contentType,

        // 资产字节大小
        long byteSize,

        // 资产所属业务用途分类
        AssetUsage usage) {}
