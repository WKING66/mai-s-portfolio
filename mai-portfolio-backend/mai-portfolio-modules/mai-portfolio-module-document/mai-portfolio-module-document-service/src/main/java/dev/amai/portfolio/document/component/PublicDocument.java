package dev.amai.portfolio.document.component;

import dev.amai.portfolio.document.entity.domain.Document;
import dev.amai.portfolio.document.entity.domain.DocumentResource;
import dev.amai.portfolio.document.enums.ResourceType;
import dev.amai.portfolio.markdown.MarkdownProcessor;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.net.URI;
import java.util.*;
import java.util.regex.Pattern;

/** 请求范围内的公开输出。只接受本次授权产生的媒体地址，作者不能自行声明媒体路径。 */
public record PublicDocument(
        // 已解析、检查并改写目标的 Markdown
        String markdown) {
    /** 管理端只接收 UTF-16 源码区间和原因，不回显拒绝的目标。 */
    public record Issue(
            // 所属字段
            String field,

            // 从零开始的 UTF-16 位置
            int offset,

            // 对应区间长度
            int length,

            // 不含用户输入的说明
            String reason) {}

    public static final class InvalidPublication extends ApiException {
        public final Issue issue;

        private InvalidPublication(String field, String source, String target) {
            super(ApiErrorCode.VALIDATION_FAILED, "文档含不可公开的内容或资源");
            int index = target == null ? -1 : source.indexOf(target);
            issue = new Issue(field, Math.max(index, 0), index < 0 ? source.length() : target.length(), getMessage());
        }
    }

    private static final Pattern SECRET = Pattern.compile(
            "(?i)(?:token|signature|credential|password|secret|api[-_]?key|auth|ossaccesskeyid|x-(?:amz|oss|goog)-[^=&]*|sig)\\s*=");
    private static final Pattern INTERNAL = Pattern.compile(
            "(?i)(?<![a-z0-9_])(?:(?:asset|resource|file)://|[a-z]:[/\\\\](?!/)|\\\\\\\\[a-z0-9])");
    private static final Pattern URL = Pattern.compile("(?i)https?://[^\\s<>]+");
    private static final Pattern LOCAL_PATH = Pattern.compile("(?:^|[\\s=(])(?:\\.\\.?/\\S|/[^/\\s]+/\\S|^/\\S)");
    private static final Pattern MAIL = Pattern.compile("(?i)mailto:[a-z0-9._+-]+@[a-z0-9.-]+\\.[a-z]{2,}");
    private static final Pattern ROUTE = Pattern.compile(
            "/(?:(?:blog|blogs|projects|about|links|archive|tags)(?:/[a-zA-Z0-9_-]+)*/?)?");

    static boolean navigationCandidate(String uri) {
        return localRoute(uri) || MAIL.matcher(uri).matches() || uri.matches("(?i)https?://.*");
    }

    /** 仅解码一次片段，保留原始拼写；二次编码的百分号、控制符不能成为标题锚点。 */
    private static boolean localRoute(String raw) {
        int hash = raw.indexOf('#');
        if (hash < 0) {
            return ROUTE.matcher(raw).matches();
        }
        try {
            return (hash == 0 || ROUTE.matcher(raw.substring(0, hash)).matches())
                    && URI.create(raw).getFragment().matches("[\\p{L}\\p{N}_-]+");
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    static boolean sensitiveLabel(String value) {
        return INTERNAL.matcher(value).find() || SECRET.matcher(value).find()
                || LOCAL_PATH.matcher(value).find() || credentialUrl(value);
    }

    private static boolean credentialUrl(String value) {
        var urls = URL.matcher(value);
        while (urls.find()) {
            String url = urls.group();
            if (url.matches("(?i)https?://[^/\\s?#]*@.*") || SECRET.matcher(url).find()) {
                return true;
            }
        }
        return false;
    }

    static PublicDocument project(Document source, Map<String, String> destinations, URI origin,
            boolean absolute, ApiErrorCode rejection) {
        // 检查元数据和关系闭合，再渲染；发布预检使用占位目标，不要求资产已经公开。
        metadata("title", source.title(), rejection);
        metadata("summary", source.summary(), rejection);
        source.tags().forEach(tag -> metadata("tags", tag.name(), rejection));
        Map<String, ResourceType> types = resourceTypes(source, rejection);
        try {
            return render(source, destinations, origin, absolute, rejection, types);
        } catch (InvalidPublication issue) {
            throw issue;
        } catch (ApiException failure) {
            throw located(rejection, "content", source.content(), null);
        }
    }

    private static void metadata(String field, String value, ApiErrorCode rejection) {
        if (value == null) {
            return;
        }
        try {
            checkText(value, rejection);
            if (SECRET.matcher(value).find() || value.matches("(?is).*<[/!]?[a-z][a-z0-9-]*(?:\\s[^>]*)?>.*")) {
                throw rejected(rejection);
            }
        } catch (ApiException failure) {
            throw located(rejection, field, value, null);
        }
    }

    private static ApiException located(ApiErrorCode code, String field, String source, String target) {
        return code == ApiErrorCode.VALIDATION_FAILED
                ? new InvalidPublication(field, source, target) : rejected(code);
    }

    private static Map<String, ResourceType> resourceTypes(Document source, ApiErrorCode rejection) {
        Map<String, ResourceType> types = new HashMap<>();
        for (DocumentResource resource : source.resources()) {
            if (types.put(resource.key(), resource.type()) != null) {
                throw rejected(rejection);
            }
        }
        return types;
    }

    private static PublicDocument render(Document source, Map<String, String> destinations, URI origin,
            boolean absolute, ApiErrorCode rejection, Map<String, ResourceType> types) {
        Set<String> used = new HashSet<>();
        String markdown = MarkdownProcessor.rewriteDestinations(source.content(), (uri, image) -> {
            if (!uri.startsWith(DocumentResource.REFERENCE_PREFIX)) {
                return authorTarget(source, uri, image, origin, absolute, rejection);
            }
            String key = uri.substring(DocumentResource.REFERENCE_PREFIX.length());
            ResourceType type = image ? ResourceType.IMAGE : ResourceType.ATTACHMENT;
            if (types.get(key) != type || destinations.get(key) == null) {
                throw rejected(rejection);
            }
            used.add(key);
            return destinations.get(key);
        }, (target, value) -> {
            // 发布时不能静默改写导航文字或遗留敏感属性。
            if (sensitiveLabel(value)) {
                throw rejected(rejection);
            }
            return false;
        });
        if (!types.keySet().equals(used)) {
            throw rejected(rejection);
        }
        // 只检查 AST 可见文字，代码、数学中的字面示例不具备导航能力。
        try {
            checkText(MarkdownProcessor.visibleText(markdown), rejection);
        } catch (IllegalArgumentException invalid) {
            throw rejected(rejection);
        }
        return new PublicDocument(markdown);
    }

    private static String authorTarget(Document source, String uri, boolean image, URI origin,
            boolean absolute, ApiErrorCode rejection) {
        if (image) {
            throw located(rejection, "content", source.content(), uri);
        }
        try {
            return navigation(uri, origin, absolute, rejection);
        } catch (ApiException failure) {
            throw located(rejection, "content", source.content(), uri);
        }
    }

    private static void checkText(String value, ApiErrorCode rejection) {
        if (INTERNAL.matcher(value).find() || credentialUrl(value)) {
            throw rejected(rejection);
        }
    }

    static String navigation(String raw, URI origin, boolean absolute, ApiErrorCode rejection) {
        if (MAIL.matcher(raw).matches() || localRoute(raw)) {
            return absolute && raw.startsWith("/") ? origin.resolve(raw).toString() : raw;
        }
        try {
            URI uri = URI.create(raw);
            if (!web(uri)) {
                throw rejected(rejection);
            }
            if (origin.getHost().equalsIgnoreCase(uri.getHost())) {
                return localTarget(uri, origin, absolute, rejection);
            }
            return externalTarget(raw, uri, rejection);
        } catch (IllegalArgumentException invalid) {
            throw rejected(rejection);
        }
    }

    private static String localTarget(URI uri, URI origin, boolean absolute, ApiErrorCode rejection) {
        String path = uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
        if (uri.getRawFragment() != null) {
            path += "#" + uri.getRawFragment();
        }
        if (!sameOrigin(origin, uri) || uri.getRawQuery() != null || !localRoute(path)) {
            throw rejected(rejection);
        }
        return absolute ? origin.resolve(path).toString() : path;
    }

    private static boolean sameOrigin(URI origin, URI uri) {
        return origin.getScheme().equalsIgnoreCase(uri.getScheme())
                && origin.getHost().equalsIgnoreCase(uri.getHost()) && port(origin) == port(uri);
    }

    private static int port(URI uri) {
        return uri.getPort() >= 0 ? uri.getPort() : "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    private static String externalTarget(String raw, URI uri, ApiErrorCode rejection) {
        if (dangerous(raw, uri)) {
            throw rejected(rejection);
        }
        return raw;
    }

    private static boolean dangerous(String raw, URI uri) {
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        return !host.matches("[a-z0-9.-]+\\.[a-z]{2,}")
                || host.matches(".*\\.(local|internal|localhost|lan|home|localdomain|home\\.arpa)")
                || raw.matches("(?i).*%(?:25|5c|0.|1.|7f).*")
                || uri.getRawPath().matches("(?i).*%2f.*")
                || SECRET.matcher(Objects.toString(uri.getQuery(), "")).find()
                || SECRET.matcher(Objects.toString(uri.getFragment(), "")).find();
    }

    static URI origin(String configured) {
        try {
            URI uri = URI.create(configured);
            if (web(uri) && uri.getRawPath().matches("/?") && uri.getRawQuery() == null
                    && uri.getRawFragment() == null) {
                return uri.resolve("/");
            }
        } catch (IllegalArgumentException | NullPointerException invalid) {
            // 配置可能包含用户信息，不回显原值。
        }
        throw new IllegalArgumentException("Invalid portfolio.site-origin");
    }

    private static boolean web(URI uri) {
        return ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()))
                && uri.getHost() != null && uri.getRawUserInfo() == null && uri.getPort() != 0
                && uri.getPort() <= 65535 && !uri.getRawAuthority().endsWith(":");
    }

    private static ApiException rejected(ApiErrorCode code) {
        return new ApiException(code, "文档含不可公开的内容或资源");
    }
}
