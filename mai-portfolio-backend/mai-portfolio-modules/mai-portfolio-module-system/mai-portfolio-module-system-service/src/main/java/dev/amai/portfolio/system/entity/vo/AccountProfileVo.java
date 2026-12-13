package dev.amai.portfolio.system.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;

/**
 * 当前登录账号的脱敏个人资料视图。
 * 仅暴露展示信息与限时头像签名地址，不包含角色、密码摘要或对象存储键。
 */
@Schema(description = "当前登录账号本人资料；无角色、密码摘要或对象存储键")
public record AccountProfileVo(
        // 只读登录用户名
        @Schema(description = "只读登录用户名", example = "portfolio_reader")
        String username,

        // 显示昵称，未设置时回退为用户名
        @Schema(description = "显示昵称；未设置时为用户名", example = "阿霾")
        String nickname,

        // OSS 临时直连头像地址，无就绪头像时为 null
        @Schema(description = "OSS 临时直连地址；无就绪头像时为 null")
        String avatarUrl,

        // 头像签名到期时间（UTC）
        @Schema(description = "头像签名到期时间（UTC）")
        Instant avatarExpiresAt) {}
