package dev.amai.portfolio.portfolio.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;

/**
 * 项目封面图片引用视图。
 * 签名直连地址到期后由前端重新请求业务接口刷新，不随项目上下架变化底层对象键。
 */
@Schema(description = "项目封面引用；对象地址不随项目上下架而变化")
public record ProjectCoverVo(
        // 绑定的封面资产 ID
        Long assetId,

        // 浏览器直连的 OSS 签名地址
        @Schema(description = "OSS 签名直连地址")
        String url,

        // 封面图片的替代描述文本
        String alt,

        // 签名地址到期时间（UTC），到期后重新读取业务 API
        @Schema(description = "地址有效期；到期后重新读取业务 API")
        Instant expiresAt
) { }
