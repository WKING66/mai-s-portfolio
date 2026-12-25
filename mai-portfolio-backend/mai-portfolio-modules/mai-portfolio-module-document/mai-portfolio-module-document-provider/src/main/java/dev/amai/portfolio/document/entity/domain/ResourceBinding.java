package dev.amai.portfolio.document.entity.domain;

import com.fasterxml.jackson.annotation.JsonAnySetter;
import dev.amai.portfolio.document.enums.ResourceType;
import jakarta.validation.constraints.*;

/** 编辑器首次插入或撤销恢复时的输入。状态和资产权限始终由服务端决定。 */
public record ResourceBinding(
        // 浏览器分配的规范 UUID
        @NotNull
        @Pattern(regexp = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
        String key,

        // 必须与 Markdown 节点一致
        @NotNull
        ResourceType type,

        // 输入来源
        @NotNull
        @Pattern(regexp = "ASSET|REMOTE|UNRESOLVED")
        String kind,

        // 仅本次准备可见
        @Size(max = 2048)
        String uri,

        // 失败占位只允许展示文件名
        @Size(max = 255)
        String hint) {
    @JsonAnySetter
    void rejectUnknown(String field, Object ignored) {
        // 状态、公开地址与权限均由服务器决定，拒绝客户端夹带的字段。
        throw new IllegalArgumentException("Unknown resource binding field");
    }
}
