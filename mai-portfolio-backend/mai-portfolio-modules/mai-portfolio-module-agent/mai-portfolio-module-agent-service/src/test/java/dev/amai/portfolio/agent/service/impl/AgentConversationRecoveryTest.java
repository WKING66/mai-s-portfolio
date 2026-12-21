package dev.amai.portfolio.agent.service.impl;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_ASSISTANT_LENGTH_LIMIT;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_INTERRUPTED_EMPTY;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_INTERRUPTED_SUFFIX;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_TURN_LIMIT;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.dev33.satoken.stp.StpUtil;
import cn.hutool.core.util.IdUtil;
import dev.amai.portfolio.agent.component.AgentConversationOwnerResolver;
import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.component.AgentGlobalQuota;
import dev.amai.portfolio.agent.component.AgentProtectionSnapshot;
import dev.amai.portfolio.agent.controller.AgentConversationController;
import dev.amai.portfolio.agent.entity.AgentConversation;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentSiteSettings;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.entity.request.SubmitRequest;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import dev.amai.portfolio.agent.enums.AgentTurnState;
import dev.amai.portfolio.agent.mapper.AgentConversationMapper;
import dev.amai.portfolio.agent.mapper.AgentSiteSettingsMapper;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import dev.amai.portfolio.agent.service.AgentSiteSettingsService;
import dev.amai.portfolio.redis.rate.RedisRateLimiter;
import dev.amai.portfolio.security.context.AccountContext;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.Cookie;
import java.time.Duration;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiConsumer;
import java.util.stream.LongStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.redisson.client.RedisException;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.TransactionSystemException;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.client.RestClientException;
import tools.jackson.databind.json.JsonMapper;

class AgentConversationRecoveryTest {
    private static final OffsetDateTime ADMISSION_TIME = OffsetDateTime.parse("2026-11-12T16:01:00Z");
    private final AgentConversationMapper agentConversationMapper = mock(AgentConversationMapper.class);
    private final AgentTurnMapper agentTurnMapper = mock(AgentTurnMapper.class);
    private final AgentAiClient agentAiClient = mock(AgentAiClient.class);
    private final TransactionTemplate transactionTemplate = mock(TransactionTemplate.class);
    private final AgentSiteSettingsMapper agentSiteSettingsMapper = mock(AgentSiteSettingsMapper.class);
    private final AgentSiteSettingsService agentSiteSettingsService = mock(AgentSiteSettingsService.class);
    private final RedisRateLimiter redisRateLimiter = mock(RedisRateLimiter.class);
    private final AgentProtectionService agentProtectionService = mock(AgentProtectionService.class);
    private final AtomicLong nanoTime = new AtomicLong();

    private final AgentGlobalQuota globalQuota =
            new AgentGlobalQuota(agentTurnMapper, agentSiteSettingsMapper, redisRateLimiter);

    private final AgentConversationServiceImpl agentConversationService = new AgentConversationServiceImpl(
            agentConversationMapper, agentTurnMapper, agentAiClient, transactionTemplate, agentSiteSettingsService,
            globalQuota,
            agentProtectionService, nanoTime::get);

    @BeforeEach
    void executeTransactions() {
        org.mockito.Mockito.lenient().when(agentTurnMapper.lockGlobalQuota()).thenReturn(ADMISSION_TIME);
        AgentSiteSettings settings = new AgentSiteSettings(true, 2, 3, 1, 2, LocalDateTime.of(2026, 1, 1, 0, 0));
        when(agentSiteSettingsService.read()).thenReturn(settings);
        org.mockito.Mockito.lenient().when(agentSiteSettingsMapper.read()).thenReturn(settings);
        when(transactionTemplate.execute(any())).thenAnswer(invocation ->
                invocation.<TransactionCallback<Object>>getArgument(0)
                        .doInTransaction(new SimpleTransactionStatus()));
    }

    @Test
    void readsFreshVisitorQuotaWithoutCreatingIdentityOrCountingTurns() throws Exception {
        try (var auth = mockStatic(StpUtil.class)) {
            auth.when(StpUtil::isLogin).thenReturn(false);
            statusMvc().perform(get("/api/agent/v1/status"))
                    .andExpect(status().isOk())
                    .andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(header().doesNotExist("Set-Cookie"))
                    .andExpect(jsonPath("$.data.enabled").value(true))
                    .andExpect(jsonPath("$.data.dailyQuota.anonymous").value(true))
                    .andExpect(jsonPath("$.data.dailyQuota.limit").value(1))
                    .andExpect(jsonPath("$.data.dailyQuota.used").value(0))
                    .andExpect(jsonPath("$.data.dailyQuota.remaining").value(1));
        }
        verify(agentTurnMapper, never()).countOwnerQuota(anyString(), any(), anyInt());
        verify(transactionTemplate, never()).execute(any());
    }

