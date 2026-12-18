package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.dev33.satoken.annotation.SaCheckRole;

import com.alibaba.druid.pool.DruidDataSource;

import dev.amai.portfolio.common.R;
import dev.amai.portfolio.system.api.AuthConstants;
import org.springframework.web.bind.MethodArgumentNotValidException;

import org.junit.jupiter.api.Test;
import dev.amai.portfolio.agent.mapper.AgentSiteSettingsMapper;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;

@SpringBootTest(
        properties = {
            "spring.datasource.druid.url=jdbc:postgresql://127.0.0.1:65535/unused",
            "spring.datasource.druid.username=unused",
            "spring.datasource.druid.password=unused",
            "spring.datasource.druid.initial-size=0",
            "spring.flyway.enabled=false",
            "site-guide.ai-server-token=",
            "springdoc.api-docs.enabled=true",
            "portfolio.bootstrap.enabled=false",
            "portfolio.media.storage=local"
        })
@AutoConfigureMockMvc
@MockitoBean(types = {AgentSiteSettingsMapper.class, AgentTurnMapper.class, AgentProtectionService.class})
@Import(BootContextSmokeTest.RoleAnnotationProbeController.class)
class BootContextSmokeTest extends AuthKeyTestSupport {
    @org.springframework.test.context.bean.override.mockito.MockitoBean
    private org.redisson.api.RedissonClient redisson;

    @org.springframework.test.context.bean.override.mockito.MockitoBean
    private dev.amai.portfolio.portfolio.service.ProjectService projects;

    @org.springframework.test.context.bean.override.mockito.MockitoBean
    private dev.amai.portfolio.portfolio.service.SiteProfileService profiles;

    @org.springframework.test.context.bean.override.mockito.MockitoBean
    private dev.amai.portfolio.blog.service.BlogService blogs;

    @Autowired private DataSource dataSource;
    @Autowired private MockMvc mvc;

    @Test
    void productionLaunchRejectsMissingOrMixedProfilesAndInvalidConfiguration() {
        MockEnvironment environment = new MockEnvironment();
        assertThatThrownBy(() -> ProductionStartup.validate(environment)).hasMessageContaining("spring.profiles.active");
        environment.setActiveProfiles("prod", "dev");
        assertThatThrownBy(() -> ProductionStartup.validate(environment)).hasMessageContaining("spring.profiles.active");
        environment.setActiveProfiles("prod");
        assertThatThrownBy(() -> ProductionStartup.validate(environment))
                .hasMessage("PRODUCTION_CONFIG_INVALID: spring.datasource.druid.username");
    }

    @Test
    void productionLaunchRejectsCredentialsInTheDatabaseUrlWithoutEchoingThem() {
        MockEnvironment environment = new MockEnvironment()
                .withProperty("spring.datasource.druid.username", "unused")
                .withProperty("spring.datasource.druid.password", "unused")
                .withProperty("spring.datasource.druid.url", "jdbc:postgresql://localhost/site?password=redacted-fixture")
                .withProperty("spring.data.redis.password", "unused")
                .withProperty("portfolio.redis.key-prefix", "portfolio-fixture")
                .withProperty("portfolio.media.storage", "oss")
                .withProperty("portfolio.media.oss.bucket-name", "fixture")
                .withProperty("portfolio.media.oss.access-key-id", "unused")
                .withProperty("portfolio.media.oss.access-key-secret", "unused")
                .withProperty("portfolio.security.rsa-private-key", "file:/unused.pem")
                .withProperty("portfolio.security.allowed-origins", "https://example.test")
                .withProperty("portfolio.bootstrap.enabled", "false")
                .withProperty("site-guide.ai-server-token", "startup-fixture-token".repeat(2));
        environment.setActiveProfiles("prod");

        assertThatThrownBy(() -> ProductionStartup.validate(environment))
                .hasMessage("PRODUCTION_CONFIG_INVALID: spring.datasource.druid.url");
    }

