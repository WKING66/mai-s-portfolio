package dev.amai.portfolio.blog.entity.request;

import static dev.amai.portfolio.document.constant.DocumentPolicy.REQUEST_ID_PATTERN;

import dev.amai.portfolio.document.entity.domain.ResourceBinding;
import jakarta.validation.Valid;
import java.util.List;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;

/** 只保存 Markdown 及其资源引用；文章属性不是本请求的输入，旧 slug 不影响正文保存。 */
public record BlogContentRequest(
        @NotNull
        @Positive
        Long revision,

        @NotBlank
        @Pattern(regexp = REQUEST_ID_PATTERN)
        String requestId,

        @NotNull
        String content,

        boolean remoteRightsConfirmed,

        // 仅本次正文新增或恢复的引用
        @NotNull
        List<
                @NotNull
                @Valid
                ResourceBinding> resourceBindings) {}
