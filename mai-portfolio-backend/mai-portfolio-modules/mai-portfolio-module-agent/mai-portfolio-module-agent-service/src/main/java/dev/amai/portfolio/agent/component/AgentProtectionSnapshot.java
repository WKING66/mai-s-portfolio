package dev.amai.portfolio.agent.component;

import static dev.amai.portfolio.agent.entity.AgentMatchRule.FAQ_ALIAS;
import static dev.amai.portfolio.agent.entity.AgentMatchRule.WORD;

import dev.amai.portfolio.agent.entity.AgentMatchRule;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import java.text.Normalizer;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/** 已验证的访客匹配配置，读取快照不访问数据库。 */
public record AgentProtectionSnapshot(
        String refusalText,

        String offlineText,

        List<Block> blocks,

        Map<String, String> faq) {

    public static final String REFUSAL_KEY = "system_refusal";
    public static final String OFFLINE_KEY = "system_offline";
    public static final String DEFAULT_OFFLINE_TEXT = "AI 向导暂时离线，你可以先看看这些站内入口。";

    private static final Pattern ZERO_WIDTH = Pattern.compile("[\u200B\u200C\u200D\u2060\uFEFF]");
    private static final Pattern WHITESPACE = Pattern.compile("\\s+", Pattern.UNICODE_CHARACTER_CLASS);
    private static final Pattern EDGE_SPACE = Pattern.compile("\\A | \\z");
    private static final Pattern ASCII_WORD = Pattern.compile("[a-z0-9_]+");
    private static final Pattern CONTROL = Pattern.compile("\\p{Cc}");
    private static final Comparator<AgentMatchRule> BLOCK_ORDER = Comparator
            .comparingInt(AgentMatchRule::getPriority)
            .thenComparingInt(rule -> rule.getMode() == WORD ? 0 : 1)
            .thenComparingLong(AgentMatchRule::getId);

    public AgentProtectionSnapshot {
        blocks = List.copyOf(blocks);
        faq = Collections.unmodifiableMap(new HashMap<>(faq));
    }

    /** 写入匹配规则和访客匹配共用的 Unicode 归一化。 */
    public static String normalize(String value) {
        String folded = Normalizer.normalize(value, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
        String collapsed = WHITESPACE.matcher(ZERO_WIDTH.matcher(folded).replaceAll("")).replaceAll(" ");
        // 只移除折叠后的空格，保留 strip() 也会裁掉的 U+001C–U+001F 供入口校验。
        return EDGE_SPACE.matcher(collapsed).replaceAll("");
    }

    /** 校验归一化后的规则。Unicode 空白已折叠，此处只拒绝剩余的控制字符。 */
    public static boolean validPhrase(int mode, String phrase) {
        int length = phrase.codePointCount(0, phrase.length());
        if (length == 0 || length > (mode == FAQ_ALIAS ? 80 : 120) || CONTROL.matcher(phrase).find()) {
            return false;
        }
        boolean asciiWord = ASCII_WORD.matcher(phrase).matches();
        return switch (mode) {
            case WORD -> asciiWord;
            case FAQ_ALIAS -> true;
            default -> length >= 2 && !asciiWord;
        };
    }

    /** 按数据库优先级生成不可变黑名单；模板及规则对象留在管理端。 */
    public static List<Block> enabledBlocks(List<AgentMatchRule> rules) {
        return rules.stream()
                .filter(AgentMatchRule::isEnabled)
                .filter(rule -> rule.getMode() != FAQ_ALIAS)
                .sorted(BLOCK_ORDER)
                .map(rule -> new Block(rule.getMode(), rule.getPhrase()))
                .toList();
    }

    /** 黑名单只检查提问本身，有摘录时禁用常见问答匹配。 */
    public Match match(String question, String quote) {
        String phrase = normalize(question);
        if (blocks.stream()
                .anyMatch(block -> block.matches(phrase))) {
            return new Match(AgentResponseKind.BLOCKLIST, refusalText);
        }
        if (quote != null || phrase.codePointCount(0, phrase.length()) > 80) {
            return null;
        }
        String answer = faq.get(phrase);
        return answer == null ? null : new Match(AgentResponseKind.FAQ, answer);
    }

    public record Block(
            int mode,

            String phrase) {

        boolean matches(String question) {
            if (mode != WORD) {
                return question.contains(phrase);
            }
            int start = question.indexOf(phrase);
            while (start != -1) {
                int end = start + phrase.length();
                if (wordBoundary(question, start - 1) && wordBoundary(question, end)) {
                    return true;
                }
                start = question.indexOf(phrase, start + 1);
            }
            return false;
        }

        private static boolean wordBoundary(String question, int position) {
            if (position < 0 || position >= question.length()) {
                return true;
            }
            char value = question.charAt(position);
            return !(value >= 'a' && value <= 'z' || value >= '0' && value <= '9' || value == '_');
        }
    }

    /** 访客可见的规则命中结果，不携带管理配置。 */
    public record Match(
            AgentResponseKind kind,

            String answer) {}
}
