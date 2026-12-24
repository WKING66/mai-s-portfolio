package dev.amai.portfolio.knowledge.component;

import dev.amai.portfolio.blog.api.BlogKnowledgeSource;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

// 读取可索引的来源字段并生成稳定的 SHA-256 投影指纹，用于同步与引用授权。
@Component
public class KnowledgeProjections {
    private static final Comparator<String> UTF8_ORDER = (left, right) ->
            Arrays.compareUnsigned(left.getBytes(StandardCharsets.UTF_8), right.getBytes(StandardCharsets.UTF_8));

    private static final Pattern URL_START = Pattern.compile("(?i)https?://");
    private static final Pattern SIGNED_PARAM = Pattern.compile(
            "(?i)(?:^|&(?:amp;)?)(?:x-oss-signature|ossaccesskeyid|x-amz-signature|signature)=[^&]");

    //提供给索引执行方的稳定投影。
    public record Projection(
            //规范化投影的 SHA-256 摘要
            byte[] hash,

            //脱敏后的索引字段
            Map<String, Object> fields) {
        public String hex() {
            return HexFormat.of().formatHex(hash);
        }
    }

    private final DocumentKnowledgeSource documentKnowledgeSource;

    private final BlogKnowledgeSource blogKnowledgeSource;

    public KnowledgeProjections(DocumentKnowledgeSource documentKnowledgeSource, BlogKnowledgeSource blogKnowledgeSource) {
        this.documentKnowledgeSource = documentKnowledgeSource;
        this.blogKnowledgeSource = blogKnowledgeSource;
    }

    /**
     * 读取索引投影。文档须符合当前索引资格并有完整的正式正文。
     *
     * @param id 文档 ID
     * @return 当前可索引投影，来源不存在或无法构建投影时为空
     */
    public Projection read(long id) {
        // 先验证文档索引资格，再读取正式正文和博客发布元数据。
        DocumentKnowledgeSource.Access documentAccess = documentKnowledgeSource.access(id);
        return documentAccess == null || !documentAccess.indexable() ? null
                : document(documentKnowledgeSource.formal(id), blogKnowledgeSource.metadata(id));
    }

    static Projection document(DocumentKnowledgeSource.Formal formal, BlogKnowledgeSource.Metadata blog) {
        if (formal == null || formal.title() == null || formal.markdown() == null) {
            return null;
        }
        Map<String, Object> fields = new TreeMap<>(UTF8_ORDER);
        fields.put("documentId", formal.id());
        add(fields, "title", formal.title());
        add(fields, "summary", formal.summary());
        add(fields, "markdown", formal.markdown());
        // 按 UTF-8 字节序去重排序标签，使指纹不受底层查询顺序影响。
        fields.put("tags", formal.tags().stream()
                .map(KnowledgeProjections::stableText)
                .distinct()
                .sorted(UTF8_ORDER)
                .toList());
        if (blog != null) {
            add(fields, "slug", blog.slug());
            if (blog.publishedAt() != null) {
                fields.put("publishedAt", blog.publishedAt().toString());
            }
        }
        return new Projection(hash(fields), Map.copyOf(fields));
    }

    private static void add(Map<String, Object> fields, String key, String value) {
        if (value != null) {
            fields.put(key, stableText(value));
        }
    }

    private static String stableText(String text) {
        // 正式正文通常使用资源占位符。外部 Markdown 也可能粘贴签名链接，投影中移除该链接。
        Matcher urlMatcher = URL_START.matcher(text);
        Matcher signatureMatcher = SIGNED_PARAM.matcher(text);
        StringBuilder result = null;
        int copied = 0;
        int searchFrom = 0;
        while (searchFrom < text.length() && urlMatcher.find(searchFrom)) {
            int start = urlMatcher.start();
            int bodyStart = urlMatcher.end();
            int end = scanUrlEnd(text, start, bodyStart);
            if (hasSignedQuery(text, bodyStart, end, signatureMatcher)) {
                if (result == null) {
                    result = new StringBuilder(text.length());
                }
                result.append(text, copied, start);
                copied = end;
            }
            searchFrom = end;
        }
        if (result == null) {
            return text;
        }
        return result.append(text, copied, text.length()).toString();
    }

    private static boolean hasSignedQuery(String text, int bodyStart, int end, Matcher params) {
        // 片段可以包含问号和参数样式的文本，签名只在片段之前的查询段中识别。
        int fragmentStart = text.indexOf('#', bodyStart, end);
        int queryEnd = fragmentStart < 0 ? end : fragmentStart;
        int queryStart = text.indexOf('?', bodyStart, queryEnd);
        return queryStart > bodyStart && params.region(queryStart + 1, queryEnd).find();
    }

    private static int scanUrlEnd(String text, int start, int bodyStart) {
        if (startsAngleDestination(text, start)) {
            int closing = angleDestinationEnd(text, bodyStart);
            if (closing >= 0) {
                return closing;
            }
        }
        // 未闭合的尖括号按普通 URL 重新扫描，恢复括号配对规则。
        return plainUrlEnd(text, bodyStart);
    }

    private static int angleDestinationEnd(String text, int bodyStart) {
        int end = bodyStart;
        while (end < text.length()) {
            if (isMarkdownEscape(text, end)) {
                end += 2;
                continue;
            }
            char ch = text.charAt(end);
            if (ch == '>') {
                return end;
            }
            if (isUrlDelimiter(ch)) {
                break;
            }
            end++;
        }
        return -1;
    }

