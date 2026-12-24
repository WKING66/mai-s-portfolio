package dev.amai.portfolio.agent.component;

import dev.amai.portfolio.agent.entity.request.QuoteSource;
import java.util.Arrays;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** 将独立提问和摘录写入历史所用的 Markdown 格式。 */
public final class AgentQuoteText {
    private static final Pattern SLUG_SUFFIX = Pattern.compile("(?i)\\s*/\\s*slug\\s*:.*$");

    private AgentQuoteText() {}

    /** 保留问题和摘录内容。每行摘录独立加前缀，空行也不与正文分隔符混淆。 */
    public static String forHistory(String question, String quote, QuoteSource source) {
        if (quote == null) {
            return question;
        }
        String heading = source == null ? "参考以下摘录：" : "参考以下摘录（" + sourceLabel(source) + "）：";
        String block = Arrays.stream(quote.split("\n", -1))
                .map(line -> line.isEmpty() ? ">" : "> " + line)
                .collect(Collectors.joining("\n"));
        return heading + "\n" + block + "\n\n" + question;
    }

    private static String sourceLabel(QuoteSource source) {
        return formatLabel(source.type(), cleanTitle(source.title()));
    }

    private static String cleanTitle(String sourceTitle) {
        String title = sourceTitle == null ? "" : sourceTitle.replaceAll("(?U)\\s+", " ").strip();
        return SLUG_SUFFIX.matcher(title).replaceFirst("").strip();
    }

    private static String formatLabel(String type, String title) {
        return switch (type) {
            case "blog" -> "博客文章" + quotedTitle(title);
            case "project" -> "项目" + quotedTitle(title);
            case "page" -> "网页内容" + pageSuffix(title);
            case "assistant" -> "对话记录";
            default -> throw new IllegalArgumentException("Unsupported quote source type");
        };
    }

    private static String quotedTitle(String title) {
        return title.isEmpty() ? "" : "《" + title + "》";
    }

    private static String pageSuffix(String title) {
        return title.isEmpty() ? "" : " · " + title;
    }
}