    @Test
    void livenessWorksWhileBusinessDatabaseIsUnavailable() throws Exception {
        mvc.perform(get("/health/live"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("live"));
        mvc.perform(get("/health/ready"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.reason").value("DATABASE_UNAVAILABLE"));
        mvc.perform(get("/health/live").with(request -> {
                    request.setRemoteAddr("192.0.2.1");
                    return request;
                }))
                .andExpect(status().isNotFound());
    }

    @Test
    void internalKnowledgeRejectsRequestsWithBlankConfiguredToken() throws Exception {
        mvc.perform(post("/internal/v1/knowledge/auth/validate")
                        .header("Authorization", "Bearer supplied")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"items\":[]}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("UNAUTHORIZED"))
                .andExpect(jsonPath("$.message").isString())
                .andExpect(jsonPath("$.details").isEmpty());
    }

    @Test
    void bootFourContextStartsWithSelectedLibraries() {
        assertThat(dataSource).isInstanceOf(DruidDataSource.class);
        // Full PostgreSQL + Druid behavior is checked separately against the development database.
    }

    @Test
    void saTokenRoleAnnotationIsEnforcedOutsideAdminRouteInterceptor() throws Exception {
        mvc.perform(get("/test/security/owner-only"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("UNAUTHENTICATED"));
    }

    @Test
    void realAuthServicesUseDedicatedPayloadExceptionInFullApplication() throws Exception {
        // 固定对外合同，不能随生产常量一起迁移而掩盖匿名注册路由漂移。
        for (String route : java.util.List.of("/api/v1/auth/session", "/api/v1/auth/register")) {
            mvc.perform(
                            post(route)
                                    .secure(true)
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content("{}"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.code").value("AUTH_INVALID_CREDENTIAL_PAYLOAD"))
                    .andExpect(jsonPath("$.details.length()").value(2))
                    .andExpect(
                            result ->
                                    assertThat(result.getResolvedException())
                                            .isInstanceOf(MethodArgumentNotValidException.class));
        }
    }

    @Test
    void nestedRegistrationAndNeighboringWritesDoNotInheritAnonymousExemption() throws Exception {
        for (String route :
                java.util.List.of("/api/v1/auth/session/register", "/api/v1/auth/register/extra")) {
            mvc.perform(
                            post(route)
                                    .secure(true)
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content("{}"))
                    .andExpect(status().isUnauthorized())
                    .andExpect(jsonPath("$.code").value("UNAUTHENTICATED"));
        }
    }

    @Test
    void unifiedApiKeepsPublicReadsAndProtectsWritesBeforeDtoBinding() throws Exception {
        org.mockito.Mockito.when(projects.list(org.mockito.ArgumentMatchers.any()))
                .thenReturn(new dev.amai.portfolio.common.ViewPageVO<>("PUBLIC", 1, 12, 0, java.util.List.of()));
        org.mockito.Mockito.when(blogs.list(org.mockito.ArgumentMatchers.any()))
                .thenReturn(new dev.amai.portfolio.common.ViewPageVO<>("PUBLIC", 1, 12, 0, java.util.List.of()));
        mvc.perform(get("/api/v1/profile")).andExpect(status().isOk());
        mvc.perform(get("/api/v1/projects")).andExpect(status().isOk());
        mvc.perform(get("/api/v1/blogs")).andExpect(status().isOk());
        for (String protectedRead :
                java.util.List.of(
                        "/api/v1/projects/1",
                        "/api/v1/tags",
                        "/api/v1/assets/19",
                        "/api/v1/account/profile",
                        "/api/v1/blogs/1",
                        "/api/v1/blogs/1/export")) {
            mvc.perform(get(protectedRead).secure(true)).andExpect(status().isUnauthorized());
        }
        mvc.perform(
                        org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch(
                                        "/api/v1/profile")
                                .secure(true)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{}"))
                .andExpect(status().isUnauthorized());
        mvc.perform(
                        org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                                .multipart("/api/v1/assets")
                                .file("file", new byte[] {1})
                                .secure(true))
                .andExpect(status().isUnauthorized());
        mvc.perform(
                        org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put(
                                        "/api/v1/account/avatar")
                                .secure(true)
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void anonymousBlogMetadataReadUsesThePublicRouteAndValidation() throws Exception {
        mvc.perform(get("/api/v1/blogs/meta").secure(true))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "public, no-cache"))
                .andExpect(header().exists("ETag"))
                .andExpect(jsonPath("$.code").value("OK"));
        mvc.perform(get("/api/v1/blogs/meta").secure(true).param("slugs", "invalid/slug"))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
    }

    @Test
    void blogWritesRequireLoginBeforeImportOrRequestBinding() throws Exception {
        for (String route :
                java.util.List.of(
                        "/api/v1/blogs", "/api/v1/blogs/1/publish", "/api/v1/blogs/1/unpublish")) {
            mvc.perform(
                            post(route)
                                    .secure(true)
                                    .contentType(MediaType.APPLICATION_JSON)
                                    .content("{}"))
                    .andExpect(status().isUnauthorized());
        }
        mvc.perform(
                        org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                                .multipart("/api/v1/blogs/imports")
                                .file("file", new byte[] {1})
                                .secure(true))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void staticBinaryProxyRoutesAreRemovedRatherThanRetainedAsAdapters() throws Exception {
        for (String deleted :
                java.util.List.of(
                        "/api/v1/admin/assets/images/19",
                        "/api/v1/projects/1/cover",
                        "/api/v1/public/profile/media/19",
                        "/api/v1/public/profile",
                        "/api/v1/admin/profile")) {
            mvc.perform(get(deleted)).andExpect(status().isNotFound());
        }
        mvc.perform(get("/api/v1/account/avatar")).andExpect(status().isMethodNotAllowed());
    }

    @RestController
    @SaCheckRole(AuthConstants.OWNER_ROLE)
    static class RoleAnnotationProbeController {
        @GetMapping("/test/security/owner-only")
        R<Void> ownerOnly() {
            return R.success(null);
        }
    }
}
