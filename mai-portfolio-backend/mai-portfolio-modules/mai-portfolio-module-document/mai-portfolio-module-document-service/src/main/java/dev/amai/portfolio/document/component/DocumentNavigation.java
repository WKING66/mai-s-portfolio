package dev.amai.portfolio.document.component;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Locale;
import java.util.regex.Pattern;
import org.springframework.util.StringUtils;

/** 只检查 AST 导航目标，不解析正文示例，也不为普通超链接发起 DNS 请求。 */
final class DocumentNavigation {
    private static final Pattern SIGNATURE = Pattern.compile(
            "(?i)(?:^|&)(?:signature|sig|ossaccesskeyid|x-(?:amz|oss|goog|cos)-[^=]+|q-signature)=");

    private DocumentNavigation() {}

    static String check(String value, URI siteOrigin) {
        try {
            URI uri = URI.create(value);
            if (value.startsWith("#") || value.matches("(?i)(?:mailto|tel):[^?\\s]+")) {
                return value;
            }
            String path = uri.getPath();
            boolean internal = value.startsWith("/") || sameOrigin(uri, siteOrigin);
            if (path != null && (!internal || !StringUtils.cleanPath(path).matches("(?i)^/(?:admin|api)(?:/.*)?$"))
                    && !path.contains("\\") && !path.startsWith("//")
                    && !java.util.Arrays.asList(path.split("/")).contains("..")
                    && !SIGNATURE.matcher(java.util.Objects.toString(uri.getQuery(), "")).find()
                    && (value.startsWith("/") && !value.startsWith("//") || external(uri))) {
                return value;
            }
        } catch (IllegalArgumentException | UnknownHostException ignored) {
            // 不回显可能含凭据的原地址。
        }
        throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "正文包含不安全的链接");
    }

    private static boolean sameOrigin(URI uri, URI origin) {
        return origin != null && origin.getScheme().equalsIgnoreCase(uri.getScheme())
                && origin.getHost().equalsIgnoreCase(uri.getHost()) && port(origin) == port(uri);
    }

    private static int port(URI uri) {
        return uri.getPort() >= 0 ? uri.getPort() : "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    private static boolean external(URI uri) throws UnknownHostException {
        boolean https = "https".equalsIgnoreCase(uri.getScheme());
        if ((!https && !"http".equalsIgnoreCase(uri.getScheme())) || uri.getHost() == null
                || uri.getUserInfo() != null || uri.getPort() != -1 && uri.getPort() != (https ? 443 : 80)) {
            return false;
        }
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        if (host.startsWith("[") || host.matches("[0-9.]+")) {
            return RemoteResourceFetcher.publicAddress(InetAddress.getByName(host));
        }
        return host.contains(".") && !host.matches(".*\\.(localhost|local|internal|lan)\\.?");
    }
}
