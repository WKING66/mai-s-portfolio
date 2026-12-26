package dev.amai.portfolio.agent.controller;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.dev33.satoken.SaManager;
import cn.dev33.satoken.config.SaTokenConfig;
import cn.dev33.satoken.context.SaTokenContext;
import cn.dev33.satoken.dao.SaTokenDao;
import cn.dev33.satoken.dao.SaTokenDaoDefaultImpl;
import cn.dev33.satoken.interceptor.SaInterceptor;
import cn.dev33.satoken.spring.SaTokenContextForSpringInJakartaServlet;
import cn.dev33.satoken.stp.StpInterface;
import cn.dev33.satoken.stp.StpUtil;
import com.sun.net.httpserver.HttpServer;
import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.entity.AgentSiteSettings;
import dev.amai.portfolio.agent.service.AgentSiteSettingsService;
import dev.amai.portfolio.security.SaTokenExceptionHandler;
import dev.amai.portfolio.system.api.AuthConstants;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.json.JsonCompareMode;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;
import tools.jackson.databind.json.JsonMapper;

class AgentSettingsDeleteTest {
    private static final String ADMIN = "/api/v1/admin/agent/settings/catalog/";
    private static final String INTERNAL = "/internal/v1/settings/catalog/";
    private static final String TOKEN_HEADER = "delete-test-token";
    private static final long ID = 4294967296L;

    private final AtomicReference<UpstreamRequest> observed = new AtomicReference<>();
    private final AtomicReference<UpstreamResponse> upstream = new AtomicReference<>();
    private final SaTokenConfig previousConfig = SaManager.getConfig();
    private final SaTokenDao previousDao = SaManager.getSaTokenDao();
    private final SaTokenContext previousContext = SaManager.getSaTokenContext();
    private final StpInterface previousRoles = SaManager.getStpInterface();

    private HttpServer server;
    private AgentAiClient client;
    private MockMvc mvc;

