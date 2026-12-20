package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.mock.env.MockEnvironment;

class ProductionStartupTest {
    private static final String ORIGINS = "portfolio.security.allowed-origins";
    private static final String CONNECTION_PROPERTIES = "spring.datasource.druid.connection-properties";
    private static final String TIMEOUT_OPTIONS = "options=-c lock_timeout=750ms -c statement_timeout=3000ms";

    @Test
    void acceptsMultipleHttpsOriginsAndBoundedDriverOptions() {
        MockEnvironment environment = validProduction()
                .withProperty(ORIGINS, "https://example.test, https://[::1]:8443")
                .withProperty("JAVA_DB_LOCK_TIMEOUT_MS", "1000")
                .withProperty("JAVA_DB_STATEMENT_TIMEOUT_MS", "4000")
                .withProperty(CONNECTION_PROPERTIES,
                        "options=-c search_path=public -c statement_timeout=4000ms -c lock_timeout=1000ms");

        assertThatCode(() -> ProductionStartup.validate(environment)).doesNotThrowAnyException();
    }

    @Test
    void acceptsExplicitOneTimeOwnerBootstrapInProduction() {
        MockEnvironment environment = validProduction().withProperty("portfolio.bootstrap.enabled", "true");

        assertThatCode(() -> ProductionStartup.validate(environment)).doesNotThrowAnyException();
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "http://example.test", "https://example.test/", "https://example.test/admin", "https://user@example.test",
        "https://example.test?q=1", "https://example.test#fragment", "https://example.test:65536",
        "https://example.test:", "https://example.test,", "https://example.test, malformed"
    })
    void rejectsInvalidHttpsOrigins(String origins) {
        assertInvalid(validProduction().withProperty(ORIGINS, origins), ORIGINS);
    }

    @ParameterizedTest
    @CsvSource({
        "JAVA_DB_LOCK_TIMEOUT_MS,0", "JAVA_DB_LOCK_TIMEOUT_MS,5001",
        "JAVA_DB_STATEMENT_TIMEOUT_MS,0", "JAVA_DB_STATEMENT_TIMEOUT_MS,10001"
    })
    void rejectsDisabledOrOutOfRangeSqlTimeouts(String key, String value) {
        assertInvalid(validProduction().withProperty(key, value), key);
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "options=-c statement_timeout=3000ms",
        "options=-c lock_timeout=750ms -c statement_timeout=0",
        "options=-c lock_timeout=750ms -c statement_timeout=3000ms -c lock_timeout=0",
        "options=-c lock_timeout=750ms -c statement_timeout=3000ms;options=-c lock_timeout=0"
    })
    void rejectsMissingOrOverriddenDriverTimeouts(String properties) {
        assertInvalid(validProduction().withProperty(CONNECTION_PROPERTIES, properties), CONNECTION_PROPERTIES);
    }

    @ParameterizedTest
    @ValueSource(strings = {"http://example.test", "https://example.test/", "https://example.test/files"})
    void rejectsNonCanonicalProductionSiteOrigin(String origin) {
        assertInvalid(validProduction().withProperty("portfolio.site-origin", origin), "portfolio.site-origin");
    }

    @Test
    void rejectsDevelopmentMediaSecretInProduction() {
        assertInvalid(validProduction().withProperty("portfolio.media.path-secret", "0".repeat(64)),
                "portfolio.media.path-secret");
    }

    private static void assertInvalid(MockEnvironment environment, String key) {
        assertThatThrownBy(() -> ProductionStartup.validate(environment))
                .hasMessage("PRODUCTION_CONFIG_INVALID: " + key);
    }

    private static MockEnvironment validProduction() {
        MockEnvironment environment = new MockEnvironment()
                .withProperty("spring.datasource.druid.username", "unused")
                .withProperty("spring.datasource.druid.password", "unused")
                .withProperty("spring.datasource.druid.url", "jdbc:postgresql://localhost/site")
                .withProperty("spring.data.redis.password", "unused")
                .withProperty("portfolio.redis.key-prefix", "portfolio-fixture")
                .withProperty("portfolio.media.storage", "oss")
                .withProperty("portfolio.site-origin", "https://example.test:8443")
                .withProperty("portfolio.media.path-secret", "ab".repeat(32))
                .withProperty("portfolio.media.oss.endpoint", "https://oss.example.test")
                .withProperty("portfolio.media.oss.bucket-name", "fixture")
                .withProperty("portfolio.media.oss.access-key-id", "unused")
                .withProperty("portfolio.media.oss.access-key-secret", "unused")
                .withProperty("portfolio.security.rsa-private-key", "file:/unused.pem")
                .withProperty(ORIGINS, "https://example.test")
                .withProperty("portfolio.bootstrap.enabled", "false")
                .withProperty("site-guide.ai-base-url", "http://localhost:9344")
                .withProperty("site-guide.ai-server-token", "startup-fixture-token".repeat(2))
                .withProperty("spring.datasource.druid.initial-size", "1")
                .withProperty("spring.datasource.druid.min-idle", "1")
                .withProperty("spring.datasource.druid.max-active", "8")
                .withProperty("spring.datasource.druid.max-wait", "1000")
                .withProperty("spring.datasource.druid.validation-query-timeout", "2")
                .withProperty("spring.datasource.druid.query-timeout", "3")
                .withProperty("spring.datasource.druid.transaction-query-timeout", "3")
                .withProperty("spring.datasource.druid.connect-timeout", "2000")
                .withProperty("spring.datasource.druid.socket-timeout", "6000")
                .withProperty(CONNECTION_PROPERTIES, TIMEOUT_OPTIONS);
        environment.setActiveProfiles("prod");
        return environment;
    }
}