    @Test
    void readsOnlyVisitorUsageAndClampsRemainingWhenOverNewLimit() throws Exception {
        String visitorId = "46abe276-08b6-4d59-8d3d-7822920dcfac";
        when(agentTurnMapper.countOwnerQuota(eq("visitor:" + visitorId), isNull(), eq(24))).thenReturn(2L);
        try (var auth = mockStatic(StpUtil.class)) {
            auth.when(StpUtil::isLogin).thenReturn(false);
            statusMvc().perform(get("/api/agent/v1/status")
                            .cookie(new Cookie("portfolio_agent_visitor", visitorId)))
                    .andExpect(status().isOk())
                    .andExpect(header().doesNotExist("Set-Cookie"))
                    .andExpect(jsonPath("$.data.dailyQuota.anonymous").value(true))
                    .andExpect(jsonPath("$.data.dailyQuota.limit").value(1))
                    .andExpect(jsonPath("$.data.dailyQuota.used").value(2))
                    .andExpect(jsonPath("$.data.dailyQuota.remaining").value(0));
        }
        verify(agentTurnMapper).countOwnerQuota("visitor:" + visitorId, null, 24);
        verify(transactionTemplate, never()).execute(any());
    }

    @Test
    void readsAccountUsageInPreferenceToVisitorCookie() throws Exception {
        when(agentTurnMapper.countOwnerQuota(eq("account:7"), isNull(), eq(24))).thenReturn(1L);
        try (var auth = mockStatic(StpUtil.class); var accounts = mockStatic(AccountContext.class)) {
            auth.when(StpUtil::isLogin).thenReturn(true);
            accounts.when(AccountContext::currentAccount).thenReturn(new AccountContext.Account(7L, "alice", List.of()));
            statusMvc().perform(get("/api/agent/v1/status")
                            .cookie(new Cookie("portfolio_agent_visitor", "46abe276-08b6-4d59-8d3d-7822920dcfac")))
                    .andExpect(status().isOk())
                    .andExpect(header().doesNotExist("Set-Cookie"))
                    .andExpect(jsonPath("$.data.dailyQuota.anonymous").value(false))
                    .andExpect(jsonPath("$.data.dailyQuota.limit").value(2))
                    .andExpect(jsonPath("$.data.dailyQuota.used").value(1))
                    .andExpect(jsonPath("$.data.dailyQuota.remaining").value(1));
        }
        verify(agentTurnMapper).countOwnerQuota(eq("account:7"), isNull(), eq(24));
    }

    private MockMvc statusMvc() {
        return MockMvcBuilders.standaloneSetup(new AgentConversationController(agentConversationService,
                new AgentConversationOwnerResolver(), null, JsonMapper.builder().build(), false)).build();
    }

