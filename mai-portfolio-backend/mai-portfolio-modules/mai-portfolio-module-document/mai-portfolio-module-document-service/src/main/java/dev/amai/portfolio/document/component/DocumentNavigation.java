package dev.amai.portfolio.document.component;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.io.ByteArrayOutputStream;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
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
            "(?i)(?:mailto:[^?\\s\\\\]+(?:\\?[^\\s\\\\]+)?|tel:[^?\\s\\\\]+)");

    private DocumentNavigation() {}

    static String check(String value, URI siteOrigin) {
        try {
            if (!hasUnsafeControlOrBackslash(value)) {
                URI uri = URI.create(value);
                if (isDirectTarget(value) || isAllowedPath(value, uri, siteOrigin)) {
                    return value;
                }
            }
        } catch (IllegalArgumentException | UnknownHostException ignored) {
            // 不回显可能含凭据的原地址。
        }
        throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "正文包含不安全的链接");
    }

    private static boolean isDirectTarget(String value) {
        if (value.startsWith("#")) {
            return true;
        }
        if (!DIRECT_SCHEME.matcher(value).matches()) {
            return false;
        }
        String decoded = decodePercentStrict(value);
        if (decoded == null || hasUnsafeControlOrBackslash(decoded)) {
            return false;
        }
        return DIRECT_SCHEME.matcher(decoded.split("\\?", 2)[0]).matches();
    }

    private static boolean hasUnsafeControlOrBackslash(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch == '\\' || ch <= 0x1f || (ch >= 0x7f && ch <= 0x9f)) {
                return true;
            }
        }
        return false;
    }

    private static String decodePercentStrict(String value) {
        if (value.indexOf('%') < 0) {
            return value;
        }
        ByteArrayOutputStream bytes = new ByteArrayOutputStream(value.length());
        for (int i = 0; i < value.length(); ) {
            i = appendDecodedUnit(value, i, bytes);
            if (i < 0) {
                return null;
            }
        }
        return decodeUtf8Strict(bytes.toByteArray());
    }

    private static int appendDecodedUnit(String value, int index, ByteArrayOutputStream bytes) {
        char ch = value.charAt(index);
        if (ch != '%') {
            int codePoint = value.codePointAt(index);
            bytes.writeBytes(new String(Character.toChars(codePoint)).getBytes(StandardCharsets.UTF_8));
            return index + Character.charCount(codePoint);
        }
        if (index + 2 >= value.length()) {
            return -1;
        }
        int high = Character.digit(value.charAt(index + 1), 16);
        int low = Character.digit(value.charAt(index + 2), 16);
        if (high < 0 || low < 0) {
            return -1;
        }
        bytes.write((high << 4) | low);
        return index + 3;
    }

    private static String decodeUtf8Strict(byte[] bytes) {
        try {
            return StandardCharsets.UTF_8
                    .newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes))
                    .toString();
        } catch (CharacterCodingException ignored) {
            return null;
        }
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
