package dev.amai.portfolio.system.entity.request;

import dev.amai.portfolio.system.constant.AccountMessageConstants;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.Size;

/**
 * 当前登录用户修改本人昵称的请求体。
 * 不接受账号 ID、角色或头像资产 ID，防止越权篡改其他账号字段。
 */
@Schema(description = "本人昵称修改；不接受账号 ID、角色或头像资源 ID")
public record AccountProfileRequest(
        // 新显示昵称，留空或纯空白时回退为登录用户名
        @Size(max = 128, message = AccountMessageConstants.NICKNAME_INVALID)
        @Schema(description = "昵称最多 64 个 Unicode 字符；首尾空白去除，空值回退登录用户名", example = "阿霾")
        String nickname) {}
