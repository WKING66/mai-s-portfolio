package dev.amai.portfolio;

import java.net.URI;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import org.springframework.core.env.Environment;
import org.springframework.util.StringUtils;

/** 在创建 Bean 前检查最终部署配置，拒绝把未明确选择的环境启动为开发服务。 */
final class ProductionStartup {
    private static final List<String> REQUIRED = List.of(
            "spring.datasource.druid.username", "spring.datasource.druid.password",
            "spring.data.redis.password", "portfolio.redis.key-prefix",
            "portfolio.media.oss.bucket-name", "portfolio.media.oss.access-key-id",
            "portfolio.media.oss.access-key-secret", "portfolio.security.rsa-private-key",
            "portfolio.security.allowed-origins", "site-guide.ai-server-token");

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
        String prefix = "spring.datasource.druid.";
        int max = positiveProperty(environment, prefix + "max-active", 32);
        numericProperty(environment, prefix + "initial-size", 0, max);
        numericProperty(environment, prefix + "min-idle", 0, max);
        positiveProperty(environment, prefix + "max-wait", 5000);
        positiveProperty(environment, prefix + "validation-query-timeout", 10);
        positiveProperty(environment, prefix + "query-timeout", 10);
        positiveProperty(environment, prefix + "transaction-query-timeout", 10);
        numericProperty(environment, prefix + "connect-timeout", 1000, 10000);
        numericProperty(environment, prefix + "socket-timeout", 1000, 15000);
    }

    private static int positiveProperty(Environment environment, String key, int maximum) {
        return numericProperty(environment, key, 1, maximum);
    }

    private static int numericProperty(Environment environment, String key, int minimum, int maximum) {
        try {
            int value = Integer.parseInt(required(environment, key));
            if (value >= minimum && value <= maximum) {
                return value;
            }
        } catch (NumberFormatException ignored) {
            // 原输入可能来自错误配置，异常只报告属性名。
        }
        throw invalid(key);
    }

    private static void validateUrl(Environment environment, String key, boolean httpsOnly) {
        try {
            URI uri = URI.create(required(environment, key));
            if (acceptedScheme(uri.getScheme(), httpsOnly) && uri.getHost() != null && uri.getUserInfo() == null
                    && uri.getQuery() == null && uri.getFragment() == null) {
                return;
            }
        } catch (IllegalArgumentException error) {
            // 不附上原异常，URI 中可能误填凭据。
        }
        throw invalid(key);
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
