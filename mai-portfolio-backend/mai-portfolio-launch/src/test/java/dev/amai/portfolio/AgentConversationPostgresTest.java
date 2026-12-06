package dev.amai.portfolio;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.API_PATH;
import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.junit.jupiter.api.Assertions.assertTimeout;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import jakarta.servlet.http.Cookie;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.client.RestClientException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** 使用迁移后的隔离 PostgreSQL 和 Redis 验证会话 API，仅替换上游 AI 调用。 */
@SpringBootTest(properties = {
    "spring.autoconfigure.exclude=",
    "portfolio.test.in-memory-redis=false",
    "portfolio.bootstrap.initial-password=local-integration-test-only",
    "site-guide.ai-server-token=local-mcp-integration-test-only"
})
@AutoConfigureMockMvc
@ActiveProfiles("dev")
@EnabledIfEnvironmentVariable(named = "AGENT_TEST_DB_URL", matches = "jdbc:postgresql:.+")
@EnabledIfEnvironmentVariable(named = "AGENT_TEST_REDIS_PORT", matches = "\\d+")
class AgentConversationPostgresTest extends AuthKeyTestSupport {
    private static final String CONVERSATIONS = API_PATH + "/conversations";
    private static final String VISITOR_COOKIE = "portfolio_agent_visitor";
    private static final String REDIS_PREFIX = "mai-portfolio:agent-it:" + UUID.randomUUID();
    private static final String MCP_PATH = "/internal/v1/mcp";
    private static final String MCP_TOKEN = "Bearer local-mcp-integration-test-only";

    @Autowired
    private MockMvc mvc;

    @Autowired
    private JdbcTemplate jdbc;

    @Autowired
    private JsonMapper jsonMapper;

    @MockitoBean
    private AgentAiClient agentAiClient;

    @DynamicPropertySource
    static void isolatedDependencies(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.druid.url", () -> System.getenv("AGENT_TEST_DB_URL"));
        registry.add("spring.datasource.druid.password", () -> System.getenv("AGENT_TEST_DB_PASSWORD"));
        registry.add("spring.data.redis.host", () -> "127.0.0.1");
        registry.add("spring.data.redis.port", () -> System.getenv("AGENT_TEST_REDIS_PORT"));
        registry.add("spring.data.redis.password", () -> System.getenv("AGENT_TEST_REDIS_PASSWORD"));
        registry.add("portfolio.redis.key-prefix", () -> REDIS_PREFIX);
    }

    @BeforeEach
    void enableAgent() {
        jdbc.update("UPDATE site_config SET agent_enabled = true");
        when(agentAiClient.byRequest(any(), any(), any())).thenThrow(new RestClientException("Unavailable"));
        when(agentAiClient.findExecution(any(), any())).thenAnswer(invocation ->
                new AgentExecutionSnapshot(null, invocation.getArgument(0), "running", "", List.of(), null));
        when(agentAiClient.json(any())).thenAnswer(invocation ->
                jsonMapper.writeValueAsString(invocation.<Object>getArgument(0)));
    }

    @Test
    void expiredUnboundTurnAllowsAnotherRequestWhileUpstreamLookupIsUnavailable() throws Exception {
        Conversation conversation = createConversation();
        String expired = UUID.randomUUID().toString();
        when(agentAiClient.submit(any(), any())).thenThrow(new RestClientException("Unavailable"));
        mvc.perform(asyncDispatch(submit(conversation, expired))).andExpect(status().isServiceUnavailable());
        assertThat(jdbc.queryForObject("""
                SELECT extract(epoch FROM accept_before - quota_at) FROM agent_turn WHERE request_id = ?
                """, Double.class, expired)).isEqualTo(8.0);
        expire(expired);

        doReturn(new AgentAiClient.Accepted(conversation.id(), "accepted"))
                .when(agentAiClient).submit(any(), any());
        assertAccepted(conversation, UUID.randomUUID().toString());
        assertThat(jdbc.queryForMap("SELECT status, usage_status FROM agent_turn WHERE request_id = ?", expired))
                .containsEntry("status", 4)
                .containsEntry("usage_status", 3);
    }

