package dev.amai.portfolio;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.API_PATH;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_INTERRUPTED_EMPTY;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_INTERRUPTED_SUFFIX;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hamcrest.Matchers.containsString;
import static org.junit.jupiter.api.Assertions.assertTimeout;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import dev.amai.portfolio.agent.service.AgentProtectionService.AliasInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.BlockInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.TemplateInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.TemplateKind;
import dev.amai.portfolio.agent.service.AgentSiteSettingsService;
import dev.amai.portfolio.redis.define.cache.RedisKeys;
import dev.amai.portfolio.security.password.PasswordHasher;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.system.enums.AccountStatus;
import dev.amai.portfolio.system.enums.AccountType;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.Cookie;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.redisson.api.RedissonClient;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.ScheduledAnnotationBeanPostProcessor;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.transaction.support.TransactionTemplate;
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
@DirtiesContext
@EnabledIfEnvironmentVariable(named = "AGENT_TEST_DB_URL", matches = "jdbc:postgresql:.+")
@EnabledIfEnvironmentVariable(named = "AGENT_TEST_REDIS_PORT", matches = "\\d+")
class AgentConversationPostgresTest extends AuthKeyTestSupport {
    private static final String CONVERSATIONS = API_PATH + "/conversations";
    private static final String PROTECTION = "/api/v1/admin/agent/settings/protection";
    private static final String VISITOR_COOKIE = "portfolio_agent_visitor";
    private static final String SCHEMA = "agent_it_" + UUID.randomUUID().toString().replace("-", "");
    private static final String REDIS_PREFIX = "mai-portfolio:agent-it:" + UUID.randomUUID();
    private static final String MCP_PATH = "/internal/v1/mcp";
    private static final String MCP_TOKEN = "Bearer local-mcp-integration-test-only";

    private static SaTokenTestState previousSaTokenState;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private JdbcTemplate jdbc;

    @Autowired
    private JsonMapper jsonMapper;

    @MockitoBean
    private AgentAiClient agentAiClient;

    @Autowired
    private AgentProtectionService agentProtectionService;

    @Autowired
    private AgentTurnMapper agentTurnMapper;

    @Autowired
    private AgentSiteSettingsService agentSiteSettingsService;

    @Autowired
    private PasswordHasher passwordHasher;

    @DynamicPropertySource
    static void isolatedDependencies(DynamicPropertyRegistry registry) {
        // 独立迁移，确保应用启动恢复额度时不会读到复用库里的历史轮次。
        registry.add("spring.datasource.druid.url", () -> {
            String url = System.getenv("AGENT_TEST_DB_URL");
            return url + (url.contains("?") ? "&" : "?") + "currentSchema=" + SCHEMA;
        });
        registry.add("spring.flyway.default-schema", () -> SCHEMA);
        registry.add("spring.datasource.druid.password", () -> System.getenv("AGENT_TEST_DB_PASSWORD"));
        registry.add("spring.data.redis.host", () -> "127.0.0.1");
        registry.add("spring.data.redis.port", () -> System.getenv("AGENT_TEST_REDIS_PORT"));
        registry.add("spring.data.redis.password", () -> System.getenv("AGENT_TEST_REDIS_PASSWORD"));
        registry.add("portfolio.redis.key-prefix", () -> REDIS_PREFIX);
    }

    @BeforeAll
    static void rememberSaTokenState() {
        previousSaTokenState = SaTokenTestState.capture();
    }

