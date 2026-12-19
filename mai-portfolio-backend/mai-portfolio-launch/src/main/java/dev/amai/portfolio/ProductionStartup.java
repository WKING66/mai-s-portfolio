package dev.amai.portfolio;

import java.net.URI;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.core.env.Environment;
import org.springframework.util.StringUtils;

/** 在创建 Bean 前检查最终部署配置，拒绝把未明确选择的环境启动为开发服务。 */
final class ProductionStartup {
    private static final String DRUID_PREFIX = "spring.datasource.druid.";
    private static final String ALLOWED_ORIGINS = "portfolio.security.allowed-origins";
    private static final String CONNECTION_PROPERTIES = DRUID_PREFIX + "connection-properties";
    private static final Pattern JDBC_OPTIONS = Pattern.compile("(?:^|;)\\s*options\\s*=\\s*([^;]*)");

    private static final List<String> REQUIRED = List.of(
            "spring.datasource.druid.username", "spring.datasource.druid.password",
            "spring.data.redis.password", "portfolio.redis.key-prefix",
            "portfolio.media.oss.bucket-name", "portfolio.media.oss.access-key-id",
            "portfolio.media.oss.access-key-secret", "portfolio.security.rsa-private-key",
            "site-guide.ai-server-token");

    private ProductionStartup() {
    }

    static void validate(Environment environment) {
        List<String> profiles = Arrays.asList(environment.getActiveProfiles());
        if (profiles.equals(List.of("dev")) && !environment.getProperty("PORTFOLIO_PRODUCTION", Boolean.class, false)) {
            return;
        }
        if (!profiles.equals(List.of("prod"))) {
            throw invalid("spring.profiles.active");
        }
        validateProduction(environment);
        validatePool(environment);
    }

    private static void validateProduction(Environment environment) {
        REQUIRED.forEach(key -> required(environment, key));
        expect(environment, "portfolio.media.storage", "oss");
        expect(environment, "spring.flyway.enabled", "true", "true");
        expect(environment, "portfolio.bootstrap.enabled", "false");
        validateDatabase(environment);
        validateUrl(environment, "portfolio.media.oss.endpoint", true);
        validateUrl(environment, "site-guide.ai-base-url", false);
        validateAllowedOrigins(environment);
        // 导出链接必须使用可信 HTTPS 源；开发用的公开密钥不能用于生产路径校验。
        validateOrigin(required(environment, "portfolio.site-origin"), "portfolio.site-origin");
        if ("0".repeat(64).equals(required(environment, "portfolio.media.path-secret"))) {
            throw invalid("portfolio.media.path-secret");
        }
        if (required(environment, "site-guide.ai-server-token").length() < 32) {
            throw invalid("site-guide.ai-server-token");
        }
    }

    private static void validateDatabase(Environment environment) {
        String key = "spring.datasource.druid.url";
        String url = required(environment, key);
        if (!url.startsWith("jdbc:postgresql://")) {
            throw invalid(key);
        }
        for (String alias : List.of("spring.flyway.url", "spring.datasource.url")) {
            String value = environment.getProperty(alias);
            if (StringUtils.hasText(value) && !url.equals(value)) {
                throw invalid(alias);
            }
        }
        // 连接池建连失败会记录 URL。凭据走独立属性，短预算也不能被 URL 参数覆盖。
        String normalized = url.toLowerCase(Locale.ROOT);
        if (normalized.matches("jdbc:postgresql://[^/?]*@.*")
                || normalized.matches(".*[?&](user|password|sslpassword|options|connecttimeout|sockettimeout)=.*")) {
            throw invalid(key);
        }
    }

    private static void validatePool(Environment environment) {
        String prefix = DRUID_PREFIX;
        int max = positiveProperty(environment, prefix + "max-active", 32);
        numericProperty(environment, prefix + "initial-size", 0, max);
        numericProperty(environment, prefix + "min-idle", 0, max);
        positiveProperty(environment, prefix + "max-wait", 5000);
        positiveProperty(environment, prefix + "validation-query-timeout", 10);
        positiveProperty(environment, prefix + "query-timeout", 10);
        positiveProperty(environment, prefix + "transaction-query-timeout", 10);
        numericProperty(environment, prefix + "connect-timeout", 1000, 10000);
        numericProperty(environment, prefix + "socket-timeout", 1000, 15000);
        validateSqlTimeouts(environment);
    }