    private static boolean isUrlDelimiter(char ch) {
        return Character.isWhitespace(ch) || ch == '<' || ch == '"' || ch == '\'';
    }

    private static int plainUrlEnd(String text, int bodyStart) {
        int end = bodyStart;
        UrlBoundary boundary = new UrlBoundary(bodyStart);
        while (end < text.length()) {
            boolean escaped = isMarkdownEscape(text, end);
            int next = end + (escaped ? 2 : 1);
            char ch = text.charAt(next - 1);
            if (!escaped && boundary.endsAt(ch)) {
                break;
            }
            boundary.trackHost(ch, end, next);
            end = next;
        }
        return end;
    }

    /** 每个普通 URL 独立跟踪路径括号和主机边界，转义字符也会推进主机位置。 */
    private static final class UrlBoundary {
        private int parenDepth;

        private int hostStart;

        private boolean bracketedHost;

        private UrlBoundary(int bodyStart) {
            hostStart = bodyStart;
        }

        private boolean endsAt(char ch) {
            if (ch == '(') {
                parenDepth++;
            } else if (ch == ')') {
                if (parenDepth == 0) {
                    return true;
                }
                parenDepth--;
            }
            return isUrlDelimiter(ch) || ch == '>' || (ch == ']' && !bracketedHost);
        }

        private void trackHost(char ch, int end, int next) {
            // 主机从协议后或用户信息分隔符后开始，只有该处开启的方括号可跨过右括号。
            if (hostStart >= 0) {
                if (ch == '[' && end == hostStart) {
                    bracketedHost = true;
                } else if (ch == '@' && !bracketedHost) {
                    hostStart = next;
                } else if ("/?#]".indexOf(ch) >= 0) {
                    hostStart = -1;
                    bracketedHost = false;
                }
            }
        }
    }

    private static boolean startsAngleDestination(String text, int start) {
        int angle = start - 1;
        if (angle < 0 || text.charAt(angle) != '<') {
            return false;
        }
        // 转义的左尖括号不能开启新一轮尖括号扫描，避免失败回退时反复扫描同一段文本。
        int escapeStart = angle;
        while (escapeStart > 0 && text.charAt(escapeStart - 1) == '\\') {
            escapeStart--;
        }
        return (angle - escapeStart) % 2 == 0;
    }

    private static boolean isMarkdownEscape(String text, int index) {
        if (text.charAt(index) != '\\' || index + 1 == text.length()) {
            return false;
        }
        return isAsciiPunctuation(text.charAt(index + 1));
    }

    private static boolean isAsciiPunctuation(char next) {
        return (next >= '!' && next <= '/') || (next >= ':' && next <= '@')
                || (next >= '[' && next <= '`') || (next >= '{' && next <= '~');
    }

    static byte[] hash(Map<String, Object> fields) {
        // 对稳定的 JSON 字段顺序与编码计算摘要，使同一投影得到相同指纹。
        try {
            return MessageDigest.getInstance("SHA-256").digest(canonical(fields).getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException("SHA-256 is required", failure);
        }
    }

    static String canonical(Map<String, Object> fields) {
        StringBuilder canonicalJson = new StringBuilder();
        append(canonicalJson, fields);
        return canonicalJson.toString();
    }

    private static void append(StringBuilder json, Object value) {
        switch (value) {
            case Map<?, ?> fields -> appendObject(json, fields);
            case List<?> items -> appendStrings(json, items);
            case String text -> quote(json, text);
            case Integer integer -> json.append(integer);
            case Long integer -> json.append(integer);
            case Boolean bool -> json.append(bool);
            default -> throw new IllegalArgumentException("Invalid knowledge projection value");
        }
    }

    private static void appendObject(StringBuilder json, Map<?, ?> fields) {
        TreeMap<String, Object> orderedFields = new TreeMap<String, Object>(UTF8_ORDER);
        fields.forEach((key, field) -> {
            if (field != null) {
                orderedFields.put((String) key, field);
            }
        });
        json.append('{');
        boolean first = true;
        for (Map.Entry<String, Object> projectionField : orderedFields.entrySet()) {
            if (!first) {
                json.append(',');
            }
            first = false;
            quote(json, projectionField.getKey());
            json.append(':');
            append(json, projectionField.getValue());
        }
        json.append('}');
    }

    private static void appendStrings(StringBuilder json, List<?> items) {
        json.append('[');
        for (int index = 0; index < items.size(); index++) {
            if (index != 0) {
                json.append(',');
            }
            quote(json, (String) items.get(index));
        }
        json.append(']');
    }

    private static void quote(StringBuilder json, String text) {
        json.append('"');
        for (int index = 0; index < text.length(); index++) {
            appendEscaped(json, text.charAt(index));
        }
        json.append('"');
    }

    private static void appendEscaped(StringBuilder json, char character) {
        switch (character) {
            case '"' -> json.append("\\\"");
            case '\\' -> json.append("\\\\");
            case '\b' -> json.append("\\b");
            case '\f' -> json.append("\\f");
            case '\n' -> json.append("\\n");
            case '\r' -> json.append("\\r");
            case '\t' -> json.append("\\t");
            default -> appendLiteral(json, character);
        }
    }

    private static void appendLiteral(StringBuilder json, char character) {
        if (character < 32) {
            json.append("\\u").append(HexFormat.of().toHexDigits(character));
        } else {
            json.append(character);
        }
    }
}