    @AfterAll
    static void removeFixtures(@Autowired JdbcTemplate jdbc, @Autowired RedissonClient redisson,
            @Autowired ScheduledAnnotationBeanPostProcessor scheduledTasks) {
        // 先停止本测试上下文的定时任务，避免清理后继续查询已删除的表。
        scheduledTasks.getScheduledTasks().forEach(task -> task.cancel(false));
        // 仅清理本次生成的 Schema 和 Redis 命名空间，含异步提交及全站额度测试写入。
        try {
            jdbc.execute("DROP SCHEMA IF EXISTS " + SCHEMA + " CASCADE");
        } finally {
            try {
                redisson.getKeys().deleteByPattern(REDIS_PREFIX + ":*");
            } finally {
                // 当前上下文关闭前恢复进程级认证组件，避免后续测试继续使用本次 Redis 前缀。
                previousSaTokenState.close();
            }
        }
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
    void readyDoesNotRecreateWindowAndNextModelSubmissionRestoresIt(@Autowired RedissonClient redis,
            @Autowired RedisKeys keys) throws Exception {
        String window = keys.rateLimit("sliding", "site-guide:chat");
        redis.getKeys().delete(window);

        mvc.perform(get("/health/ready")).andExpect(status().isOk());
        assertThat(redis.getKeys().countExists(window)).isZero();

        Conversation conversation = createConversation();
        doReturn(new AgentAiClient.Accepted(conversation.id(), "accepted"))
                .when(agentAiClient).submit(any(), any());
        assertAccepted(conversation, UUID.randomUUID().toString());
        assertThat(redis.getKeys().countExists(window)).isEqualTo(1);
    }

    @Test
    void readinessUsesBoundedBusinessQuery(@Autowired TransactionTemplate transactions) throws Exception {
        assertThat(jdbc.queryForObject("SHOW lock_timeout", String.class)).isEqualTo("750ms");
        assertThat(jdbc.queryForObject("SHOW statement_timeout", String.class)).isEqualTo("3s");
        transactions.executeWithoutResult(tx -> {
            jdbc.execute("LOCK TABLE site_config IN ACCESS EXCLUSIVE MODE");
            try {
                mvc.perform(get("/health/live")).andExpect(status().isOk());
                mvc.perform(get("/health/ready")).andExpect(status().isServiceUnavailable())
                        .andExpect(jsonPath("$.reason").value("DATABASE_UNAVAILABLE"));
            } catch (Exception error) {
                throw new AssertionError(error);
            }
        });
        mvc.perform(get("/health/ready")).andExpect(status().isOk());
    }

    @Test
    void twoOwnersCompeteForLastSeatAfterWindowLoss(@Autowired RedissonClient redis,
            @Autowired RedisKeys keys) throws Exception {
        Conversation first = createConversation();
        Conversation second = createConversation();
        int previousLimit = agentSiteSettingsService.read().globalRequestLimit();
        Integer admitted = jdbc.queryForObject("""
                SELECT count(*) FROM agent_turn WHERE response_kind = ?
                AND quota_at > clock_timestamp() - make_interval(hours => ?)
                """, Integer.class, AgentResponseKind.MODEL.getCode(), agentSiteSettingsService.read().globalWindowHours());
        assertThat(admitted).isNotNull();
        int limit = admitted + 1;
        jdbc.update("UPDATE site_config SET global_request_limit = ?", limit);
        String requestA = UUID.randomUUID().toString();
        String requestB = UUID.randomUUID().toString();
        redis.getKeys().delete(keys.rateLimit("sliding", "site-guide:chat"));
        when(agentAiClient.submit(any(), any())).thenAnswer(invocation ->
                new AgentAiClient.Accepted("9121", "accepted"));
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            Future<Integer> statusA = pool.submit(() -> raceStatus(start, first, requestA));
            Future<Integer> statusB = pool.submit(() -> raceStatus(start, second, requestB));
            start.countDown();
            assertThat(List.of(statusA.get(10, TimeUnit.SECONDS), statusB.get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(200, 429);
            assertThat(jdbc.queryForObject("SELECT count(*) FROM agent_turn WHERE request_id IN (?,?)",
                    Integer.class, requestA, requestB)).isEqualTo(1);
        } finally {
            jdbc.update("UPDATE site_config SET global_request_limit = ?", previousLimit);
        }
    }

    private int raceStatus(CountDownLatch start, Conversation conversation, String requestId) throws Exception {
        if (!start.await(3, TimeUnit.SECONDS)) {
            throw new IllegalStateException("Concurrent test did not start.");
        }
        return mvc.perform(asyncDispatch(submit(conversation, requestId))).andReturn().getResponse().getStatus();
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
    void pagesTenTurnsWithinOwnedConversationRetentionAndClearBoundary() throws Exception {
        Conversation conversation = createConversation();
        long id = Long.parseLong(conversation.id());
        String oldestRequestId = UUID.randomUUID().toString();
        for (int index = 0; index < 105; index++) {
            String requestId = index == 0 ? oldestRequestId : UUID.randomUUID().toString();
            insertHistoryTurn(id, requestId, "question-" + index, "answer-" + index,
                    3, 0, index == 102, false);
        }

        // 从最新页逐次读到最早保留轮次，跨过旧接口单次 100 轮的读取上限。
        List<String> questions = new ArrayList<>();
        String before = null;
        String firstCursor = null;
        for (int page = 0; page < 11; page++) {
            var request = get(CONVERSATIONS + "/{id}", id).cookie(conversation.cookie());
            if (before != null) {
                request.param("before", before);
            }
            String response = mvc.perform(request).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.turns.length()").value(page < 10 ? 10 : 4))
                    .andReturn().getResponse().getContentAsString();
            JsonNode details = jsonMapper.readTree(response).path("data");
            List<String> pageQuestions = details.path("turns").valueStream()
                    .map(turn -> turn.path("question").asString()).toList();
            questions.addAll(0, pageQuestions);
            JsonNode olderCursor = details.path("olderCursor");
            before = olderCursor.isString() ? olderCursor.asString() : null;
            if (page == 0) {
                firstCursor = before;
            }
            if (page < 10) {
                assertThat(before).isNotBlank();
            }
        }
        List<String> expected = IntStream.range(0, 105)
                .filter(index -> index != 102).mapToObj(index -> "question-" + index).toList();
        assertThat(questions).containsExactlyElementsOf(expected);
        assertThat(before).isNull();

        Cookie otherVisitor = createConversation().cookie();
        mvc.perform(get(CONVERSATIONS + "/{id}", id).param("before", firstCursor).cookie(otherVisitor))
                .andExpect(status().isNotFound());
        String turnsPath = CONVERSATIONS + "/{id}/turns/{requestId}";
        mvc.perform(get(turnsPath, id, oldestRequestId).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.text").value("answer-0"));
        mvc.perform(get(turnsPath, id, oldestRequestId).cookie(otherVisitor))
                .andExpect(status().isNotFound());
        mvc.perform(post(CONVERSATIONS + "/{id}/clear", id).cookie(conversation.cookie())
                        .header("Sec-Fetch-Site", "same-origin"))
                .andExpect(status().isOk());
        mvc.perform(get(CONVERSATIONS + "/{id}", id).param("before", firstCursor)
                        .cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.turns").isEmpty());
        mvc.perform(get(turnsPath, id, oldestRequestId).cookie(conversation.cookie()))
                .andExpect(status().isNotFound());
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

    @ParameterizedTest
    @ValueSource(strings = {"部分回答", ""})
    void streamInterruptedPersistsAndReplaysFailureWithoutBlockingNextTurn(String answer) throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        String executionId = conversation.id();
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(executionId, "accepted"));
        assertAccepted(conversation, requestId);

        AgentExecutionSnapshot upstream = new AgentExecutionSnapshot(
                requestId, executionId, "failed", answer, List.of(),
                new AgentExecutionSnapshot.ExecutionError("MODEL_STREAM_INTERRUPTED", "模型输出已中断。", requestId),
                13L, answer.isEmpty() ? 0L : 5L, 2, null, null);
        String payload = jsonMapper.writeValueAsString(upstream);
        when(agentAiClient.snapshot(payload)).thenReturn(upstream);
        doAnswer(invocation -> {
            BiConsumer<String, String> receive = invocation.getArgument(1);
            receive.accept("terminal", payload);
            return null;
        }).when(agentAiClient).events(eq(executionId), any(), any());

        String streamed = executionEvents(conversation, executionId);
        assertThat(streamed).contains("event: terminal", "\"code\":\"EXECUTION_FAILED\"", "模型输出已中断。");
        assertThat(jdbc.queryForMap("""
                SELECT status, answer, error_code, error_mes, input_tokens, output_tokens, usage_status
                FROM agent_turn WHERE request_id = ?
                """, requestId)).containsEntry("status", 4)
                .containsEntry("answer", answer)
                .containsEntry("error_code", "EXECUTION_FAILED")
                .containsEntry("error_mes", "模型输出已中断。")
                .containsEntry("input_tokens", upstream.inputTokens())
                .containsEntry("output_tokens", upstream.outputTokens())
                .containsEntry("usage_status", 2);

        String replayed = executionEvents(conversation, executionId);
        assertThat(replayed).contains("event: snapshot", "event: terminal");
        assertThat(replayed.substring(replayed.indexOf("event: terminal")))
                .isEqualTo(streamed.substring(streamed.indexOf("event: terminal")));
        // 受理与首次续订各连接一次 Python，已落库的终态重放直接从 PostgreSQL 返回。
        verify(agentAiClient, times(2)).events(eq(executionId), any(), any());

        String nextId = Long.toString(Long.parseLong(executionId) + 1_000_000);
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(nextId, "accepted"));
        String nextRequest = UUID.randomUUID().toString();
        assertAccepted(conversation, nextRequest);
        assertThat(jdbc.queryForObject("SELECT execution_id FROM agent_turn WHERE request_id = ?",
                Long.class, nextRequest)).isEqualTo(Long.parseLong(nextId));
    }

    private String executionEvents(Conversation conversation, String executionId) throws Exception {
        MvcResult started = mvc.perform(get(API_PATH + "/executions/{id}/events", executionId)
                        .cookie(conversation.cookie()))
                .andExpect(request().asyncStarted()).andReturn();
        return mvc.perform(asyncDispatch(started)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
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

    @Test
    void staticFaqAndRefusalBypassExhaustedRedisButConsumePersonalQuota() throws Exception {
        var faq = agentProtectionService.saveTemplate(null,
                faq("sample-faq", "静态范例", "alpha phrase"));
        var block = agentProtectionService.saveBlock(null, new BlockInput(2, "ＳＡＭＰＬＥＷＯＲＤ", 10, true));
        int requestLimit = agentSiteSettingsService.read().globalRequestLimit();
        int visitorLimit = agentSiteSettingsService.read().visitorDailyTurnLimit();
        try {
            jdbc.update("UPDATE site_config SET global_request_limit = 1, visitor_daily_turn_limit = 3");
            Conversation conversation = createConversation();
            String model = UUID.randomUUID().toString();
            long conversationId = Long.parseLong(conversation.id());
            String owner = jdbc.queryForObject("SELECT owner_key FROM agent_conversation WHERE id = ?",
                    String.class, conversationId);
            jdbc.update("""
                    INSERT INTO agent_turn (request_id, conversation_id, question, answer, status, accept_before, quota_at)
                    VALUES (?, ?, '模型问题', '模型回答', 3, clock_timestamp(), clock_timestamp())
                    """, model, conversationId);
            String requestId = UUID.randomUUID().toString();
            String staticStream = successfulStream(conversation, requestId, " ＡＬＰＨＡ　ＰＨＲＡＳＥ ");
            assertThat(staticStream).containsSubsequence("event: accepted", "event: snapshot", "event: terminal")
                    .contains("\"executionId\":null", "\"responseKind\":\"FAQ\"", "静态范例")
                    .doesNotContain("event: progress", "event: delta");
            assertThat(successfulStream(conversation, requestId, " ＡＬＰＨＡ　ＰＨＲＡＳＥ "))
                    .isEqualTo(staticStream);
            assertThat(jdbc.queryForMap("""
                    SELECT response_kind, status, error_code, execution_id, usage_status, input_tokens, output_tokens,
                           quota_at = accept_before AS same_time
                    FROM agent_turn WHERE request_id = ?
                    """, requestId)).containsEntry("response_kind", 2)
                    .containsEntry("status", 3)
                    .containsEntry("error_code", null)
                    .containsEntry("execution_id", null)
                    .containsEntry("usage_status", 1)
                    .containsEntry("input_tokens", 0L)
                    .containsEntry("output_tokens", 0L)
                    .containsEntry("same_time", true);
            assertThatThrownBy(() -> jdbc.update("UPDATE agent_turn SET input_tokens = 1 WHERE request_id = ?", requestId))
                    .isInstanceOf(DataIntegrityViolationException.class)
                    .hasMessageContaining("agent_turn_static_ck");

            OffsetDateTime cutoff = OffsetDateTime.now().minusMinutes(5);
            assertThat(agentTurnMapper.recentHistory(conversationId, 1))
                    .extracting(AgentTurn::getRequestId).containsExactly(model);
            assertThat(agentTurnMapper.quotaHistorySince(cutoff))
                    .extracting(AgentTurn::getRequestId).contains(model).doesNotContain(requestId);
            assertThat(agentTurnMapper.countOwnerQuota(owner, cutoff.plusHours(24), 24)).isEqualTo(2);
            mvc.perform(asyncDispatch(submit(conversation, UUID.randomUUID().toString())))
                    .andExpect(status().isTooManyRequests())
                    .andExpect(jsonPath("$.message").value("站点对话额度暂已用完，请稍后再试。"));

            successfulStream(conversation, UUID.randomUUID().toString(), "alpha phrase");
            MvcResult atQuota = startTurn(conversation, UUID.randomUUID().toString(), "alpha phrase");
            mvc.perform(asyncDispatch(atQuota)).andExpect(status().isTooManyRequests())
                    .andExpect(jsonPath("$.message").value("你的对话额度暂已用完，请稍后再试。"));

            mvc.perform(get(API_PATH + "/status").cookie(conversation.cookie()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.dailyQuota.used").value(3))
                    .andExpect(jsonPath("$.data.dailyQuota.remaining").value(0));
            jdbc.update("UPDATE agent_turn SET quota_at = clock_timestamp() - INTERVAL '25 hours' WHERE request_id = ?",
                    model);
            mvc.perform(get(API_PATH + "/status").cookie(conversation.cookie()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.dailyQuota.used").value(2))
                    .andExpect(jsonPath("$.data.dailyQuota.remaining").value(1));

            Conversation blocked = createConversation();
            String blockedId = UUID.randomUUID().toString();
            assertThat(successfulStream(blocked, blockedId, "中文 sampleword"))
                    .contains("\"responseKind\":\"BLOCKLIST\"").doesNotContain("sampleword");
            mvc.perform(get(CONVERSATIONS + "/{id}", blocked.id()).cookie(blocked.cookie()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.title").value("站内问答"))
                    .andExpect(jsonPath("$.data.turns[0].responseKind").value("BLOCKLIST"));
            verify(agentAiClient, never()).submit(any(), any());
        } finally {
            jdbc.update("UPDATE site_config SET global_request_limit = ?, visitor_daily_turn_limit = ?",
                    requestLimit, visitorLimit);
            agentProtectionService.deleteBlock(block.id());
            agentProtectionService.deleteTemplate(faq.id());
        }
    }

    @Test
    void confirmedOfflineAndUnavailableModelsPersistAndReplayWithPublicCodes() throws Exception {
        assertFailureReplay(new AgentAiClient.ConnectionNotEstablished(null), "AGENT_OFFLINE");
        assertFailureReplay(new AgentAiClient.ModelUnavailable(null), "MODEL_UNAVAILABLE");
        verify(agentAiClient, times(2)).submit(any(), any());
    }

    @Test
    void connectionFailureDuringRetryCannotReplacePreviouslyUncertainResult() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        doReturn(null).when(agentAiClient).byRequest(eq(requestId), any(), any());
        when(agentAiClient.submit(any(), any())).thenThrow(new RestClientException("Response lost"))
                .thenThrow(new AgentAiClient.ConnectionNotEstablished(null));
        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(asyncDispatch(submit(conversation, requestId)))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.code").value("AGENT_UNAVAILABLE"));
        }
        assertThat(jdbc.queryForMap("SELECT status, error_code FROM agent_turn WHERE request_id = ?", requestId))
                .containsEntry("status", 0).containsEntry("error_code", null);
        verify(agentAiClient, times(2)).submit(any(), any());
    }

    @Test
    void modelHistoryIncludesCompletedAndInterruptedTurnsWithoutTouchingPersistedContent() throws Exception {
        Conversation conversation = createConversation();
        long conversationId = Long.parseLong(conversation.id());
        String completed = UUID.randomUUID().toString();
        String interruptedPartial = UUID.randomUUID().toString();
        String interruptedEmpty = UUID.randomUUID().toString();
        String failed = UUID.randomUUID().toString();
        String staticFaq = UUID.randomUUID().toString();
        String cleared = UUID.randomUUID().toString();
        String pending = UUID.randomUUID().toString();
        insertHistoryTurn(conversationId, completed, "完整问题", "完整回答", 3, 0, false);
        insertHistoryTurn(conversationId, interruptedPartial, "部分问题", "部分正文", 5, 0, false);
        insertHistoryTurn(conversationId, interruptedEmpty, "空白问题", "", 5, 0, false);
        insertHistoryTurn(conversationId, failed, "失败问题", "失败残留", 4, 0, false);
        insertHistoryTurn(conversationId, staticFaq, "静态问题", "静态回答", 3, 2, false);
        insertHistoryTurn(conversationId, cleared, "清空问题", "清空回答", 3, 0, true);
        insertHistoryTurn(conversationId, pending, "待处理问题", "", 0, 0, false);

        // 仅已完成与访客主动中止的未清空模型轮次可进入历史，按主键倒序读取后再由服务正序拼装。
        assertThat(agentTurnMapper.recentHistory(conversationId, 10))
                .extracting(AgentTurn::getRequestId)
                .containsExactly(interruptedEmpty, interruptedPartial, completed);
        jdbc.update("UPDATE agent_turn SET status = 1 WHERE request_id = ?", pending);
        assertThat(agentTurnMapper.recentHistory(conversationId, 10))
                .extracting(AgentTurn::getRequestId)
                .containsExactly(interruptedEmpty, interruptedPartial, completed);
        jdbc.update("DELETE FROM agent_turn WHERE request_id = ?", pending);

        ArgumentCaptor<AgentAiClient.Submission> submission = ArgumentCaptor.forClass(AgentAiClient.Submission.class);
        when(agentAiClient.submit(submission.capture(), any()))
                .thenReturn(new AgentAiClient.Accepted(conversation.id(), "accepted"));
        assertAccepted(conversation, UUID.randomUUID().toString());

        assertThat(submission.getValue().history()).containsExactly(
                new AgentAiClient.History("user", "完整问题"),
                new AgentAiClient.History("assistant", "完整回答"),
                new AgentAiClient.History("user", "部分问题"),
                new AgentAiClient.History("assistant", "部分正文" + HISTORY_INTERRUPTED_SUFFIX),
                new AgentAiClient.History("user", "空白问题"),
                new AgentAiClient.History("assistant", HISTORY_INTERRUPTED_EMPTY));
        assertThat(jdbc.queryForObject(
                "SELECT answer FROM agent_turn WHERE request_id = ?", String.class, interruptedPartial))
                .isEqualTo("部分正文");
        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.turns[0].text").value("完整回答"))
                .andExpect(jsonPath("$.data.turns[1].status").value("interrupted"))
                .andExpect(jsonPath("$.data.turns[1].text").value("部分正文"))
                .andExpect(jsonPath("$.data.turns[2].status").value("interrupted"))
                .andExpect(jsonPath("$.data.turns[2].text").value(""));
    }

    private void insertHistoryTurn(long conversationId, String requestId, String question, String answer,
            int status, int responseKind, boolean deleted) {
        insertHistoryTurn(conversationId, requestId, question, answer, status, responseKind, deleted, true);
    }

    private void insertHistoryTurn(long conversationId, String requestId, String question, String answer,
            int status, int responseKind, boolean deleted, boolean counted) {
        boolean staticTurn = responseKind != 0;
        jdbc.update("""
                INSERT INTO agent_turn (request_id, conversation_id, question, answer, status, response_kind,
                                        accept_before, quota_at, usage_status, input_tokens, output_tokens, is_deleted)
                VALUES (?, ?, ?, ?, CAST(? AS smallint), CAST(? AS smallint), clock_timestamp(),
                        CASE WHEN ? THEN clock_timestamp() END,
                        ?, ?, ?, ?)
                """, requestId, conversationId, question, answer, status, responseKind, counted,
                staticTurn ? 1 : 3, staticTurn ? 0L : null, staticTurn ? 0L : null, deleted);
    }

    @Test
    void boundModelFailureReconcilesToPublicCodeInHistory() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        String executionId = conversation.id();
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted(executionId, "accepted"));
        assertAccepted(conversation, requestId);
        when(agentAiClient.get(executionId)).thenReturn(new AgentExecutionSnapshot(requestId, executionId,
                "failed", "", List.of(), new AgentExecutionSnapshot.ExecutionError(
                        "MODEL_UNAVAILABLE", "internal failure detail", requestId)));
        mvc.perform(get(API_PATH + "/executions/{id}", executionId).cookie(conversation.cookie()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.error.code").value("MODEL_UNAVAILABLE"));
        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.turns[0].errorCode").value("MODEL_UNAVAILABLE"));
    }

    @Test
    void simultaneousRetriesSendOnlyOneUpstreamPost() throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(agentAiClient.submit(any(), any())).thenAnswer(invocation -> {
            entered.countDown();
            if (!release.await(4, TimeUnit.SECONDS)) {
                throw new IllegalStateException("Timed out waiting for the duplicate submission");
            }
            throw new AgentAiClient.ConnectionNotEstablished(null);
        });
        try {
            MvcResult first = submit(conversation, requestId);
            assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
            mvc.perform(asyncDispatch(submit(conversation, requestId)))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.code").value("AGENT_UNAVAILABLE"));
            release.countDown();
            mvc.perform(asyncDispatch(first)).andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.code").value("AGENT_OFFLINE"));
            verify(agentAiClient).submit(any(), any());
        } finally {
            release.countDown();
        }
    }

    @Test
    void managementRequiresOwnerAndCsrfAndProtectsSystemTemplates() throws Exception {
        String password = "local-integration-test-only";
        Login owner = login("owner", password);
        String username = "user_" + UUID.randomUUID().toString().replace("-", "");
        jdbc.update("""
                INSERT INTO user_account (username, password_hash, type, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, now(), now())
                """, username, passwordHasher.encode(password), AccountType.NORMAL.code(), AccountStatus.ENABLED.code());
        Login normal = login(username, password);
        mvc.perform(get(PROTECTION + "/templates"))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"));
        mvc.perform(get(PROTECTION + "/templates").cookie(normal.cookie()))
                .andExpect(status().isForbidden());
        MvcResult list = mvc.perform(get(PROTECTION + "/templates").cookie(owner.cookie()))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andExpect(jsonPath("$.data[0].kind").value("SYSTEM_TEMPLATE"))
                .andReturn();
        JsonNode system = jsonMapper.readTree(list.getResponse().getContentAsByteArray()).path("data").get(1);
        assertThat(system.path("templateKey").asText()).isEqualTo("system_offline");
        long id = system.path("id").asLong();
        String path = PROTECTION + "/templates/" + id;
        mvc.perform(delete(path).cookie(owner.cookie()))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        mvc.perform(owner.request(delete(path)))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("DATA_CONFLICT"));
        for (String badBody : List.of(
                "{\"answer\":\"文案\",\"enabled\":false}",
                "{\"answer\":\"文案\",\"templateKey\":\"other\"}",
                "{\"answer\":\"文案\",\"aliases\":[{\"phrase\":\"sampleword\",\"enabled\":true}]}")) {
            mvc.perform(owner.request(put(path)).contentType(MediaType.APPLICATION_JSON).content(badBody))
                    .andExpect(status().isUnprocessableEntity())
                    .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
        }
        assertThatThrownBy(() -> jdbc.update("UPDATE site_static_template SET enabled = false WHERE id = ?", id))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("UPDATE site_static_template SET is_deleted = true WHERE id = ?", id))
                .isInstanceOf(DataIntegrityViolationException.class);
        String previous = system.path("answer").asText();
        try {
            mvc.perform(owner.request(put(path)).contentType(MediaType.APPLICATION_JSON)
                            .content("{\"answer\":\"新的离线导览\"}"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.data.answer").value("新的离线导览"));
            mvc.perform(get(API_PATH + "/status")).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.enabled").value(true))
                    .andExpect(jsonPath("$.data.offlineText").value("新的离线导览"));
        } finally {
            agentProtectionService.saveTemplate(id, new TemplateInput(null, null, previous, null, null));
        }
    }

    @Test
    void ownerCrudSynchronizesAliasesAndReturnsRedactedConflicts() throws Exception {
        Login owner = login("owner", "local-integration-test-only");
        String templates = PROTECTION + "/templates";
        String blocks = PROTECTION + "/blocks";
        long faqId = createdId(owner.request(post(templates)), """
                {"kind":"FAQ","templateKey":"sample-guide","answer":"样例答复","enabled":true,
                 "aliases":[{"phrase":"ＡＬＰＨＡ　ＰＨＲＡＳＥ","enabled":true}]}
                """);
        long blockId = createdId(owner.request(post(blocks)), """
                {"mode":2,"phrase":"ＳＡＭＰＬＥＷＯＲＤ","priority":10,"enabled":true}
                """);
        try {
            mvc.perform(get(templates + "/" + faqId).cookie(owner.cookie())).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.aliases[0].phrase").value("alpha phrase"));
            mvc.perform(get(blocks + "/" + blockId).cookie(owner.cookie())).andExpect(status().isOk())
                    .andExpect(jsonPath("$.data.phrase").value("sampleword"));
            mvc.perform(owner.request(put(templates + "/" + faqId)).contentType(MediaType.APPLICATION_JSON)
                            .content(jsonMapper.writeValueAsString(faq("sample-guide", "更新答复", "beta phrase"))))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.data.aliases[0].phrase").value("beta phrase"));
            assertThat(agentProtectionService.match("alpha phrase", null)).isNull();
            assertThat(agentProtectionService.match("beta phrase", null).answer()).isEqualTo("更新答复");
            MvcResult conflict = mvc.perform(owner.request(post(blocks)).contentType(MediaType.APPLICATION_JSON)
                            .content("{\"mode\":2,\"phrase\":\"sampleword\",\"priority\":20,\"enabled\":true}"))
                    .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("DATA_CONFLICT")).andReturn();
            assertThat(conflict.getResponse().getContentAsString()).doesNotContain("sampleword");
            mvc.perform(owner.request(put(blocks + "/" + blockId)).contentType(MediaType.APPLICATION_JSON)
                            .content("{\"mode\":2,\"phrase\":\"sampleword\",\"priority\":20,\"enabled\":false}"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.data.enabled").value(false));
            assertThat(agentProtectionService.match("sampleword", null)).isNull();
        } finally {
            for (String item : List.of(templates + "/" + faqId, blocks + "/" + blockId)) {
                mvc.perform(owner.request(delete(item))).andExpect(status().isOk());
                mvc.perform(owner.request(delete(item))).andExpect(status().isOk());
                mvc.perform(get(item).cookie(owner.cookie())).andExpect(status().isNotFound());
            }
        }
        assertThat(agentProtectionService.match("beta phrase", null)).isNull();
    }

    private long createdId(MockHttpServletRequestBuilder request, String payload) throws Exception {
        MvcResult result = mvc.perform(request.contentType(MediaType.APPLICATION_JSON).content(payload))
                .andExpect(status().isOk()).andReturn();
        return jsonMapper.readTree(result.getResponse().getContentAsByteArray()).at("/data/id").asLong();
    }

    @Test
    void conflictingAdminWritesRollbackAndOnlyPublishCommittedAliases() throws Exception {
        var start = new CountDownLatch(1);
        String firstKey = "match-first";
        String secondKey = "match-second";
        try (var workers = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<String> first = workers.submit(() -> writeCompetingFaq(start, firstKey, "第一条回复"));
            Future<String> second = workers.submit(() -> writeCompetingFaq(start, secondKey, "第二条回复"));
            start.countDown();
            String firstResult = first.get(6, TimeUnit.SECONDS);
            String secondResult = second.get(6, TimeUnit.SECONDS);
            assertThat(Set.of(firstResult, secondResult)).contains("DATA_CONFLICT");
            String winningAnswer = "DATA_CONFLICT".equals(firstResult) ? secondResult : firstResult;
            assertThat(agentProtectionService.match(" ALPHA PHRASE ", null).answer()).isEqualTo(winningAnswer);
            assertThat(jdbc.queryForObject("""
                    SELECT count(*) FROM site_static_template
                    WHERE NOT is_deleted AND template_key IN (?, ?)
                    """, Integer.class, firstKey, secondKey)).isOne();
        } finally {
            for (var row : agentProtectionService.templates()) {
                if (Set.of(firstKey, secondKey).contains(row.templateKey())) {
                    agentProtectionService.deleteTemplate(row.id());
                }
            }
        }
        assertThat(agentProtectionService.match("alpha phrase", null)).isNull();
    }

    private String writeCompetingFaq(CountDownLatch start, String key, String answer) throws InterruptedException {
        if (!start.await(4, TimeUnit.SECONDS)) {
            throw new IllegalStateException("Concurrent write did not start");
        }
        try {
            return agentProtectionService.saveTemplate(null, faq(key, answer, "alpha phrase")).answer();
        } catch (ApiException exception) {
            assertThat(exception.code()).isEqualTo(ApiErrorCode.DATA_CONFLICT);
            assertThat(exception.getMessage()).doesNotContain("alpha phrase");
            return exception.code().name();
        }
    }

    private Login login(String username, String password) throws Exception {
        MvcResult result = mvc.perform(post("/api/v1/auth/session")
                        .with(LoginTestClient.newClientAddress())
                        .header("Origin", "http://127.0.0.1:3000")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(LoginTestClient.encryptedLoginBody(jsonMapper, username, password)))
                .andExpect(status().isOk()).andReturn();
        String csrf = jsonMapper.readTree(result.getResponse().getContentAsByteArray()).at("/data/csrfToken").asText();
        Cookie cookie = result.getResponse().getCookie("portfolio_session");
        assertThat(cookie).isNotNull();
        assertThat(csrf).isNotBlank();
        return new Login(cookie, csrf);
    }

    private record Login(Cookie cookie, String csrf) {
        MockHttpServletRequestBuilder request(MockHttpServletRequestBuilder builder) {
            return builder.cookie(cookie).header(AuthConstants.CSRF_HEADER_NAME, csrf);
        }
    }

    private void assertFailureReplay(RestClientException upstream, String code) throws Exception {
        Conversation conversation = createConversation();
        String requestId = UUID.randomUUID().toString();
        doReturn(null).when(agentAiClient).byRequest(eq(requestId), any(), any());
        doThrow(upstream).when(agentAiClient).submit(any(), any());
        mvc.perform(asyncDispatch(submit(conversation, requestId)))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.code").value(code));
        assertThat(jdbc.queryForMap("SELECT status, error_code, usage_status FROM agent_turn WHERE request_id = ?", requestId))
                .containsEntry("status", 4).containsEntry("error_code", code).containsEntry("usage_status", 3);
        assertThat(successfulStream(conversation, requestId, "问题"))
                .containsSubsequence("event: accepted", "event: snapshot", "event: terminal")
                .contains("\"status\":\"failed\"", "\"code\":\"" + code + "\"");
        mvc.perform(get(CONVERSATIONS + "/{id}", conversation.id()).cookie(conversation.cookie()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.turns[0].errorCode").value(code));
    }

    private MvcResult startTurn(Conversation conversation, String requestId, String question) throws Exception {
        return mvc.perform(submission(conversation, Map.of("requestId", requestId, "question", question)))
                .andExpect(request().asyncStarted()).andReturn();
    }

    private String successfulStream(Conversation conversation, String requestId, String question) throws Exception {
        return mvc.perform(asyncDispatch(startTurn(conversation, requestId, question)))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
    }

    private static TemplateInput faq(String key, String answer, String alias) {
        return new TemplateInput(TemplateKind.FAQ, key, answer, true, List.of(new AliasInput(alias, true)));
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
