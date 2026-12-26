package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.system.api.AuthConstants;

import java.util.List;
import org.junit.jupiter.api.Test;
import dev.amai.portfolio.agent.mapper.AgentSiteSettingsMapper;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.core.env.Environment;
import org.springframework.http.MediaType;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

@SpringBootTest(
        properties = {
            "spring.datasource.druid.url=jdbc:postgresql://127.0.0.1:65535/unused",
            "spring.datasource.druid.username=unused",
            "spring.datasource.druid.password=unused",
            "spring.datasource.druid.initial-size=0",
            "spring.flyway.enabled=false",
            "springdoc.api-docs.enabled=true",
            "portfolio.bootstrap.enabled=false",
            "portfolio.media.storage=local"
        })
@AutoConfigureMockMvc
@MockitoBean(types = {AgentSiteSettingsMapper.class, AgentTurnMapper.class, AgentProtectionService.class})
@ActiveProfiles("dev")
class OpenApiContractTest extends AuthKeyTestSupport {
    @org.springframework.test.context.bean.override.mockito.MockitoBean
    private org.redisson.api.RedissonClient redisson;

    @Autowired MockMvc mvc;
    @Autowired JsonMapper json;
    @Autowired Environment environment;

    @Test
    void documentsDeterministicProtectionContracts() throws Exception {
        JsonNode spec = readSpec("/v3/api-docs");
        JsonNode schemas = spec.at("/components/schemas");
        assertThat(schemas.at("/AgentStatus/properties/offlineText/type").asText()).isEqualTo("string");
        for (String schema : List.of("AgentExecutionSnapshot", "TurnView")) {
            assertThat(schemas.path(schema).at("/properties/responseKind/enum").values())
                    .extracting(JsonNode::stringValue)
                    .containsExactly("MODEL", "BLOCKLIST", "FAQ");
            assertThat(schemas.path(schema).path("required").values())
                    .extracting(JsonNode::stringValue)
                    .doesNotContain("responseKind");
        }
        assertThat(schemas.at("/TurnView/properties/errorCode/type").values())
                .extracting(JsonNode::stringValue).containsExactlyInAnyOrder("string", "null");
        JsonNode paths = spec.path("paths");
        String base = "/api/v1/admin/agent/settings/protection";
        for (String collection : List.of("/blocks", "/templates")) {
            JsonNode index = paths.path(base + collection);
            JsonNode item = paths.path(base + collection + "/{id}");
            assertThat(index.propertyNames()).contains("get", "post");
            assertThat(item.propertyNames()).contains("get", "put", "delete");
            assertThat(index.at("/get/security/0").has("userSession")).isTrue();
            assertThat(item.at("/put/security/0").has("userSession")).isTrue();
            assertThat(item.at("/put/parameters").values())
                    .anySatisfy(parameter -> assertThat(resolveParameter(spec, parameter).path("name").asText())
                            .isEqualTo(AuthConstants.CSRF_HEADER_NAME));
        }
        assertThat(paths.propertyNames()).doesNotContain(base + "/import", base + "/export");
        JsonNode submit = paths.path("/api/agent/v1/conversations/{id}/turns").at("/post/responses/503");
        assertThat(submit.path("description").asText()).contains("AGENT_OFFLINE", "MODEL_UNAVAILABLE", "AGENT_UNAVAILABLE");
    }

