package dev.amai.portfolio.blog.entity.request;

import static dev.amai.portfolio.document.constant.DocumentPolicy.REQUEST_ID_PATTERN;

import dev.amai.portfolio.document.api.DocumentPublicationOptions;
import jakarta.validation.constraints.*;

/**
 * 博客发布状态迁移与删除共用的修订请求体。
 * 同一 requestId 仅允许幂等重试相同动作，防止跨动作复用。
 */
public record BlogRevisionRequest(
        // 客户端读取到的写修订
        @NotNull
        @Positive
        Long revision,

        // 原写请求标识，仅用于重试相同动作
        @NotBlank
        @Pattern(regexp = REQUEST_ID_PATTERN)
        String requestId,

        // 可见性等级编码，省略时保留当前等级
        @Min(1)
        @Max(3)
        Integer visibilityLevel,

        // 是否启用 AI 索引，省略时保留当前开关
        Boolean aiIndexEnabled,

        // 失去索引资格时是否彻底清除向量数据
        Boolean purgeVectorPayload) {
    public BlogRevisionRequest(Long revision, String requestId) {
        this(revision, requestId, null, null, null);
    }

    public DocumentPublicationOptions publicationOptions(boolean allowPurge) {
        return new DocumentPublicationOptions(visibilityLevel, aiIndexEnabled,
                allowPurge && Boolean.TRUE.equals(purgeVectorPayload));
    }
}