    @Test
    void clearReleasesExpiredUnboundTurn() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        when(agentAiClient.submit(any(), any())).thenThrow(new RestClientException("Unavailable"));
        mvc.perform(asyncDispatch(submit(conversation, requestId))).andExpect(status().isServiceUnavailable());
        expire(requestId);

        mvc.perform(post(CONVERSATIONS + "/{id}/clear", conversation.id())
                        .cookie(conversation.cookie()).header("Sec-Fetch-Site", "same-origin"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.turns").isEmpty());
        assertThat(jdbc.queryForMap(
                "SELECT status, is_deleted FROM agent_turn WHERE request_id = ?", requestId))
                .containsEntry("status", 4)
                .containsEntry("is_deleted", true);
    }

    @Test
    void cancelBeforeReceiptAllowsImmediateResend() throws Exception {
        Conversation conversation = createConversation();
        Conversation other = createConversation();
        String first = UUID.randomUUID().toString();
        CountDownLatch submitted = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        when(agentAiClient.submit(any(), any())).thenAnswer(invocation -> {
            AgentAiClient.Submission submission = invocation.getArgument(0);
            if (!first.equals(submission.requestId())) {
                return new AgentAiClient.Accepted(other.id(), "accepted");
            }
            submitted.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            return new AgentAiClient.Accepted(conversation.id(), "accepted");
        });

        MvcResult sending = submit(conversation, first);
        try {
            assertThat(submitted.await(3, TimeUnit.SECONDS)).isTrue();
            mvc.perform(post(CONVERSATIONS + "/{id}/turns/{requestId}/cancel", conversation.id(), first)
                            .cookie(conversation.cookie()).header("Sec-Fetch-Site", "cross-site"))
                    .andExpect(status().isForbidden());
            mvc.perform(post(CONVERSATIONS + "/{id}/turns/{requestId}/cancel", conversation.id(), first)
                            .cookie(other.cookie()).header("Sec-Fetch-Site", "same-origin"))
                    .andExpect(status().isNotFound());
            cancel(other, first, "not_found");
            assertTimeout(Duration.ofSeconds(1), () -> {
                cancel(conversation, first, "interrupted");
                assertAccepted(conversation, UUID.randomUUID().toString());
            });
        } finally {
            release.countDown();
        }
        mvc.perform(asyncDispatch(sending)).andExpect(status().isOk());
        verify(agentAiClient).stop(eq(conversation.id()), any(Duration.class));
        cancel(conversation, first, "interrupted");
        assertThat(jdbc.queryForMap(
                "SELECT execution_id, usage_status FROM agent_turn WHERE request_id = ?", first))
                .containsEntry("execution_id", null)
                .containsEntry("usage_status", 3);
    }

    @ParameterizedTest
    @ValueSource(strings = {"completed", "failed", "interrupted"})
    void boundCancelPersistsTerminalAnswerAndSourcesInHistory(String terminal) throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        String executionId = conversation.id();
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(executionId, "accepted"));
        assertAccepted(conversation, requestId);
        when(agentAiClient.stop(executionId)).thenReturn(new AgentExecutionSnapshot(
                requestId, executionId, terminal, "部分回答 [1]", List.of("used-source"), null));