    @Test
    void failedAdmissionCommitReturnsUnconfirmedWithoutSubmittingToAi() {
        givenOwnedConversation(1L, "account:7");
        when(agentTurnMapper.insertPending(any())).thenReturn(1);
        when(redisRateLimiter.acquireSlidingWindow(
                eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenReturn(RedisRateLimiter.SlidingWindowResult.ALLOWED);
        doAnswer(invocation -> {
            invocation.<TransactionCallback<Object>>getArgument(0)
                    .doInTransaction(new SimpleTransactionStatus());
            throw new TransactionSystemException("Commit connection lost");
        }).when(transactionTemplate).execute(any());

        ApiException failure = assertThrows(ApiException.class, () -> agentConversationService.submit(
                1L, "account:7", false, new SubmitRequest("request", "问题", null, null)));

        assertEquals(ApiErrorCode.AGENT_UNAVAILABLE, failure.code());
        verify(agentTurnMapper).insertPending(any());
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void startupFailsWhenRedisRefusesQuotaRestoration() {
        IllegalStateException failure = assertThrows(IllegalStateException.class, globalQuota::restoreAtStartup);

        assertEquals("QUOTA_STARTUP_RESTORE_FAILED", failure.getMessage());
        verify(agentTurnMapper).lockGlobalQuota();
        verify(redisRateLimiter).restoreSlidingWindow(
                eq("site-guide:chat"), eq(Duration.ofHours(2)), eq(Map.of()), eq(true), anyLong());
    }

    @Test
    void missingExecutionDoesNotBlockCompletedAndExpiredTurns() {
        AgentTurn missing = boundTurn(1L);
        AgentTurn completed = boundTurn(2L);
        AgentTurn expired = boundTurn(3L);
        List<String> sources = List.of("z-first", "a-second");
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(List.of(missing, completed, expired));
        when(agentTurnMapper.byRequestId(missing.getRequestId())).thenReturn(missing);
        when(agentTurnMapper.byRequestId(completed.getRequestId())).thenReturn(completed);
        when(agentTurnMapper.byRequestId(expired.getRequestId())).thenReturn(expired);
        when(agentAiClient.findExecution(eq(completed.getExecutionId().toString()), any())).thenReturn(new AgentExecutionSnapshot(
                completed.getRequestId(), completed.getExecutionId().toString(), "completed", "回答", sources, null));
        when(agentAiClient.findExecution(eq(expired.getExecutionId().toString()), any())).thenReturn(new AgentExecutionSnapshot(
                expired.getRequestId(), expired.getExecutionId().toString(), "completed", "", sources,
                new AgentExecutionSnapshot.ExecutionError("EXECUTION_TEXT_EXPIRED", "正文已过期", expired.getRequestId())));

        agentConversationService.recoverUnfinished();

        verify(agentTurnMapper).saveTerminal(
                missing.getRequestId(), missing.getExecutionId(), "", List.of(), AgentTurnState.FAILED,
                "模型服务暂不可用。", null, null, 3, "EXECUTION_NOT_FOUND");
        verify(agentTurnMapper).saveTerminal(
                completed.getRequestId(), completed.getExecutionId(), "回答", sources, AgentTurnState.COMPLETED,
                null, null, null, 3, null);
        verify(agentTurnMapper).saveTerminal(
                expired.getRequestId(), expired.getExecutionId(), "", List.of(), AgentTurnState.FAILED,
                "原回答已无法恢复。", null, null, 3, "EXECUTION_TEXT_EXPIRED");
    }

    @Test
    void lookupStartedBeforeDeadlineCannotFailTurnEvenIfLookupIsSlow() {
        var deadline = OffsetDateTime.now(ZoneOffset.UTC).plusSeconds(1);
        var pending = new AgentTurn(IdUtil.randomUUID(), 1L, null, "问题", "", AgentTurnState.PENDING, null,
                deadline);
        pending.setId(1L);
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(List.of(pending));
        when(agentAiClient.byRequest(pending.getRequestId(), deadline, Duration.ofSeconds(8))).thenAnswer(invocation -> {
            while (OffsetDateTime.now(ZoneOffset.UTC).isBefore(deadline)) {
                Thread.sleep(10);
            }
            return null;
        });

        agentConversationService.recoverUnfinished();

        verify(agentAiClient).byRequest(pending.getRequestId(), deadline, Duration.ofSeconds(8));
        verify(agentTurnMapper, never()).finishUnbound(
                pending.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。");
    }

    @Test
    void existingRequestCanResumeWithoutConsumingQuota() {
        var stored = boundTurn(1L);
        String owner = "account:7";
        givenOwnedConversation(stored.getConversationId(), owner);
        when(agentTurnMapper.byRequestId(stored.getRequestId())).thenReturn(stored);

        assertSame(stored, agentConversationService.submit(
                stored.getConversationId(), owner, false,
                new SubmitRequest(stored.getRequestId(), stored.getQuestion(), null, null)));

        verify(agentTurnMapper, never()).countOwnerQuota(anyString(), any(), anyInt());
        verify(redisRateLimiter, never()).acquireSlidingWindow(anyString(), anyString(), any(), anyInt(), anyLong());
        verify(agentTurnMapper, never()).insertPending(any());
    }

    @Test
    void staticMatchWritesCompletedWithoutInvokingRedisOrPython() {
        String owner = "visitor:7";
        givenOwnedConversation(1L, owner);
        when(agentProtectionService.match("sampleword", null))
                .thenReturn(new AgentProtectionSnapshot.Match(AgentResponseKind.BLOCKLIST, "静态拒答"));
        when(agentTurnMapper.insertStatic(any())).thenReturn(1);

        AgentTurn saved = agentConversationService.submit(1L, owner, true,
                new SubmitRequest("request", "sampleword", null, null));

        assertEquals(AgentTurnState.COMPLETED, saved.getStatus());
        assertEquals(AgentResponseKind.BLOCKLIST, saved.getResponseKind());
        assertEquals("静态拒答", saved.getAnswer());
        assertEquals(ADMISSION_TIME, saved.getQuotaAt());
        assertEquals(ADMISSION_TIME, saved.getAcceptBefore());
        assertNull(saved.getExecutionId());
        verify(agentConversationMapper).applyFirstTitle(1L, "站内问答");
        verify(agentTurnMapper).countOwnerQuota(owner, ADMISSION_TIME, 24);
        verify(redisRateLimiter, never()).acquireSlidingWindow(anyString(), anyString(), any(), anyInt(), anyLong());
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void exhaustedGlobalQuotaRejectsBeforeWritingTheTurn() {
        givenOwnedConversation(1L, "visitor:7");
        when(redisRateLimiter.acquireSlidingWindow(eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenReturn(RedisRateLimiter.SlidingWindowResult.EXHAUSTED);

        var error = assertThrows(ApiException.class, () -> agentConversationService.submit(
                1L, "visitor:7", true, new SubmitRequest("request", "问题", null, null)));

        assertEquals("站点对话额度暂已用完，请稍后再试。", error.getMessage());
        var order = inOrder(agentTurnMapper, redisRateLimiter);
        order.verify(agentTurnMapper).lockOwner("visitor:7");
        order.verify(agentTurnMapper).countOwnerQuota("visitor:7", ADMISSION_TIME, 24);
        order.verify(redisRateLimiter).acquireSlidingWindow(eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong());
        verify(agentTurnMapper, never()).insertPending(any());
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void redisOutageFailsClosedBeforeWritingTheTurn() {
        givenOwnedConversation(1L, "account:7");
        when(redisRateLimiter.acquireSlidingWindow(eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenThrow(new RedisException("Redis connection unavailable"));

        var error = assertThrows(ApiException.class, () -> agentConversationService.submit(
                1L, "account:7", false, new SubmitRequest("request", "问题", null, null)));

        assertEquals("站点对话暂不可用，请稍后重试。", error.getMessage());
        verify(agentTurnMapper, never()).insertPending(any());
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void failedWindowRestoreDoesNotAllowNewTurns() {
        givenOwnedConversation(1L, "account:7");
        when(redisRateLimiter.acquireSlidingWindow(eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenReturn(RedisRateLimiter.SlidingWindowResult.UNINITIALIZED);

        assertThrows(ApiException.class, () -> agentConversationService.submit(
                1L, "account:7", false, new SubmitRequest("request", "问题", null, null)));

        verify(agentTurnMapper).quotaHistorySince(ADMISSION_TIME.minusHours(2));
        verify(redisRateLimiter).restoreSlidingWindow(
                eq("site-guide:chat"), eq(Duration.ofHours(2)), eq(Map.of()), eq(true), anyLong());
        verify(agentTurnMapper, never()).insertPending(any());
    }

    @Test
    void visitorAndAccountUseIndependentLimitsAcrossMidnight() {
        when(agentTurnMapper.countOwnerQuota("visitor:7", ADMISSION_TIME, 24)).thenReturn(1L);
        when(agentTurnMapper.countOwnerQuota("account:7", ADMISSION_TIME, 24)).thenReturn(2L);
        for (String owner : List.of("visitor:7", "account:7")) {
            givenOwnedConversation(1L, owner);
            var error = assertThrows(ApiException.class, () -> agentConversationService.submit(
                    1L, owner, owner.startsWith("visitor:"), new SubmitRequest("request", "问题", null, null)));
            assertEquals("你的对话额度暂已用完，请稍后再试。", error.getMessage());
        }

        verify(redisRateLimiter, never()).acquireSlidingWindow(anyString(), anyString(), any(), anyInt(), anyLong());
        verify(agentTurnMapper, never()).insertPending(any());
    }

    @Test
    void claimLocksVisitorThenAccountBeforeChangingOwnership() {
        when(agentConversationMapper.findAnonymous("visitor:7")).thenReturn(1L);
        when(agentConversationMapper.claimAnonymous(1L, "visitor:7", "account:7")).thenReturn(1);

        assertEquals("1", agentConversationService.claimAnonymous("visitor:7", "account:7"));

        var order = inOrder(agentTurnMapper, agentConversationMapper);
        order.verify(agentTurnMapper).lockOwner("visitor:7");
        order.verify(agentConversationMapper).findAnonymous("visitor:7");
        order.verify(agentTurnMapper).lockOwner("account:7");
        order.verify(agentConversationMapper).claimAnonymous(1L, "visitor:7", "account:7");
    }

    @Test
    void publicProgressDiscardsProviderDetailsAndRejectsUnlistedLabels() {
        try (AgentAiClient aiClient = new AgentAiClient("http://localhost", "", JsonMapper.builder().build())) {
            assertEquals("{\"kind\":\"thinking\",\"label\":\"正在思考问题\"}", aiClient.publicProgress("""
                    {"kind":"thinking","label":"正在思考\\n问题","reasoning_content":"private fixture","model":"fixture"}
                    """));
            assertNull(aiClient.publicProgress("{\"kind\":\"preparing\",\"label\":\"正在准备回答\"}"));
            assertNull(aiClient.publicProgress("{\"kind\":\"tool\",\"label\":\"search_knowledge\"}"));
            assertNull(aiClient.publicProgress("{\"kind\":\"tool\",\"label\":\"私有推理细节\"}"));
            assertNull(aiClient.publicProgress("{\"kind\":\"tool\",\"label\":true}"));
            assertNull(aiClient.publicProgress("{invalid"));
        }
    }

    @Test
    void upstreamSnapshotOnlyExposesValidatedProgressWhileActive() {
        try (AgentAiClient aiClient = new AgentAiClient("http://localhost", "", JsonMapper.builder().build())) {
            String snapshotJson = """
                    {"requestId":"request","executionId":"11","status":"running","text":"",
                     "publicProgress":{"kind":"tool","label":"正在检索站内文章","reasoning":"private fixture"}}
                    """;
            AgentExecutionSnapshot active = aiClient.snapshot(snapshotJson);
            assertEquals("tool", active.publicProgress().kind());
            assertEquals("正在检索站内文章", active.publicProgress().label());
            assertNull(aiClient.snapshot(snapshotJson.replace("正在检索站内文章", "私有推理细节")).publicProgress());
            AgentExecutionSnapshot emptyProgress = aiClient.snapshot("""
                    {"requestId":"request","executionId":"11","status":"running","text":"","publicProgress":{}}
                    """);
            assertEquals("11", emptyProgress.executionId());
            assertNull(emptyProgress.publicProgress());
            AgentExecutionSnapshot nonStringProgress = aiClient.snapshot("""
                    {"requestId":"request","executionId":"11","status":"running","text":"",
                     "publicProgress":{"kind":"tool","label":true}}
                    """);
            assertEquals("11", nonStringProgress.executionId());
            assertNull(nonStringProgress.publicProgress());
            assertEquals(active.publicProgress(),
                    aiClient.snapshot(snapshotJson.replace("\"text\":\"\"", "\"text\":\"正文\"")).publicProgress());
            assertNull(aiClient.snapshot(snapshotJson.replace("running", "interrupted")).publicProgress());
        }
    }

    @Test
    void upstreamSnapshotKeepsSourceOrderAndAcceptsMissingSources() {
        try (AgentAiClient aiClient = new AgentAiClient("http://localhost", "", JsonMapper.builder().build())) {
            AgentExecutionSnapshot cited = aiClient.snapshot("""
                    {"requestId":"request","executionId":"11","status":"running","text":"回答",
                     "sources":["z-first","a-second"]}
                    """);
            AgentExecutionSnapshot legacy = aiClient.snapshot("""
                    {"requestId":"request","executionId":"11","status":"running","text":"回答"}
                    """);

            assertEquals(List.of("z-first", "a-second"), cited.sources());
            assertEquals(List.of(), legacy.sources());
            assertEquals(cited, aiClient.snapshot(aiClient.json(cited)));
        }
    }

    @Test
    void relaysSourcesBeforeDeltaWithoutChangingJson() {
        AgentTurn turn = boundTurn(11L);
        String sources = "{\"sources\":[\"second-post\",\"first-post\"]}";
        String delta = "{\"offset\":0,\"text\":\"正文[1]\"}";
        doAnswer(invocation -> {
            BiConsumer<String, String> receive = invocation.getArgument(1);
            receive.accept("sources", sources);
            receive.accept("delta", delta);
            return null;
        }).when(agentAiClient).events(eq("11"), any(), any());

        List<String> events = new ArrayList<>();
        List<String> payloads = new ArrayList<>();
        agentConversationService.events(turn, (event, payload) -> {
            events.add(event);
            payloads.add(payload);
        }, () -> {});

        assertEquals(List.of("sources", "delta"), events);
        assertEquals(List.of(sources, delta), payloads);
    }

    @Test
    void suppressesLateProgressAfterNonEmptySnapshotOrDelta() {
        AgentTurn turn = boundTurn(11L);
        String emptySnapshotJson = "{\"requestId\":\"r\",\"executionId\":\"11\",\"status\":\"running\",\"text\":\"\"}";
        String bodySnapshotJson = "{\"requestId\":\"r\",\"executionId\":\"11\",\"status\":\"running\",\"text\":\"已有正文\"}";
        String progressJson = "{\"kind\":\"tool\",\"label\":\"正在检索站内文章\"}";
        String deltaJson = "{\"offset\":0,\"text\":\"正文\"}";
        AgentExecutionSnapshot emptySnapshot = new AgentExecutionSnapshot("r", "11", "running", "", List.of(), null);
        AgentExecutionSnapshot bodySnapshot = new AgentExecutionSnapshot("r", "11", "running", "已有正文", List.of(), null);
        when(agentAiClient.snapshot(emptySnapshotJson)).thenReturn(emptySnapshot);
        when(agentAiClient.json(emptySnapshot)).thenReturn(emptySnapshotJson);
        when(agentAiClient.snapshot(bodySnapshotJson)).thenReturn(bodySnapshot);
        when(agentAiClient.json(bodySnapshot)).thenReturn(bodySnapshotJson);
        when(agentAiClient.publicProgress(progressJson)).thenReturn(progressJson);

        doAnswer(invocation -> {
            BiConsumer<String, String> receive = invocation.getArgument(1);
            receive.accept("snapshot", emptySnapshotJson);
            receive.accept("progress", progressJson);
            receive.accept("delta", deltaJson);
            receive.accept("progress", progressJson);
            return null;
        }).when(agentAiClient).events(eq("11"), any(), any());

        List<String> deltaEvents = new ArrayList<>();
        agentConversationService.events(turn, (event, payload) -> deltaEvents.add(event), () -> {});
        assertEquals(List.of("snapshot", "progress", "delta"), deltaEvents);

        doAnswer(invocation -> {
            BiConsumer<String, String> receive = invocation.getArgument(1);
            receive.accept("snapshot", bodySnapshotJson);
            receive.accept("progress", progressJson);
            return null;
        }).when(agentAiClient).events(eq("11"), any(), any());

        List<String> snapshotEvents = new ArrayList<>();
        agentConversationService.events(turn, (event, payload) -> snapshotEvents.add(event), () -> {});
        assertEquals(List.of("snapshot"), snapshotEvents);
    }

    @Test
    void capacityRejectionPreservesRecordedQuotaAndOriginalRequest() {
        OffsetDateTime now = OffsetDateTime.now(ZoneOffset.UTC);
        givenOwnedConversation(1L, "account:7");
        when(agentTurnMapper.lockOwner("account:7")).thenReturn(now);
        when(agentTurnMapper.lockGlobalQuota()).thenReturn(now);
        when(agentTurnMapper.insertPending(any())).thenReturn(1);
        when(redisRateLimiter.acquireSlidingWindow(eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenReturn(RedisRateLimiter.SlidingWindowResult.ALLOWED);
        when(agentAiClient.submit(any(), any())).thenThrow(new AgentAiClient.CapacityRejected(new IllegalStateException()));

        var error = assertThrows(ApiException.class, () ->
                agentConversationService.submit(1L, "account:7", false, new SubmitRequest("request", "问题", null, null)));

        assertEquals(ApiErrorCode.CAPACITY_EXHAUSTED, error.code());
        assertEquals(2, error.retryAfterSeconds());
        var pending = ArgumentCaptor.forClass(AgentTurn.class);
        verify(agentTurnMapper).insertPending(pending.capture());
        assertEquals(now, pending.getValue().getQuotaAt());
        verify(agentAiClient).byRequest("request", now.plusSeconds(8), Duration.ofSeconds(6));
        verify(agentTurnMapper, never()).finishUnbound(anyString(), any(), anyString());
    }

    @Test
    void capacityRejectionCanRecoverAConcurrentAdmission() {
        givenOwnedConversation(1L, "account:7");
        when(agentTurnMapper.lockOwner("account:7")).thenReturn(OffsetDateTime.now(ZoneOffset.UTC));
        when(agentTurnMapper.insertPending(any())).thenReturn(1);
        when(redisRateLimiter.acquireSlidingWindow(eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenReturn(RedisRateLimiter.SlidingWindowResult.ALLOWED);
        when(agentAiClient.submit(any(), any())).thenThrow(new AgentAiClient.CapacityRejected(new IllegalStateException()));
        var linked = boundTurn(11L);
        when(agentTurnMapper.byRequestId("request")).thenReturn(null, linked);
        when(agentAiClient.byRequest(eq("request"), any(), any())).thenReturn(
                new AgentExecutionSnapshot("request", "11", "accepted", "", List.of(), null));

        assertSame(linked, agentConversationService.submit(1L, "account:7", false, new SubmitRequest("request", "问题", null, null)));
        verify(agentTurnMapper).attach("request", 11L);
    }

    @Test
    void recoveryContinuesAfterTransientFailureAndWrapsAfterThirteenthTurn() {
        List<AgentTurn> firstBatch = LongStream.rangeClosed(1, 12)
                .mapToObj(AgentConversationRecoveryTest::boundTurn)
                .toList();
        AgentTurn last = boundTurn(13);
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(firstBatch);
        when(agentTurnMapper.unfinished(12L, 12)).thenReturn(List.of(last));
        for (AgentTurn turn : firstBatch) {
            when(agentAiClient.findExecution(turn.getExecutionId().toString(), Duration.ofSeconds(8)))
                    .thenReturn(snapshot(turn, "running"));
        }
        when(agentAiClient.findExecution("1", Duration.ofSeconds(8)))
                .thenThrow(new RestClientException("gateway HTML 404"));
        when(agentAiClient.findExecution("13", Duration.ofSeconds(8))).thenReturn(snapshot(last, "completed"));
        when(agentTurnMapper.byRequestId(last.getRequestId())).thenReturn(last);

        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();

        verify(agentAiClient, times(2)).findExecution("2", Duration.ofSeconds(8));
        verify(agentTurnMapper).saveTerminal(last.getRequestId(), 13L, "", List.of(), AgentTurnState.COMPLETED,
                null, null, null, 3, null);
        var scans = inOrder(agentTurnMapper);
        scans.verify(agentTurnMapper).unfinished(0L, 12);
        scans.verify(agentTurnMapper).unfinished(12L, 12);
        scans.verify(agentTurnMapper).unfinished(0L, 12);
    }

    @Test
    void recoveryUsesRemainingBudgetAndContinuesAtCursorAfterTimeout() {
        AgentTurn first = boundTurn(1);
        AgentTurn second = boundTurn(2);
        AgentTurn third = boundTurn(3);
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(List.of(first, second, third));
        when(agentTurnMapper.unfinished(2L, 12)).thenReturn(List.of(third));
        when(agentAiClient.findExecution("1", Duration.ofSeconds(8))).thenAnswer(invocation -> {
            nanoTime.set(Duration.ofSeconds(6).toNanos());
            return snapshot(first, "running");
        });
        when(agentAiClient.findExecution("2", Duration.ofSeconds(2))).thenAnswer(invocation -> {
            nanoTime.set(Duration.ofSeconds(8).toNanos());
            throw new RestClientException("control request timed out");
        });
        when(agentAiClient.findExecution("3", Duration.ofSeconds(8))).thenReturn(snapshot(third, "running"));

        agentConversationService.recoverUnfinished();
        verify(agentAiClient, never()).findExecution(eq("3"), any());
        agentConversationService.recoverUnfinished();

        verify(agentTurnMapper).unfinished(2L, 12);
        verify(agentAiClient).findExecution("3", Duration.ofSeconds(8));
    }

    @Test
    void failedRecoveryRoundsBackOffExponentiallyAndSuccessResetsBackoff() {
        AgentTurn turn = boundTurn(1);
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(List.of(turn));
        when(agentAiClient.findExecution("1", Duration.ofSeconds(8)))
                .thenThrow(new RestClientException("unavailable"), new RestClientException("unavailable"))
                .thenReturn(snapshot(turn, "running"))
                .thenThrow(new RestClientException("unavailable"));

        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();
        verify(agentTurnMapper).unfinished(0L, 12);

        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();
        verify(agentTurnMapper, times(2)).unfinished(0L, 12);

        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();
        agentConversationService.recoverUnfinished();
        verify(agentTurnMapper, times(4)).unfinished(0L, 12);
        agentConversationService.recoverUnfinished();
        verify(agentTurnMapper, times(5)).unfinished(0L, 12);
    }

    @Test
    void recoveryRejectsAuthoritativeExpirationBeforeLocalDeadline() {
        AgentTurn pending = pendingTurn();
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(List.of(pending));
        when(agentAiClient.byRequest(pending.getRequestId(), pending.getAcceptBefore(), Duration.ofSeconds(8)))
                .thenThrow(new AgentAiClient.AcceptanceExpired(null));
        when(agentTurnMapper.finishUnbound(
                pending.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。")).thenReturn(1);

        agentConversationService.recoverUnfinished();

        verify(agentTurnMapper).finishUnbound(
                pending.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。");
        verify(agentConversationMapper).touch(pending.getConversationId());
    }

    @Test
    void submissionLookupAndPostShareOneDeadline() {
        AgentTurn pending = pendingTurn();
        givenExistingPending(pending);
        when(agentAiClient.byRequest(pending.getRequestId(), pending.getAcceptBefore(), Duration.ofSeconds(6)))
                .thenAnswer(invocation -> {
                    nanoTime.set(Duration.ofSeconds(2).toNanos());
                    return null;
                });
        when(agentAiClient.submit(any(), eq(Duration.ofSeconds(4))))
                .thenThrow(new RestClientException("timed out"));

        ApiException error = assertThrows(ApiException.class, () -> submitExisting(pending));

        assertEquals(ApiErrorCode.AGENT_UNAVAILABLE, error.code());
        verify(agentAiClient).submit(any(), eq(Duration.ofSeconds(4)));
        verify(agentTurnMapper, never()).finishUnbound(anyString(), any(), anyString());
    }

    @Test
    void exhaustedSubmissionBudgetDoesNotSendPost() {
        AgentTurn pending = pendingTurn();
        givenExistingPending(pending);
        when(agentTurnMapper.recentHistory(1L, HISTORY_TURN_LIMIT)).thenAnswer(invocation -> {
            nanoTime.set(Duration.ofSeconds(6).toNanos());
            return List.of();
        });

        ApiException error = assertThrows(ApiException.class, () -> submitExisting(pending));

        assertEquals(ApiErrorCode.AGENT_UNAVAILABLE, error.code());
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void expiredSubmissionReturnsConflictAndRereadsConcurrentBinding() {
        AgentTurn pending = pendingTurn();
        givenExistingPending(pending);
        when(agentAiClient.byRequest(pending.getRequestId(), pending.getAcceptBefore(), Duration.ofSeconds(6)))
                .thenThrow(new AgentAiClient.AcceptanceExpired(null));

        ApiException error = assertThrows(ApiException.class, () -> submitExisting(pending));
        assertEquals(ApiErrorCode.DATA_CONFLICT, error.code());
        assertEquals("发送已超时，请重新发送。", error.getMessage());

        AgentTurn attached = boundTurn(1);
        when(agentTurnMapper.byRequestId(pending.getRequestId())).thenReturn(pending, attached);
        assertSame(attached, submitExisting(pending));
        verify(agentTurnMapper, times(2)).finishUnbound(
                pending.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。");
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void legacyNotFoundAfterDeadlineClosesUnboundTurn() {
        AgentTurn pending = pendingTurn();
        pending.setAcceptBefore(OffsetDateTime.now(ZoneOffset.UTC).minusSeconds(1));
        when(agentTurnMapper.unfinished(0L, 12)).thenReturn(List.of(pending));

        agentConversationService.recoverUnfinished();

        verify(agentAiClient).byRequest(pending.getRequestId(), pending.getAcceptBefore(), Duration.ofSeconds(8));
        verify(agentTurnMapper).finishUnbound(
                pending.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。");
        verify(agentAiClient, never()).submit(any(), any());
    }

    @Test
    void authoritativePostExpirationClosesUnboundTurn() {
        AgentTurn pending = pendingTurn();
        givenExistingPending(pending);
        when(agentAiClient.submit(any(), eq(Duration.ofSeconds(6))))
                .thenThrow(new AgentAiClient.AcceptanceExpired(null));

        ApiException error = assertThrows(ApiException.class, () -> submitExisting(pending));

        assertEquals(ApiErrorCode.DATA_CONFLICT, error.code());
        verify(agentTurnMapper).finishUnbound(
                pending.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。");
    }

    @Test
    void failSubmissionHandlesNullTransactionResultWithoutNpe() {
        AgentTurn pending = pendingTurn();
        AgentTurn savedTurn = boundTurn(11L);
        givenExistingPending(pending);
        when(agentAiClient.byRequest(pending.getRequestId(), pending.getAcceptBefore(), Duration.ofSeconds(6)))
                .thenReturn(null);
        when(agentAiClient.submit(any(), eq(Duration.ofSeconds(6))))
                .thenThrow(new AgentAiClient.ModelUnavailable(new IllegalStateException("models unavailable")));
        when(agentTurnMapper.byRequestId(pending.getRequestId())).thenReturn(pending, savedTurn);
        AtomicInteger transactionCalls = new AtomicInteger();
        // 首次事务完成准入，第二次模拟 failSubmission 的 transactionTemplate.execute 返回 null。
        doAnswer(invocation -> {
            if (transactionCalls.incrementAndGet() == 2) {
                return null;
            }
            return invocation.<TransactionCallback<Object>>getArgument(0)
                    .doInTransaction(new SimpleTransactionStatus());
        }).when(transactionTemplate).execute(any());

        AgentTurn result = submitExisting(pending);

        assertSame(savedTurn, result);
        assertEquals(2, transactionCalls.get());
        verify(agentTurnMapper, times(2)).byRequestId(pending.getRequestId());
    }

    @Test
    void submissionHistoryPairsCompletedAndInterruptedTurnsChronologically() {
        AgentTurn completed = historyTurn("完整问题", "完整回答", AgentTurnState.COMPLETED);
        AgentTurn interruptedEmpty = historyTurn("中止问题", "", AgentTurnState.INTERRUPTED);
        AgentTurn interruptedPartial = historyTurn("继续讨论", "已生成的部分", AgentTurnState.INTERRUPTED);

        AgentAiClient.Submission submission = captureSubmission(
                List.of(interruptedPartial, interruptedEmpty, completed));

        assertEquals(List.of(
                new AgentAiClient.History("user", "完整问题"),
                new AgentAiClient.History("assistant", "完整回答"),
                new AgentAiClient.History("user", "中止问题"),
                new AgentAiClient.History("assistant", HISTORY_INTERRUPTED_EMPTY),
                new AgentAiClient.History("user", "继续讨论"),
                new AgentAiClient.History("assistant", "已生成的部分" + HISTORY_INTERRUPTED_SUFFIX)), submission.history());
        verify(agentTurnMapper).recentHistory(1L, HISTORY_TURN_LIMIT);
    }

    @Test
    void interruptedHistoryTruncationKeepsSuffixAndCodePointLimit() {
        String partial = "😀".repeat(950);
        AgentTurn interrupted = historyTurn("长问题", partial, AgentTurnState.INTERRUPTED);

        AgentAiClient.Submission submission = captureSubmission(List.of(interrupted));

        int suffixLength = HISTORY_INTERRUPTED_SUFFIX.codePointCount(0, HISTORY_INTERRUPTED_SUFFIX.length());
        String expected = "😀".repeat(HISTORY_ASSISTANT_LENGTH_LIMIT - suffixLength) + HISTORY_INTERRUPTED_SUFFIX;
        assertEquals(List.of(
                new AgentAiClient.History("user", "长问题"),
                new AgentAiClient.History("assistant", expected)), submission.history());
        assertEquals(HISTORY_ASSISTANT_LENGTH_LIMIT,
                submission.history().get(1).text().codePointCount(0, expected.length()));
    }

    private AgentAiClient.Submission captureSubmission(List<AgentTurn> recentTurns) {
        givenOwnedConversation(1L, "account:7");
        OffsetDateTime now = OffsetDateTime.now(ZoneOffset.UTC);
        when(agentTurnMapper.lockOwner("account:7")).thenReturn(now);
        when(agentTurnMapper.lockGlobalQuota()).thenReturn(now);
        when(agentTurnMapper.insertPending(any())).thenReturn(1);
        when(redisRateLimiter.acquireSlidingWindow(
                eq("site-guide:chat"), eq("request"), eq(Duration.ofHours(2)), eq(3), anyLong()))
                .thenReturn(RedisRateLimiter.SlidingWindowResult.ALLOWED);
        when(agentTurnMapper.recentHistory(1L, HISTORY_TURN_LIMIT)).thenReturn(recentTurns);
        AgentTurn linked = boundTurn(11L);
        when(agentAiClient.submit(any(), any())).thenReturn(new AgentAiClient.Accepted("11", "accepted"));
        when(agentTurnMapper.byRequestId("request")).thenReturn(null, linked);

        assertSame(linked, agentConversationService.submit(1L, "account:7", false,
                new SubmitRequest("request", "新问题", null, null)));

        ArgumentCaptor<AgentAiClient.Submission> captor = ArgumentCaptor.forClass(AgentAiClient.Submission.class);
        verify(agentAiClient).submit(captor.capture(), eq(Duration.ofSeconds(6)));
        return captor.getValue();
    }

    private static AgentTurn historyTurn(String question, String answer, AgentTurnState state) {
        var turn = new AgentTurn(IdUtil.randomUUID(), 1L, 10L, question, answer, state, null,
                OffsetDateTime.now(ZoneOffset.UTC));
        return turn;
    }

    private void givenExistingPending(AgentTurn pending) {
        givenOwnedConversation(pending.getConversationId(), "account:7");
        when(agentTurnMapper.byRequestId(pending.getRequestId())).thenReturn(pending);
    }

    private AgentTurn submitExisting(AgentTurn pending) {
        return agentConversationService.submit(
                pending.getConversationId(), "account:7", false,
                new SubmitRequest(pending.getRequestId(), pending.getQuestion(), null, null));
    }

    private static AgentExecutionSnapshot snapshot(AgentTurn turn, String status) {
        return new AgentExecutionSnapshot(turn.getRequestId(), turn.getExecutionId().toString(), status,
                "", List.of(), null);
    }

    private static AgentTurn pendingTurn() {
        var turn = new AgentTurn(IdUtil.randomUUID(), 1L, null, "问题", "", AgentTurnState.PENDING, null,
                OffsetDateTime.now(ZoneOffset.UTC).plusSeconds(8));
        turn.setId(1L);
        return turn;
    }

    private void givenOwnedConversation(Long id, String owner) {
        when(agentTurnMapper.lockOwner(owner)).thenReturn(ADMISSION_TIME);
        when(agentConversationMapper.findOwned(id, owner)).thenReturn(new AgentConversation());
    }

    private static AgentTurn boundTurn(long executionId) {
        var turn = new AgentTurn(IdUtil.randomUUID(), 1L, executionId, "问题", "", AgentTurnState.ACCEPTED, null,
                OffsetDateTime.now(ZoneOffset.UTC).minusMinutes(1));
        turn.setId(executionId);
        return turn;
    }
}
