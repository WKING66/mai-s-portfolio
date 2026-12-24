package dev.amai.portfolio.system.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;

/**
 * 当前登录账号的脱敏个人资料视图。
 * 仅暴露展示信息与私有头像路径，不包含角色、密码摘要或对象存储键。
 */
@Schema(description = "当前登录账号本人资料；无角色、密码摘要或对象存储键")
public record AccountProfileVo(
        // 只读登录用户名
        @Schema(description = "只读登录用户名", example = "portfolio_reader")
        String username,

        // 显示昵称，未设置时回退为用户名
        @Schema(description = "显示昵称；未设置时为用户名", example = "阿霾")
        String nickname,

        // 私有头像路径，无就绪头像时为 null
        @Schema(description = "私有头像路径；无就绪头像时为 null")
        String avatarUrl
) {}