        cancel(conversation, requestId, terminal);
        cancel(conversation, requestId, terminal);
        verify(agentAiClient).stop(executionId);
        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.turns[0].status").value(terminal))
                .andExpect(jsonPath("$.data.turns[0].text").value("部分回答 [1]"))
                .andExpect(jsonPath("$.data.turns[0].sources[0]").value("used-source"));
    }

    @Test
    void boundCancelCanBeRetriedWhenUpstreamStopIsUnconfirmed() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        String executionId = conversation.id();
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(executionId, "accepted"));
        assertAccepted(conversation, requestId);
        when(agentAiClient.stop(executionId))
                .thenThrow(new RestClientException("Unavailable"))
                .thenReturn(new AgentExecutionSnapshot(
                        requestId, executionId, "interrupted", "", List.of(), null));

        cancel(conversation, requestId, "accepted");
        cancel(conversation, requestId, "interrupted");
    }

    @Test
    void executionProgressSurvivesReconnectAndIsOmittedAfterTerminal() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        String executionId = conversation.id();
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(executionId, "accepted"));
        assertAccepted(conversation, requestId);

        String activeSnapshot = """
                {"requestId":"%s","executionId":"%s","status":"running","text":"",
                 "publicProgress":{"kind":"tool","label":"正在检索站内文章"}}
                """.formatted(requestId, executionId);
        String executionPath = API_PATH + "/executions/" + executionId;
        String progress = """
                {"kind":"tool","label":"正在检索站内文章","reasoning":"private fixture"}
                """;
        try (AgentAiClient wireClient = new AgentAiClient("http://localhost", "", jsonMapper)) {
            when(agentAiClient.get(executionId)).thenReturn(wireClient.snapshot(activeSnapshot));
            when(agentAiClient.snapshot(activeSnapshot)).thenReturn(wireClient.snapshot(activeSnapshot));
            when(agentAiClient.publicProgress(progress)).thenReturn(wireClient.publicProgress(progress));
            doAnswer(invocation -> {
                BiConsumer<String, String> receive = invocation.getArgument(1);
                receive.accept("snapshot", activeSnapshot);
                receive.accept("progress", progress);
                return null;
            }).when(agentAiClient).events(eq(executionId), any(), any());

            mvc.perform(get(executionPath).cookie(conversation.cookie()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.publicProgress.kind").value("tool"))
                    .andExpect(jsonPath("$.data.publicProgress.label").value("正在检索站内文章"));
            MvcResult reconnected = mvc.perform(get(executionPath + "/events").cookie(conversation.cookie()))
                    .andExpect(request().asyncStarted()).andReturn();
            String events = mvc.perform(asyncDispatch(reconnected))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
            assertThat(events)
                    .contains("event: snapshot\n", "\"publicProgress\":{\"kind\":\"tool\",\"label\":\"正在检索站内文章\"}")
                    .contains("event: progress\ndata: {\"kind\":\"tool\",\"label\":\"正在检索站内文章\"}\n\n")
                    .doesNotContain("private fixture");

            when(agentAiClient.get(executionId)).thenReturn(wireClient.snapshot(
                    activeSnapshot.replace("running", "completed").replace("\"text\":\"\"", "\"text\":\"回答\"")));
            mvc.perform(get(executionPath).cookie(conversation.cookie()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.status").value("completed"))
                    .andExpect(jsonPath("$.data.publicProgress").doesNotExist());
        }
    }

    @Test
    void quoteUsesSeparateBudgetAndRoundTripsMultilineHistory() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        String question = "问".repeat(300);
        String quote = "第一行\r\n\r\n> 原始标记\r尾行\n";
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(conversation.id(), "accepted"));

        MvcResult sending = mvc.perform(submission(conversation, Map.of(
                        "requestId", requestId, "question", question, "quote", quote,
                        "source", Map.of("type", "blog", "title", "公开标题 / slug: hidden-title-part",
                                "slug", "/internal/blog/private-slug"))))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(asyncDispatch(sending)).andExpect(status().isOk());
        ArgumentCaptor<AgentAiClient.Submission> forwarded = ArgumentCaptor.forClass(AgentAiClient.Submission.class);
        verify(agentAiClient).submit(forwarded.capture(), any());
        assertThat(forwarded.getValue().question()).isEqualTo(question);
        assertThat(forwarded.getValue().quote()).isEqualTo("第一行\n\n> 原始标记\n尾行\n");
        assertThat(forwarded.getValue().source().type()).isEqualTo("blog");

        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.title").value("问".repeat(25)))
                .andExpect(jsonPath("$.data.turns[0].question").value(
                        "参考以下摘录（博客文章《公开标题》）：\n> 第一行\n>\n> > 原始标记\n> 尾行\n>\n\n" + question));
    }

    @ParameterizedTest
    @CsvSource({
        "blog, CI/CD 实践, 博客文章《CI/CD 实践》",
        "page, 部署指南（上）, 网页内容 · 部署指南（上）",
        "project, '', 项目"
    })
    void quoteSourceLabelRoundTripsThroughHistory(String type, String title, String label) throws Exception {
        Conversation conversation = createConversation();
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(conversation.id(), "accepted"));

        MvcResult sending = mvc.perform(submission(conversation, Map.of(
                        "requestId", UUID.randomUUID().toString(), "question", "问题", "quote", "摘录",
                        "source", Map.of("type", type, "title", title))))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(asyncDispatch(sending)).andExpect(status().isOk());

        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.turns[0].question").value("参考以下摘录（" + label + "）：\n> 摘录\n\n问题"));
    }

    @Test
    void validatesEachQuoteFieldAndIgnoresSourceForBlankQuote() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        for (Map<String, Object> invalid : List.<Map<String, Object>>of(
                Map.of("question", "问".repeat(301), "quote", "摘录"),
                Map.of("question", "问题", "quote", "摘".repeat(201)),
                Map.of("question", "问题", "quote", "摘录", "source", Map.of("type", "private")),
                Map.of("question", "问题", "quote", "摘录", "source", Map.of("type", "page", "slug", "s".repeat(121))),
                Map.of("question", "问题", "quote", "摘录", "source", Map.of("type", "page", "title", "标".repeat(121))))) {
            Map<String, Object> body = new HashMap<>(invalid);
            body.put("requestId", requestId);
            mvc.perform(submission(conversation, body)).andExpect(status().isUnprocessableEntity());
        }
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(conversation.id(), "accepted"));
        MvcResult sending = mvc.perform(submission(conversation, Map.of(
                        "requestId", requestId, "question", "  保留首尾  ", "quote", " \r\n ",
                        "source", Map.of("type", "private"))))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(asyncDispatch(sending)).andExpect(status().isOk());
        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.turns[0].question").value("  保留首尾  "));
    }

    @Test
    void mcpRequiresBearerAndRegistersOnlyTheTwoPublicTools() throws Exception {
        String body = """
                {"jsonrpc":"2.0","id":1,"method":"tools/list"}
                """;
        mvc.perform(mcp(body)).andExpect(status().isUnauthorized());
        mvc.perform(mcp(body).header(HttpHeaders.AUTHORIZATION, "Bearer wrong")).andExpect(status().isUnauthorized());
        mvc.perform(mcp(body).header(HttpHeaders.AUTHORIZATION, MCP_TOKEN)
                        .header(HttpHeaders.ORIGIN, "https://browser.example"))
                .andExpect(status().isForbidden());
        MvcResult listed = mvc.perform(mcp(body).header(HttpHeaders.AUTHORIZATION, MCP_TOKEN))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.result.tools.length()").value(2))
                .andReturn();
        assertThat(listed.getResponse().getContentAsString())
                .contains("get_site_profile", "list_public_projects");
        mvc.perform(post("/mcp").contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isNotFound());
    }

    @Test
    void mcpUsesPublicPortfolioProjectionsAndLimitsProjectResults() throws Exception {
        String keyword = "mcp-" + UUID.randomUUID();
        Long projectId = insertProject(keyword + "-exact", 1);
        insertProject(keyword + "-exact-draft", 0);
        for (int index = 0; index < 20; index++) {
            insertProject(keyword + "-" + index, 1);
        }
        jdbc.update("""
                INSERT INTO project_link (project_id, link_type, label, url, is_visible, sort_order)
                VALUES (?, 1, '公开演示', 'https://public.example/demo', 1, 0),
                       (?, 1, '内部地址', 'https://hidden.example/internal', 0, 1)
                """, projectId, projectId);

        JsonNode profile = mcpTool("get_site_profile", Map.of());
        assertThat(profile.path("displayName").asText()).isNotBlank();
        assertThat(profile.path("techStack").isArray()).isTrue();
        assertThat(profile.has("updatedAt")).isFalse();

        JsonNode projects = mcpTool("list_public_projects", Map.of("keyword", keyword));
        assertThat(projects.size()).isEqualTo(20);
        JsonNode selected = mcpTool("list_public_projects", Map.of("keyword", keyword + "-exact"));
        assertThat(selected.size()).isEqualTo(1);
        JsonNode card = selected.get(0);
        assertThat(card.path("slug").asText()).isEqualTo(keyword + "-exact");
        assertThat(card.path("summary").asText()).hasSize(360);
        assertThat(card.path("links").size()).isEqualTo(1);
        assertThat(card.path("links").get(0).path("url").asText()).isEqualTo("https://public.example/demo");
        assertThat(card.has("version")).isFalse();
    }

    private Long insertProject(String slug, int state) {
        return jdbc.queryForObject("""
                INSERT INTO project (slug, title, summary, contribution, status, is_featured, sort_order,
                                     version, published_at, created_at, updated_at)
                VALUES (?, ?, repeat('文', 800), '贡献', ?, 0, 0, 1, now(), now(), now()) RETURNING id
                """, Long.class, slug, slug, state);
    }

    private JsonNode mcpTool(String name, Map<String, String> arguments) throws Exception {
        String body = jsonMapper.writeValueAsString(Map.of("jsonrpc", "2.0", "id", 1,
                "method", "tools/call", "params", Map.of("name", name, "arguments", arguments)));
        String result = mvc.perform(mcp(body).header(HttpHeaders.AUTHORIZATION, MCP_TOKEN))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        return jsonMapper.readTree(jsonMapper.readTree(result).at("/result/content/0/text").asText());
    }

    private static MockHttpServletRequestBuilder mcp(String body) {
        return post(MCP_PATH).accept(MediaType.APPLICATION_JSON, MediaType.TEXT_EVENT_STREAM)
                .contentType(MediaType.APPLICATION_JSON).content(body);
    }

    private Conversation createConversation() throws Exception {
        MvcResult created = mvc.perform(post(CONVERSATIONS).header("Sec-Fetch-Site", "same-origin"))
                .andExpect(status().isOk()).andReturn();
        Cookie cookie = created.getResponse().getCookie(VISITOR_COOKIE);
        assertThat(cookie).isNotNull();
        String id = jsonMapper.readTree(created.getResponse().getContentAsString()).path("data")
                .path("conversationId").asText();
        return new Conversation(id, cookie);
    }

    private MvcResult submit(Conversation conversation, String requestId) throws Exception {
        return mvc.perform(submission(conversation, Map.of("requestId", requestId, "question", "问题")))
                .andExpect(request().asyncStarted()).andReturn();
    }

    private MockHttpServletRequestBuilder submission(Conversation conversation, Map<String, Object> body) {
        return post(CONVERSATIONS + "/{id}/turns", conversation.id())
                .cookie(conversation.cookie()).header("Sec-Fetch-Site", "same-origin")
                .contentType(MediaType.APPLICATION_JSON).content(jsonMapper.writeValueAsString(body));
    }

    private void assertAccepted(Conversation conversation, String requestId) throws Exception {
        mvc.perform(asyncDispatch(submit(conversation, requestId)))
                .andExpect(status().isOk())
                .andExpect(content().string(containsString("event: accepted")))
                .andExpect(content().string(containsString(requestId)));
    }

    private void cancel(Conversation conversation, String requestId, String expectedStatus) throws Exception {
        mvc.perform(post(CONVERSATIONS + "/{id}/turns/{requestId}/cancel", conversation.id(), requestId)
                        .cookie(conversation.cookie()).header("Sec-Fetch-Site", "same-origin"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value(expectedStatus));
    }

    private void expire(String requestId) {
        jdbc.update("UPDATE agent_turn SET accept_before = clock_timestamp() - interval '1 second' WHERE request_id = ?",
                requestId);
    }

    private record Conversation(String id, Cookie cookie) {}
}
