package dev.amai.portfolio.document.component;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.Locale;
import java.util.Objects;
import java.util.regex.Pattern;
import org.springframework.util.StringUtils;

/** 只检查 AST 导航目标，不解析正文示例，也不为普通超链接发起 DNS 请求。 */
final class DocumentNavigation {
    private static final Pattern SIGNATURE = Pattern.compile(
            "(?i)(?:^|&)(?:signature|sig|ossaccesskeyid|x-(?:amz|oss|goog|cos)-[^=]+|q-signature)=");
    private static final Pattern DIRECT_SCHEME = Pattern.compile(
            "(?i)(?:mailto:[^?\\s\\p{Cntrl}\\\\]+(?:\\?[^\\s\\p{Cntrl}\\\\]+)?|tel:[^?\\s\\p{Cntrl}\\\\]+)");

    private DocumentNavigation() {}

    static String check(String value, URI siteOrigin) {
        try {
            URI uri = URI.create(value);
            if (isDirectTarget(value) || isAllowedPath(value, uri, siteOrigin)) {
                return value;
            }
        } catch (IllegalArgumentException | UnknownHostException ignored) {
            // 不回显可能含凭据的原地址。
        }
        throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "正文包含不安全的链接");
    }

    private static boolean isDirectTarget(String value) {
        return value.startsWith("#") || DIRECT_SCHEME.matcher(value).matches();
    }

    private static boolean isAllowedPath(String value, URI uri, URI siteOrigin)
            throws UnknownHostException {
        String path = uri.getPath();
        if (path == null || !isSafePath(path) || hasSignature(uri)) {
            return false;
        }
        return isAllowedTarget(value, uri, siteOrigin, path);
    }

    private static boolean isAllowedTarget(String value, URI uri, URI siteOrigin, String path)
            throws UnknownHostException {
        boolean internal = isInternalPath(value);
        if (internal || sameOrigin(uri, siteOrigin)) {
            if (isRestrictedPath(path)) {
                return false;
            }
        }
        return internal || external(uri);
    }

    private static boolean isInternalPath(String value) {
        return value.startsWith("/") && !value.startsWith("//");
    }

    private static boolean isSafePath(String path) {
        return !path.contains("\\")
                && !path.startsWith("//")
                && !Arrays.asList(path.split("/")).contains("..");
    }

    private static boolean isRestrictedPath(String path) {
        return StringUtils.cleanPath(path).matches("(?i)^/(?:admin|api)(?:/.*)?$");
    }

    private static boolean hasSignature(URI uri) {
        return SIGNATURE.matcher(Objects.toString(uri.getQuery(), "")).find();
    }

    private static boolean sameOrigin(URI uri, URI origin) {
        return origin != null && origin.getScheme().equalsIgnoreCase(uri.getScheme())
                && origin.getHost().equalsIgnoreCase(uri.getHost()) && port(origin) == port(uri);
    }

    private static int port(URI uri) {
        if (uri.getPort() >= 0) {
            return uri.getPort();
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    private static boolean external(URI uri) throws UnknownHostException {
        if (!isAllowedExternalSchemeAndAuthority(uri)) {
            return false;
        }
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        if (isIpLiteral(host)) {
            return RemoteResourceFetcher.publicAddress(InetAddress.getByName(host));
        }
        return host.contains(".") && !host.matches(".*\\.(localhost|local|internal|lan)\\.?");
    }

    private static boolean isAllowedExternalSchemeAndAuthority(URI uri) {
        String scheme = uri.getScheme();
        boolean https = "https".equalsIgnoreCase(scheme);
        boolean http = "http".equalsIgnoreCase(scheme);
        if ((!https && !http) || uri.getHost() == null || uri.getUserInfo() != null) {
            return false;
        }
        int defaultPort = https ? 443 : 80;
        return uri.getPort() == -1 || uri.getPort() == defaultPort;
    }

    private static boolean isIpLiteral(String host) {
        return host.startsWith("[") || host.matches("[0-9.]+");
    }
}
