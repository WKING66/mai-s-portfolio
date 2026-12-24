package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;

import dev.amai.portfolio.agent.component.AgentStreamExecutor;
import java.util.Map;
import java.util.concurrent.Semaphore;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.support.PropertySourcesPlaceholderConfigurer;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.env.SystemEnvironmentPropertySource;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.test.util.ReflectionTestUtils;

class ProductionChatCapacityTest {
    @Test
    void bindsProductionDefaults() {
        verifyCapacity(Map.of(), 12, 4);
    }

    @Test
    void bindsEnvironmentOverrides() {
        verifyCapacity(Map.of("SITE_GUIDE_CHAT_STREAMS_MAX_NEW", "7",
                "SITE_GUIDE_CHAT_STREAMS_RESUME_RESERVE", "2"), 7, 2);
    }

    private void verifyCapacity(Map<String, Object> overrides, int maxNew, int reserve) {
        new ApplicationContextRunner()
                .withInitializer(context -> {
                    var environment = context.getEnvironment();
                    String name = StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME;
                    environment.getPropertySources().replace(name, new SystemEnvironmentPropertySource(name, overrides));
                    environment.setActiveProfiles("prod");
                    new ConfigDataApplicationContextInitializer().initialize(context);
                })
                .withBean(PropertySourcesPlaceholderConfigurer.class, PropertySourcesPlaceholderConfigurer::new)
                .withBean(AgentStreamExecutor.class)
                .run(context -> {
                    AgentStreamExecutor streams = context.getBean(AgentStreamExecutor.class);
                    Semaphore submissions = (Semaphore) ReflectionTestUtils.getField(streams, "newStreams");
                    ThreadPoolTaskExecutor executor =
                            (ThreadPoolTaskExecutor) ReflectionTestUtils.getField(streams, "executor");
                    assertThat(submissions.availablePermits()).isEqualTo(maxNew);
                    assertThat(executor.getMaxPoolSize()).isEqualTo(maxNew + reserve);
                });
    }
}