    @BeforeEach
    void arrange() throws Exception {
        SaManager.setConfig(new SaTokenConfig().setTokenName(TOKEN_HEADER));
        SaManager.setSaTokenDao(new SaTokenDaoDefaultImpl());
        SaManager.setSaTokenContext(new SaTokenContextForSpringInJakartaServlet());
        StpInterface roles = mock(StpInterface.class);
        when(roles.getRoleList("1", StpUtil.TYPE)).thenReturn(List.of(AuthConstants.OWNER_ROLE));
        when(roles.getRoleList("2", StpUtil.TYPE)).thenReturn(List.of());
        SaManager.setStpInterface(roles);

        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext(INTERNAL, exchange -> {
            try (exchange) {
                var headers = exchange.getRequestHeaders();
                observed.set(new UpstreamRequest(exchange.getRequestMethod(), exchange.getRequestURI().getPath(),
                        headers.getFirst("Authorization"), headers.getFirst("Content-Type"),
                        exchange.getRequestBody().readAllBytes().length));
                UpstreamResponse response = upstream.get();
                byte[] body = response.body().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", response.contentType());
                exchange.sendResponseHeaders(response.status(), body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        client = new AgentAiClient("http://127.0.0.1:" + server.getAddress().getPort(),
                "a-test-token", JsonMapper.builder().build());
        AgentSiteSettingsService settings = mock(AgentSiteSettingsService.class);
        when(settings.read()).thenReturn(new AgentSiteSettings(false, 1, 2, 3, 4, null));
        mvc = MockMvcBuilders.standaloneSetup(new AgentSettingsController(client, settings))
                .addInterceptors(new SaInterceptor())
                .setControllerAdvice(new SaTokenExceptionHandler()).build();
    }

    @AfterEach
    void restore() {
        RequestContextHolder.resetRequestAttributes();
        SaManager.setConfig(previousConfig);
        SaManager.setSaTokenDao(previousDao);
        SaManager.setSaTokenContext(previousContext);
        SaManager.setStpInterface(previousRoles);
        if (client != null) {
            client.close();
        }
        if (server != null) {
            server.stop(0);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"providers", "models"})
    void ownerDeletesWithoutRequestBodyAndReceivesWhitelistedReceipt(String resource) throws Exception {
        String path = resource + "/" + ID;
        upstream.set(new UpstreamResponse(200, "application/json",
                "{\"id\":" + ID + ",\"deleted\":true,\"apiKey\":\"private-value\"}"));
        mvc.perform(delete(ADMIN + path)).andExpect(status().isUnauthorized());
        mvc.perform(delete(ADMIN + path).header(TOKEN_HEADER, login("2"))).andExpect(status().isForbidden());
        assertThat(observed.get()).isNull();
        mvc.perform(delete(ADMIN + path).header(TOKEN_HEADER, login("1")))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.code").value("OK"))
                .andExpect(jsonPath("$.data.id").value(ID))
                .andExpect(jsonPath("$.data.deleted").value(true))
                .andExpect(jsonPath("$.data.featureEnabled").value(false))
                .andExpect(jsonPath("$.data.apiKey").doesNotExist());
        assertThat(observed.get()).isEqualTo(new UpstreamRequest("DELETE", INTERNAL + path,
                "Bearer a-test-token", null, 0));
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', value = {
            "models | MODEL_IN_ROUTE | ,\"routeTypes\":[1,4,\"2\",1] | AI_SETTINGS_MODEL_IN_ROUTE | 该模型正在被执行链引用（对话回答），请先从执行链移出后再删除。 | [\"CHAT_REPLY\"]",
            "models | MODEL_IN_ROUTE | ,\"routeTypes\":[2] | AI_SETTINGS_MODEL_IN_ROUTE | 该模型正在被执行链引用（向量检索），请先从执行链移出后再删除。 | [\"EMBEDDING\"]",
            "models | MODEL_IN_ROUTE | ,\"routeTypes\":[1,2] | AI_SETTINGS_MODEL_IN_ROUTE | 该模型正在被执行链引用（对话回答、向量检索），请先从执行链移出后再删除。 | [\"CHAT_REPLY\",\"EMBEDDING\"]",
            "providers | PROVIDER_HAS_MODELS | ,\"modelCount\":3 | AI_SETTINGS_PROVIDER_HAS_MODELS | 该供应商下仍有 3 个模型配置，请先删除其下全部模型后再删除供应商。 | []",
            "providers | PROVIDER_HAS_MODELS | ,\"modelCount\":\"private-value\" | AI_SETTINGS_PROVIDER_HAS_MODELS | 该供应商下仍有模型配置，请先删除其下全部模型后再删除供应商。 | []",
            "providers | MODEL_IN_ROUTE | ,\"routeTypes\":[1] | AI_SETTINGS_CONFLICT | 配置冲突，请重新读取并核对后再试。 | []",
            "models | PROVIDER_HAS_MODELS | ,\"modelCount\":3 | AI_SETTINGS_CONFLICT | 配置冲突，请重新读取并核对后再试。 | []",
            "models | OTHER | ,\"routeTypes\":[1] | AI_SETTINGS_CONFLICT | 配置冲突，请重新读取并核对后再试。 | []"
    })
    void conflictsUseOnlyKnownCodesAndMetadata(String resource, String code, String metadata,
            String publicCode, String message, String details) throws Exception {
        upstream.set(new UpstreamResponse(409, "application/json",
                "{\"code\":\"" + code + "\",\"message\":\"private-value\"" + metadata + "}"));
        mvc.perform(delete(ADMIN + resource + "/" + ID).header(TOKEN_HEADER, login("1")))
                .andExpect(status().isConflict()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().json("{\"code\":\"" + publicCode + "\",\"message\":\"" + message
                        + "\",\"data\":null,\"details\":" + details + "}"));
    }

    @ParameterizedTest
    @CsvSource({
            "409, AI_SETTINGS_CONFLICT",
            "404, AI_SETTINGS_NOT_FOUND",
            "503, AI_SETTINGS_UNAVAILABLE"
    })
    void malformedOrUnavailableUpstreamIsSanitized(int statusCode, String code) throws Exception {
        upstream.set(new UpstreamResponse(statusCode, "application/json", "<private-value>"));
        mvc.perform(delete(ADMIN + "models/" + ID).header(TOKEN_HEADER, login("1")))
                .andExpect(status().is(statusCode)).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.code").value(code))
                .andExpect(content().string(org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("private-value"))));
    }

    @ParameterizedTest
    @CsvSource({"1, true", "0, false"})
    void invalidDeletionReceiptIsUnavailable(long idOffset, boolean deleted) throws Exception {
        upstream.set(new UpstreamResponse(200, "application/json",
                "{\"id\":" + (ID + idOffset) + ",\"deleted\":" + deleted + ",\"debug\":\"private-value\"}"));
        mvc.perform(delete(ADMIN + "models/" + ID).header(TOKEN_HEADER, login("1")))
                .andExpect(status().isServiceUnavailable()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.code").value("AI_SETTINGS_UNAVAILABLE"))
                .andExpect(jsonPath("$.data").isEmpty())
                .andExpect(content().string(org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("private-value"))));
    }

    @ParameterizedTest
    @CsvSource({"providers", "models"})
    void invalidDeletionUsesDeletionMessage(String resource) throws Exception {
        upstream.set(new UpstreamResponse(422, "application/json", "{\"detail\":\"private-value\"}"));
        mvc.perform(delete(ADMIN + resource + "/0").header(TOKEN_HEADER, login("1")))
                .andExpect(status().isUnprocessableEntity()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().json("""
                        {"code":"AI_SETTINGS_INVALID","message":"无法删除，请检查要删除的配置编号。","data":null,"details":[]}
                        """, JsonCompareMode.STRICT));
    }

    @Test
    void nonJsonConflictIsSanitized() throws Exception {
        upstream.set(new UpstreamResponse(409, "text/html",
                "<p>MODEL_IN_ROUTE private-value</p>"));
        mvc.perform(delete(ADMIN + "models/" + ID).header(TOKEN_HEADER, login("1")))
                .andExpect(status().isConflict()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().json("""
                        {"code":"AI_SETTINGS_CONFLICT","message":"配置冲突，请重新读取并核对后再试。","data":null,"details":[]}
                        """, JsonCompareMode.STRICT));
    }

    private String login(String id) {
        RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(
                new MockHttpServletRequest(), new MockHttpServletResponse()));
        try {
            StpUtil.login(id);
            return StpUtil.getTokenValue();
        } finally {
            RequestContextHolder.resetRequestAttributes();
        }
    }

    private record UpstreamRequest(String method, String path, String authorization, String contentType, int bytes) {}

    private record UpstreamResponse(int status, String contentType, String body) {}
}
