package dev.amai.portfolio.blog.entity.request;

import static dev.amai.portfolio.blog.constant.BlogPolicy.*;
import static dev.amai.portfolio.document.constant.DocumentPolicy.REQUEST_ID_PATTERN;

import dev.amai.portfolio.validation.ValidationGroups;
import dev.amai.portfolio.document.api.DocumentPublicationOptions;
import jakarta.validation.constraints.*;
import java.util.List;

//完整属性表单，仅修改博客属性。允许清空可选文字和标签。
public record BlogPropertiesRequest(
        //客户端读取到的写修订
        @NotNull
        @Positive
        Long revision,

        //用于识别同一写请求的标识
        @NotBlank
        @Pattern(regexp = REQUEST_ID_PATTERN)
        String requestId,

        //文章标题，空值表示清空
        @Size(max = MAX_TITLE_LENGTH)
        String title,

        //文章摘要，空值表示清空
        @Size(max = MAX_SUMMARY_LENGTH)
        String summary,

        @Size(max = MAX_SLUG_LENGTH, groups = ValidationGroups.Update.class)
        @Pattern(
                regexp = SLUG_PATTERN,
                message = "文章标识仅支持小写字母、数字和短横线",
                groups = ValidationGroups.Update.class)
        //文章标识，仅修改时校验格式
        String slug,

        //标签 ID 列表，空列表清空标签
        @NotNull
        @Size(max = MAX_TAGS)
        List<@NotNull @Positive Long> tagIds,

        //是否允许访客下载，必须明确提交
        @NotNull
        Boolean allowDownload,

        //可见性等级编码，省略时保留当前等级
        @Min(1)
        @Max(3)
        Integer visibilityLevel,

        //是否启用 AI 索引，省略时保留当前开关
        Boolean aiIndexEnabled,

        //构建调度模式编码
        @Min(1)
        @Max(2)
        Integer indexBuildMode,

        //失去索引资格时是否彻底清除向量数据
        Boolean purgeVectorPayload) {
    public BlogPropertiesRequest(Long revision, String requestId, String title, String summary, String slug,
                                 List<Long> tagIds, Boolean allowDownload) {
        this(revision, requestId, title, summary, slug, tagIds, allowDownload, null, null, null, null);
    }

    public DocumentPublicationOptions publicationOptions(boolean allowPurge) {
        return new DocumentPublicationOptions(visibilityLevel, aiIndexEnabled, indexBuildMode,
                allowPurge && Boolean.TRUE.equals(purgeVectorPayload));
    }
}
