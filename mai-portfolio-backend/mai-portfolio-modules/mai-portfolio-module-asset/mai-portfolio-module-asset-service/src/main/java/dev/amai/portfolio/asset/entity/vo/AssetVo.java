package dev.amai.portfolio.asset.entity.vo;

import dev.amai.portfolio.asset.api.AssetUsage;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;

/**
 * 就绪资产及 OSS 临时直连地址视图。
 * 上传成功仅生成资产记录，不自动绑定具体业务对象。
 */
@Schema(description = "就绪资产及 OSS 临时直连地址；上传不自动绑定业务对象")
public record AssetVo(
        // 业务绑定使用的资产 ID
        @Schema(description = "业务绑定使用的资产 ID")
        Long id,

        // 浏览器直接访问的限时签名 URL，不再经过后端代理
        @Schema(description = "浏览器直接访问的签名 URL，不再经过后端代理")
        String resourceUrl,

        // 签名到期时间（UTC），到期后重新读取业务资料取得新地址
        @Schema(description = "签名到期时间（UTC），到期后重新读取业务资料取得新地址")
        Instant expiresAt,

        // 资产真实 MIME 类型
        String contentType,

        // 资产字节大小
        long byteSize,

        // 资产所属业务用途分类
        AssetUsage usage) {}
