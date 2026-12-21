package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.agent.component.AgentGlobalQuota;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import dev.amai.portfolio.logging.annotation.ApiLog;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@SpringBootTest(properties = {
    "spring.datasource.druid.url=jdbc:postgresql://127.0.0.1:65535/unused",
    "spring.datasource.druid.username=unused",
    "spring.datasource.druid.password=unused",
    "spring.datasource.druid.initial-size=0",
    "spring.datasource.druid.min-idle=0",
    "spring.flyway.enabled=false",
    "portfolio.bootstrap.enabled=false",
    "portfolio.security.allowed-origins=https://example.test",
    "spring.data.redis.password=",
    "portfolio.media.storage=local",
    "portfolio.media.path-secret=0000000000000000000000000000000000000000000000000000000000000000",
    "portfolio.site-origin=https://example.test"
})
@ActiveProfiles("prod")
@AutoConfigureMockMvc
@MockitoBean(types = {AgentProtectionService.class, AgentGlobalQuota.class, org.redisson.api.RedissonClient.class})
@Import(ProductionSecurityTest.LoggingProbe.class)
@ExtendWith(OutputCaptureExtension.class)
class ProductionSecurityTest extends AuthKeyTestSupport {
    @Autowired MockMvc mvc;

    @Test
    void productionDocumentationAndStaticResourcesAreNotMapped() throws Exception {
        for (String path : List.of("/doc.html", "/v3/api-docs", "/v3/api-docs/public",
                "/v3/api-docs/swagger-config", "/swagger-ui.html", "/swagger-ui/index.html",
                "/webjars/js/jquery.js", "/webjars/swagger-ui/swagger-ui.css")) {
            mvc.perform(get(path).secure(true)).andExpect(status().isNotFound());
        }
    }

    @Test
    void productionLogsMetadataWithoutPayloadOrExceptionMessage(CapturedOutput output) throws Exception {
        String username = "synthetic-username-628";
        String draft = "synthetic-draft-651";
        String credential = "synthetic-credential-691";
        mvc.perform(get("/api/v1/log-probe").secure(true).param("input", username)
                        .param("content", draft))
                .andExpect(status().isOk());
        mvc.perform(get("/api/v1/log-probe").secure(true).param("input", credential)
                        .param("content", draft).param("fail", "true"))
                .andExpect(status().isInternalServerError());
        assertThat(output.getAll())
                .contains("API request method=GET route=/api/v1/log-probe",
                        "API response method=GET route=/api/v1/log-probe",
                        "API failed method=GET route=/api/v1/log-probe", "errorType=IllegalStateException",
                        "Unexpected API error")
                .doesNotContain(username, draft, credential);
    }

    @RestController
    static class LoggingProbe {
        @ApiLog
        @GetMapping("/api/v1/log-probe")
        String log(@RequestParam String input, @RequestParam String content,
                @RequestParam(defaultValue = "false") boolean fail) {
            String payload = input + " " + content;
            if (fail) {
                throw new IllegalStateException(payload);
            }
            return payload;
        }
    }
}
