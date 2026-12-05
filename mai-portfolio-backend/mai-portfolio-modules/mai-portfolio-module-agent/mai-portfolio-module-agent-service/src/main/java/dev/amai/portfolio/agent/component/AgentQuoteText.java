package dev.amai.portfolio.agent.component;

import dev.amai.portfolio.agent.entity.request.QuoteSource;
import java.util.Arrays;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** 将独立提问和摘录写入历史所用的 Markdown 格式。 */
public final class AgentQuoteText {
    private static final Pattern SLUG_SUFFIX = Pattern.compile("(?i)\\s*/\\s*slug\\s*:.*$");
    private static final Pattern PATH_TOKEN = Pattern.compile(
            "(?i)(?:^|\\s)(?:[a-z]:|\\.{1,2})?[/\\\\](?=\\S)|\\S+[/\\\\]\\S+");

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
        String title = source.title() == null ? "" : source.title().replaceAll("(?U)\\s+", " ").strip();
        title = SLUG_SUFFIX.matcher(title).replaceFirst("").strip();
        if (PATH_TOKEN.matcher(title).find()) {
            title = "";
        }
        return switch (source.type()) {
            case "blog" -> title.isEmpty() ? "博客文章" : "博客文章《" + title + "》";
            case "project" -> title.isEmpty() ? "作品集项目" : "项目《" + title + "》";
            case "page" -> title.isEmpty() ? "网页内容" : "网页内容 · " + title;
            case "assistant" -> "对话记录";
            default -> throw new IllegalArgumentException("Unsupported quote source type");
        };
    }
}