    @Test
    void documentsOptionalPublicProgressInAgentExecutionSnapshot() throws Exception {
        byte[] body = mvc.perform(get("/v3/api-docs"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        JsonNode schemas = json.readTree(body).at("/components/schemas");
        JsonNode snapshots = schemas.path("AgentExecutionSnapshot");
        assertThat(snapshots.at("/properties/publicProgress/$ref").asText())
                .isEqualTo("#/components/schemas/AgentPublicProgress");
        assertThat(snapshots.path("required").values())
                .extracting(JsonNode::stringValue)
                .doesNotContain("publicProgress");
        JsonNode progressSchema = schemas.path("AgentPublicProgress");
        assertThat(progressSchema.path("required").values())
                .extracting(JsonNode::stringValue)
                .containsExactlyInAnyOrder("kind", "label");
        JsonNode progress = progressSchema.path("properties");
        assertThat(progress.path("kind").path("enum").values())
                .extracting(JsonNode::stringValue)
                .containsExactly("queued", "thinking", "tool");
        assertThat(progress.path("label").path("minLength").asInt()).isEqualTo(2);
        assertThat(progress.path("label").path("maxLength").asInt()).isEqualTo(24);
    }

    @Test
    void documentsPublicBlogMetadataListAndItsOptionalSlugFilter() throws Exception {
        JsonNode spec = readSpec("/v3/api-docs");
        JsonNode operation = spec.path("paths").path("/api/v1/blogs/meta").path("get");
        assertThat(operation.has("security")).isFalse();
        assertThat(operation.path("parameters").values()).singleElement().satisfies(parameter -> {
            assertThat(parameter.path("name").asText()).isEqualTo("slugs");
            assertThat(parameter.path("in").asText()).isEqualTo("query");
            assertThat(parameter.path("required").asBoolean()).isFalse();
            assertThat(parameter.at("/schema/type").asText()).isEqualTo("array");
            assertThat(parameter.at("/schema/maxItems").asInt()).isEqualTo(50);
        });
        String responseSchema = responseRef(operation, "200");
        assertThat(responseSchema).startsWith("#/components/schemas/");
        assertThat(responseRef(operation, "422")).isEqualTo("#/components/schemas/R");
        assertThat(spec.at(responseSchema.substring(1) + "/properties/data/items/$ref").asText())
                .isEqualTo("#/components/schemas/BlogMetaVo");
        assertThat(spec.at("/components/schemas/BlogMetaVo/properties").propertyNames())
                .containsExactlyInAnyOrder("id", "slug", "title", "publishedAt");
    }

    @Test
    void documentsOwnerKnowledgeOperationsAndBlogIndexOptions() throws Exception {
        byte[] body = mvc.perform(get("/v3/api-docs"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        JsonNode spec = json.readTree(body);
        JsonNode paths = spec.path("paths");
        String prefix = "/api/v1/admin/knowledge";
        for (String route : List.of("/overview", "/documents", "/documents/{id}", "/vector-space",
                "/sync/failed-cleanups")) {
            assertThat(paths.path(prefix + route).at("/get/security/0").has("userSession")).isTrue();
        }
        assertThat(paths.path(prefix + "/documents").at("/get/parameters").values())
                .filteredOn(parameter -> parameter.path("name").asText().equals("publishStatus"))
                .singleElement()
                .satisfies(parameter -> {
                    assertThat(parameter.path("in").asText()).isEqualTo("query");
                    assertThat(parameter.path("required").asBoolean(false)).isFalse();
                    assertThat(parameter.at("/schema/enum").values())
                            .extracting(JsonNode::stringValue)
                            .containsExactlyInAnyOrder("UNPUBLISHED", "PUBLISHED", "OFFLINE");
                });
        JsonNode visibility = paths.path(prefix + "/documents/{id}/visibility").path("patch");
        assertThat(visibility.at("/security/0").has("userSession")).isTrue();
        assertThat(visibility.path("parameters").toString()).contains(AuthConstants.OPENAPI_CSRF_PARAMETER_REF);
        JsonNode schemas = spec.at("/components/schemas");
        assertThat(schemas.at("/VisibilityRequest/properties/visibilityLevel/enum").toString())
                .isEqualTo("[\"L1\",\"L2\",\"L3\"]");
        assertThat(schemas.at("/ReconcileRequest/additionalProperties").toString()).isEqualTo("false");
        assertThat(schemas.at("/BackfillRequest/additionalProperties").toString()).isEqualTo("false");
        assertThat(schemas.at("/FailedCleanup/properties").has("sourceDeleted")).isTrue();
        assertThat(schemas.at("/DocumentIndex/properties/hasDraft/type").asText()).isEqualTo("boolean");
        assertThat(schemas.at("/DocumentIndex/properties/hasPublished/type").asText()).isEqualTo("boolean");
        JsonNode properties = spec.at("/components/schemas/BlogPropertiesRequest/properties");
        assertThat(properties.has("visibilityLevel")).isTrue();
        assertThat(properties.has("aiIndexEnabled")).isTrue();
        // 离峰调度已移除，博客属性不再暴露构建时机选项。
        assertThat(properties.has("indexBuildMode")).isFalse();
        assertThat(properties.has("purgeVectorPayload")).isTrue();
    }

    @Test
    void exposesKnife4jUiWithTheExistingOpenApiSource() throws Exception {
        mvc.perform(get("/doc.html"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.TEXT_HTML));
        mvc.perform(get("/v3/api-docs/swagger-config"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.url").value("/v3/api-docs"));
    }

    @Test
    void exposesSwaggerUiInTheLocalDevProfile() throws Exception {
        mvc.perform(get("/swagger-ui.html")).andExpect(status().is3xxRedirection());
    }

    @Test
    void documentsCurrentOperationsAndTheirSecurityBoundary() throws Exception {
        byte[] body =
                mvc.perform(get("/v3/api-docs"))
                        .andExpect(status().isOk())
                        .andReturn()
                        .getResponse()
                        .getContentAsByteArray();
        JsonNode spec = json.readTree(body);
        JsonNode scheme = spec.path("components").path("securitySchemes").path("userSession");
        assertThat(scheme.path("type").asText()).isEqualTo("apiKey");
        assertThat(scheme.path("in").asText()).isEqualTo("cookie");
        assertThat(scheme.path("name").asText()).isEqualTo(AuthConstants.SESSION_COOKIE_NAME);
        assertThat(scheme.path("name").asText())
                .isEqualTo(environment.getRequiredProperty("sa-token.token-name"));

        JsonNode session = spec.path("paths").path(AuthConstants.AUTH_SESSION_PATH);
        JsonNode registration = spec.path("paths").path("/api/v1/auth/register").path("post");
        assertThat(registration.isMissingNode()).isFalse();
        assertThat(registration.path("security").isMissingNode()).isTrue();
        assertThat(registration.path("responses").has("400")).isTrue();
        assertThat(registration.path("responses").has("409")).isTrue();
        assertThat(registration.path("responses").has("422")).isTrue();
        assertThat(registration.path("responses").has("429")).isTrue();
        JsonNode registrationError = registration.path("responses").path("400");
        String errorRef = registrationError.path("content").path("application/json")
                .path("schema").path("$ref").asText();
        assertThat(errorRef).isEqualTo("#/components/schemas/R");
        assertThat(spec.at(errorRef.substring(1)).path("properties").has("code")).isTrue();
        assertThat(spec.at(errorRef.substring(1)).path("properties").has("details")).isTrue();
        assertThat(registrationError.path("description").asText())
                .isEqualTo("必填字段缺失、请求体或密文格式无效");

        assertThat(spec.path("paths").has("/api/v1/auth/session/register")).isFalse();
        assertThat(spec.path("paths").has("/api/v1/admin/session")).isFalse();
        assertThat(spec.path("paths").has(AuthConstants.AUTH_SESSION_PATH + "/challenge"))
                .isFalse();
        JsonNode profileOperations = spec.path("paths").path("/api/v1/profile");
        JsonNode profile = profileOperations.path("get");
        assertThat(session.path("get").path("responses").has("200")).isTrue();
        assertThat(session.path("get").path("responses").has("403")).isTrue();
        assertThat(session.path("post").path("responses").has("401")).isTrue();
        assertThat(session.path("post").path("responses").has("400")).isTrue();
        assertThat(session.path("delete").path("responses").has("401")).isTrue();
        assertThat(session.path("delete").path("responses").has("403")).isTrue();
        assertThat(profile.path("responses").has("200")).isTrue();
        assertThat(profileOperations.path("patch").path("responses").has("409")).isTrue();
        assertThat(profileOperations.path("patch").path("responses").has("422")).isTrue();
        assertThat(profileOperations.path("patch").path("security").get(0).has("userSession"))
                .isTrue();
        assertThat(resolveParameter(spec, profileOperations.path("patch").path("parameters").get(0)).path("name").asText())
                .isEqualTo(AuthConstants.CSRF_HEADER_NAME);
        assertThat(
                        profileOperations
                                .path("patch")
                                .path("requestBody")
                                .path("content")
                                .path("application/json")
                                .path("schema")
                                .isMissingNode())
                .isFalse();
        assertThat(
                        session.path("post")
                                .path("requestBody")
                                .path("content")
                                .path("application/json")
                                .path("schema")
                                .isMissingNode())
                .isFalse();
        assertThat(
                        session.path("get")
                                .path("responses")
                                .path("200")
                                .path("content")
                                .path("application/json")
                                .path("schema")
                                .isMissingNode())
                .isFalse();
        assertThat(
                        profile.path("responses")
                                .path("200")
                                .path("content")
                                .path("application/json")
                                .path("schema")
                                .isMissingNode())
                .isFalse();
        assertThat(
                        session.path("delete")
                                .path("responses")
                                .path("403")
                                .path("content")
                                .path("application/json")
                                .path("schema")
                                .isMissingNode())
                .isFalse();

        // 登录/会话查询和公开资料不要求 Cookie；登出只要求用户会话，不要求 OWNER。
        assertThat(spec.path("security").isMissingNode()).isTrue();
        assertThat(session.path("get").path("security").isMissingNode()).isTrue();
        assertThat(session.path("post").path("security").isMissingNode()).isTrue();
        assertThat(profile.path("security").isMissingNode()).isTrue();
        assertThat(session.path("delete").path("security").get(0).has("userSession")).isTrue();
        JsonNode csrfHeader = resolveParameter(spec, session.path("delete").path("parameters").get(0));
        assertThat(csrfHeader.path("name").asText()).isEqualTo(AuthConstants.CSRF_HEADER_NAME);
        assertThat(csrfHeader.path("required").asBoolean()).isTrue();

        JsonNode loginRequest = spec.path("components").path("schemas").path("LoginRequest");
        assertThat(loginRequest.path("properties").size()).isEqualTo(2);
        assertThat(loginRequest.path("properties").has("challengeId")).isFalse();
        assertThat(loginRequest.path("properties").has("password")).isFalse();
        assertThat(
                        loginRequest
                                .path("properties")
                                .path("encryptedPassword")
                                .path("writeOnly")
                                .asBoolean())
                .isTrue();
        assertThat(spec.path("components").path("schemas").has("SessionVo")).isTrue();
        assertThat(spec.path("components").path("schemas").has("SiteProfileVo")).isTrue();
        assertThat(
                        spec.path("components")
                                .path("schemas")
                                .path("RSessionVo")
                                .path("properties")
                                .path("data")
                                .path("$ref")
                                .asText())
                .isEqualTo("#/components/schemas/SessionVo");
        assertThat(
                        spec.path("components")
                                .path("schemas")
                                .path("RSiteProfileVo")
                                .path("properties")
                                .path("data")
                                .path("$ref")
                                .asText())
                .isEqualTo("#/components/schemas/SiteProfileVo");
        for (String removed :
                java.util.List.of(
                        "/api/v1/admin/profile",
                        "/api/v1/public/profile",
                        "/api/v1/admin/projects",
                        "/api/v1/admin/tags",
                        "/api/v1/admin/assets/images",
                        "/api/v1/public/profile/media/{id}",
                        "/api/v1/projects/{id}/cover")) {
            assertThat(spec.path("paths").has(removed)).as(removed).isFalse();
        }
        assertThat(spec.path("paths").path("/api/v1/assets").has("post")).isTrue();
        assertThat(spec.path("paths").path("/api/v1/account/avatar").has("put")).isTrue();
        assertThat(spec.path("paths").path("/api/v1/account/avatar").has("get")).isFalse();
        assertThat(spec.path("paths").path("/api/v1/account/avatar").has("post")).isFalse();
    }

    @Test
    void documentsUnifiedBlogAndAuthenticatedExport() throws Exception {
        JsonNode spec =
                json.readTree(
                        mvc.perform(get("/v3/api-docs"))
                                .andExpect(status().isOk())
                                .andReturn()
                                .getResponse()
                                .getContentAsByteArray());
        var paths = spec.path("paths");
        for (String path :
                java.util.List.of(
                        "/api/v1/blogs",
                        "/api/v1/blogs/{id}",
                        "/api/v1/blogs/by-slug/{slug}",
                        "/api/v1/blogs/imports",
                        "/api/v1/blogs/{id}/publish",
                        "/api/v1/blogs/{id}/unpublish",
                        "/api/v1/blogs/{id}/export")) assertThat(paths.has(path)).as(path).isTrue();
        assertThat(
                        paths.path("/api/v1/blogs/{id}/export")
                                .path("get")
                                .path("security")
                                .get(0)
                                .has("userSession"))
                .isTrue();
        assertThat(
                        paths.path("/api/v1/blogs/by-slug/{slug}")
                                .path("get")
                                .path("security")
                                .isMissingNode())
                .isTrue();
        assertThat(resolveParameter(spec, paths.path("/api/v1/blogs").path("post")
                        .path("parameters").get(0)).path("name").asText())
                .isEqualTo(AuthConstants.CSRF_HEADER_NAME);
        var schemas = spec.path("components").path("schemas");
        var article = schemas.path("PublicBlogVo").path("properties");
        assertThat(article.has("hasResources")).isTrue();
        assertThat(article.has("resources")).isFalse();
        for (String request : java.util.List.of("BlogRequest", "BlogContentRequest")) {
            assertThat(schemas.path(request).path("properties").has("resourceBindings")).isTrue();
        }
        assertThat(paths.has("/api/v1/blogs/{id}/images/{assetId}")).isFalse();
    }

    @Test
    void scopesGroupedKnowledgeOperationsAndIncludesThemInTheDefaultDocument() throws Exception {
        JsonNode defaultSpec = readSpec("/v3/api-docs");
        JsonNode publicSpec = readSpec("/v3/api-docs/public");
        JsonNode publicPaths = publicSpec.path("paths");
        assertThat(publicPaths.propertyNames()).noneMatch(path -> path.startsWith("/internal/"));
        assertThat(publicPaths.has("/api/v1/profile")).isTrue();
        assertThat(publicSpec.path("components").path("schemas").has("ClaimInput")).isFalse();
        assertThat(publicSpec.path("components").path("securitySchemes").has("knowledgeBearer")).isFalse();

        JsonNode internalSpec = readSpec("/v3/api-docs/internal");
        JsonNode internalPaths = internalSpec.path("paths");
        String prefix = "/internal/v1/knowledge";
        assertThat(defaultSpec.path("paths").propertyNames())
                .containsAll(publicPaths.propertyNames())
                .containsAll(internalPaths.propertyNames());
        assertThat(defaultSpec.at("/components/securitySchemes/knowledgeBearer/scheme").asText())
                .isEqualTo("bearer");
        assertThat(internalPaths.propertyNames()).containsExactlyInAnyOrder(
                prefix + "/sync/claims",
                prefix + "/sync/claims/{queueId}/projection",
                prefix + "/sync/claims/{queueId}/renew",
                prefix + "/sync/claims/{queueId}/complete",
                prefix + "/sync/claims/{queueId}/fail",
                prefix + "/auth/validate",
                prefix + "/sync/retry",
                prefix + "/sync/backfill",
                prefix + "/sync/reconcile",
                prefix + "/site-catalog",
                prefix + "/rebuild/sources",
                prefix + "/rebuild/sources/{sourceId}");
        JsonNode knowledgeBearerScheme = internalSpec.path("components").path("securitySchemes").path("knowledgeBearer");
        assertThat(knowledgeBearerScheme.path("scheme").asText()).isEqualTo("bearer");
        JsonNode claimOperation = internalPaths.path(prefix + "/sync/claims").path("post");
        assertThat(claimOperation.path("security").get(0).has("knowledgeBearer")).isTrue();
        assertThat(responseRef(claimOperation, "200")).isEqualTo("#/components/schemas/RClaims");
        assertThat(internalSpec.at("/components/schemas/RClaims/properties/data/$ref").asText())
                .isEqualTo("#/components/schemas/Claims");
        assertThat(internalSpec.at("/components/schemas/ClaimInput/properties/sourceTypes/description").asText())
                .contains("文档");
        for (String code : List.of("400", "401", "500", "503")) {
            assertThat(responseRef(claimOperation, code)).as(code).isEqualTo("#/components/schemas/R");
        }
        JsonNode projectionOperation = internalPaths.path(prefix + "/sync/claims/{queueId}/projection").path("get");
        assertThat(responseRef(projectionOperation, "409")).isEqualTo("#/components/schemas/R");
        assertThat(responseRef(internalPaths.path(prefix + "/sync/retry").path("post"), "404"))
                .isEqualTo("#/components/schemas/R");
        JsonNode catalogOperation = internalPaths.path(prefix + "/site-catalog").path("get");
        assertThat(responseRef(catalogOperation, "200")).isEqualTo("#/components/schemas/RCatalog");
        JsonNode catalogBlogProperties = internalSpec.at("/components/schemas/BlogEntry/properties");
        assertThat(catalogBlogProperties.at("/slug/type").asText()).isEqualTo("string");
        assertThat(catalogBlogProperties.at("/summary/type").asText()).isEqualTo("string");
        // 公开目录拒绝浏览器直连，403 与 401 都必须出现在契约里。
        assertThat(responseRef(catalogOperation, "403")).isEqualTo("#/components/schemas/R");
        JsonNode rebuildProjection = internalPaths.path(prefix + "/rebuild/sources/{sourceId}").path("get");
        assertThat(rebuildProjection.path("security").get(0).has("knowledgeBearer")).isTrue();
        assertThat(responseRef(rebuildProjection, "409")).isEqualTo("#/components/schemas/R");
    }

    private JsonNode readSpec(String path) throws Exception {
        return json.readTree(mvc.perform(get(path))
                .andExpect(status().isOk())
                .andReturn()
                .getResponse()
                .getContentAsByteArray());
    }

    private String responseRef(JsonNode operation, String code) {
        return operation.path("responses").path(code)
                .at("/content/application~1json/schema/$ref")
                .asText();
    }

    private JsonNode resolveParameter(JsonNode spec, JsonNode parameter) {
        String reference = parameter.path("$ref").asText();
        return reference.isEmpty() ? parameter : spec.at(reference.substring(1));
    }
}
