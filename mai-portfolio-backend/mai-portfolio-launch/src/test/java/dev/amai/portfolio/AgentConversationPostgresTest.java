package dev.amai.portfolio;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.API_PATH;
import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.junit.jupiter.api.Assertions.assertTimeout;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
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
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.web.client.RestClientException;
import tools.jackson.databind.json.JsonMapper;

/** 使用迁移后的隔离 PostgreSQL 和 Redis 验证会话 API，仅替换上游 AI 调用。 */
@SpringBootTest(properties = {
    "spring.autoconfigure.exclude=",
    "portfolio.test.in-memory-redis=false",
    "portfolio.bootstrap.initial-password=local-integration-test-only"
})
@AutoConfigureMockMvc
@ActiveProfiles("dev")
@EnabledIfEnvironmentVariable(named = "AGENT_TEST_DB_URL", matches = "jdbc:postgresql:.+")
@EnabledIfEnvironmentVariable(named = "AGENT_TEST_REDIS_PORT", matches = "\\d+")
class AgentConversationPostgresTest extends AuthKeyTestSupport {
    private static final String CONVERSATIONS = API_PATH + "/conversations";
    private static final String VISITOR_COOKIE = "portfolio_agent_visitor";
    private static final String REDIS_PREFIX = "mai-portfolio:agent-it:" + UUID.randomUUID();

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
        return mvc.perform(post(CONVERSATIONS + "/{id}/turns", conversation.id())
                        .cookie(conversation.cookie()).header("Sec-Fetch-Site", "same-origin")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(jsonMapper.writeValueAsString(Map.of("requestId", requestId, "question", "问题"))))
                .andExpect(request().asyncStarted()).andReturn();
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
