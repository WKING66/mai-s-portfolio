package dev.amai.portfolio.system.entity.vo;

import io.swagger.v3.oas.annotations.media.Schema;
import java.util.List;

/**
 * 当前请求的用户会话状态视图。
 * 供前端识别登录态、有效角色及写操作所需的 CSRF 令牌。
 */
@Schema(description = "用户会话状态")
public record SessionVo(
        // 当前请求是否已通过登录鉴权
        @Schema(description = "是否已登录")
        boolean loggedIn,

        // 登录用户名，未登录时为 null
        @Schema(description = "用户名；未登录时为 null", example = "owner")
        String username,

        // 写操作所需 CSRF 令牌，未登录时为 null
        @Schema(description = "写操作所需 CSRF 令牌；未登录时为 null")
        String csrfToken,

        // 当前会话拥有的有效角色列表，匿名或普通账号为空列表
        @Schema(description = "当前有效角色；匿名或普通账号为空列表")
        List<String> roles) {}
