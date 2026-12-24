package dev.amai.portfolio.agent.entity.request;

import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

/** 访客所选摘录的展示元数据，例如项目页面标题。由访客提供，不作为公开内容授权依据。 */
public record QuoteSource(
        @NotNull
        @Pattern(regexp = "blog|project|page|assistant")
        String type,

        @Size(max = 120)
        String title,

        @Size(max = 120)
        String slug) {}
