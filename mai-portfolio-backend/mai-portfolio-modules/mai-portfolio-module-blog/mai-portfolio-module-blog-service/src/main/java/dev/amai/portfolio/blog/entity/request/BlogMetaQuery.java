package dev.amai.portfolio.blog.entity.request;

import static dev.amai.portfolio.blog.constant.BlogPolicy.MAX_SLUG_LENGTH;
import static dev.amai.portfolio.blog.constant.BlogPolicy.SLUG_PATTERN;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.util.List;

/** 可选公开标识批次，保留未传与传入空列表的区别。 */
public record BlogMetaQuery(
        @Schema(description = "公开文章标识。省略时读取最近 100 篇，传入时按标识查询。")
        @Size(max = 50, message = "单次最多查询 50 个文章标识")
        List<
                @NotNull
                @Size(max = MAX_SLUG_LENGTH)
                @Pattern(regexp = SLUG_PATTERN)
                String> slugs) {

    public BlogMetaQuery {
        if (slugs != null) {
            slugs = slugs.stream()
                    .map(slug -> slug == null ? null : slug.strip())
                    .toList();
        }
    }

    public List<String> selectedSlugs() {
        if (slugs == null) {
            return null;
        }
        return slugs.stream()
                .filter(slug -> !slug.isEmpty())
                .distinct()
                .toList();
    }
}