    private static void validateSqlTimeouts(Environment environment) {
        String lockKey = "JAVA_DB_LOCK_TIMEOUT_MS";
        String statementKey = "JAVA_DB_STATEMENT_TIMEOUT_MS";
        int lockTimeout = numericValue(environment.getProperty(lockKey, "750"), lockKey, 1, 5000);
        int statementTimeout = numericValue(environment.getProperty(statementKey, "3000"), statementKey, 1, 10000);

        // 核对实际传给 pgJDBC 的选项，避免独立覆盖连接属性时把已校验的短预算清零。
        Matcher entries = JDBC_OPTIONS.matcher(required(environment, CONNECTION_PROPERTIES));
        if (!entries.find()) {
            throw invalid(CONNECTION_PROPERTIES);
        }
        String options = entries.group(1);
        if (entries.find() || !hasTimeout(options, "lock_timeout", lockTimeout)
                || !hasTimeout(options, "statement_timeout", statementTimeout)) {
            throw invalid(CONNECTION_PROPERTIES);
        }
    }

    private static boolean hasTimeout(String options, String setting, int expectedMillis) {
        Pattern assignment = Pattern.compile("(?<!\\S)(?:-c\\s*|--)" + setting + "=(\\S+)",
                Pattern.CASE_INSENSITIVE);
        Matcher matches = assignment.matcher(options);
        return matches.find() && (expectedMillis + "ms").equals(matches.group(1)) && !matches.find();
    }

    private static int positiveProperty(Environment environment, String key, int maximum) {
        return numericProperty(environment, key, 1, maximum);
    }

    private static int numericProperty(Environment environment, String key, int minimum, int maximum) {
        return numericValue(required(environment, key), key, minimum, maximum);
    }

    private static int numericValue(String raw, String key, int minimum, int maximum) {
        try {
            int value = Integer.parseInt(raw);
            if (value >= minimum && value <= maximum) {
                return value;
            }
        } catch (NumberFormatException ignored) {
            // 原输入可能来自错误配置，异常只报告属性名。
        }
        throw invalid(key);
    }

    private static void validateAllowedOrigins(Environment environment) {
        // Origin 只表示 HTTPS 的协议、主机与可选端口，路径或尾斜杠会使精确来源匹配失效。
        for (String entry : required(environment, ALLOWED_ORIGINS).split(",", -1)) {
            validateOrigin(entry.strip(), ALLOWED_ORIGINS);
        }
    }

    private static void validateOrigin(String value, String key) {
        URI origin = parseUri(value, key);
        if (!isNetworkUri(origin, true) || !origin.getRawPath().isEmpty() || !hasOriginPort(origin)) {
            throw invalid(key);
        }
    }

    private static boolean hasOriginPort(URI origin) {
        return !origin.getRawAuthority().endsWith(":") && origin.getPort() <= 65535;
    }

    private static void validateUrl(Environment environment, String key, boolean httpsOnly) {
        if (!isNetworkUri(parseUri(required(environment, key), key), httpsOnly)) {
            throw invalid(key);
        }
    }

    private static boolean isNetworkUri(URI uri, boolean httpsOnly) {
        return acceptedScheme(uri.getScheme(), httpsOnly) && uri.getHost() != null && uri.getUserInfo() == null
                && uri.getQuery() == null && uri.getFragment() == null;
    }

    private static URI parseUri(String raw, String key) {
        try {
            return URI.create(raw);
        } catch (IllegalArgumentException error) {
            // URI 可能误填凭据，启动异常只报告配置键。
            throw invalid(key);
        }
    }

    private static boolean acceptedScheme(String scheme, boolean httpsOnly) {
        return "https".equals(scheme) || (!httpsOnly && "http".equals(scheme));
    }

    private static void expect(Environment environment, String key, String expected) {
        expect(environment, key, expected, null);
    }

    private static void expect(Environment environment, String key, String expected, String fallback) {
        if (!expected.equals(environment.getProperty(key, fallback))) {
            throw invalid(key);
        }
    }

    private static String required(Environment environment, String key) {
        String value;
        try {
            value = environment.getProperty(key);
        } catch (IllegalArgumentException error) {
            throw invalid(key);
        }
        if (!StringUtils.hasText(value) || value.contains("${")) {
            throw invalid(key);
        }
        return value;
    }

    private static IllegalStateException invalid(String key) {
        return new IllegalStateException("PRODUCTION_CONFIG_INVALID: " + key);
    }
}
