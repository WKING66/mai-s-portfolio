package dev.amai.portfolio.agent.service.impl;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.ACCEPTANCE_WINDOW_SECONDS;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.BUSY_RETRY_AFTER_SECONDS;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.CONVERSATION_PAGE_SIZE;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.CONVERSATION_TURN_PAGE_SIZE;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EVENT_DELTA;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EVENT_PROGRESS;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EVENT_SNAPSHOT;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EVENT_SOURCES;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EVENT_TERMINAL;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EXECUTION_NOT_FOUND;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EXECUTION_TEXT_EXPIRED;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_ASSISTANT_LENGTH_LIMIT;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_INTERRUPTED_EMPTY;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_INTERRUPTED_SUFFIX;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.HISTORY_TURN_LIMIT;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.MAX_RECOVERY_SKIP_ROUNDS;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.RECOVERY_BATCH_SIZE;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.RECOVERY_BUDGET_SECONDS;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.RECOVERY_DELAY_MILLIS;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.ROLE_ASSISTANT;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.ROLE_USER;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.SUBMISSION_BUDGET_SECONDS;

import cn.hutool.core.util.StrUtil;
import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.component.AgentGlobalQuota;
import dev.amai.portfolio.agent.component.AgentProtectionSnapshot;
import dev.amai.portfolio.agent.component.AgentQuoteText;
import dev.amai.portfolio.agent.entity.AgentConversation;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentSiteSettings;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.entity.request.SubmitRequest;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import dev.amai.portfolio.agent.enums.AgentTurnState;
import dev.amai.portfolio.agent.mapper.AgentConversationMapper;
import dev.amai.portfolio.agent.mapper.AgentTurnMapper;
import dev.amai.portfolio.agent.service.AgentConversationService;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import dev.amai.portfolio.agent.service.AgentSiteSettingsService;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;
import java.util.function.LongSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataAccessException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionException;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.client.RestClientException;

/**
 * 管理站点会话轮次的受理、输出与补偿。调用方传入当前所有者与已校验的提交参数。
 * 例如浏览器断线后，可以读取会话中已绑定的执行并续读；依赖结果未知时保留待确认轮次。
 */
@Service
public class AgentConversationServiceImpl implements AgentConversationService {
    private static final Logger LOG = LoggerFactory.getLogger(AgentConversationServiceImpl.class);
    private static final int PERSONAL_QUOTA_WINDOW_HOURS = 24;
    private static final String UNAVAILABLE = "模型服务暂不可用。";
    private static final String EXECUTION_FAILED = "EXECUTION_FAILED";
    private static final String MODEL_UNAVAILABLE = ApiErrorCode.MODEL_UNAVAILABLE.name();
    private static final int TITLE_LIMIT = 25;
    private static final DateTimeFormatter DEFAULT_TITLE_TIME =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss").withZone(ZoneId.of("Asia/Shanghai"));

    private final AgentConversationMapper agentConversationMapper;

    private final AgentTurnMapper agentTurnMapper;

    private final AgentAiClient agentAiClient;

    private final TransactionTemplate transactionTemplate;

    private final AgentSiteSettingsService agentSiteSettingsService;

    private final AgentGlobalQuota agentGlobalQuota;

    private final AgentProtectionService agentProtectionService;

    private final Set<String> submissionsInFlight = ConcurrentHashMap.newKeySet();

    private final LongSupplier nanoTime;

    // 仅由 fixedDelay 调度线程更新，跨轮记住扫描位置及依赖退避。
    private long recoveryCursor;

    private int recoveryBackoffRounds;

    private int recoveryRoundsToSkip;

    @Autowired
    public AgentConversationServiceImpl(AgentConversationMapper agentConversationMapper,
            AgentTurnMapper agentTurnMapper, AgentAiClient agentAiClient, TransactionTemplate transactionTemplate,
            AgentSiteSettingsService agentSiteSettingsService, AgentGlobalQuota agentGlobalQuota,
            AgentProtectionService agentProtectionService) {
        this(agentConversationMapper, agentTurnMapper, agentAiClient, transactionTemplate, agentSiteSettingsService,
                agentGlobalQuota, agentProtectionService, System::nanoTime);
    }

    AgentConversationServiceImpl(AgentConversationMapper agentConversationMapper,
            AgentTurnMapper agentTurnMapper, AgentAiClient agentAiClient, TransactionTemplate transactionTemplate,
            AgentSiteSettingsService agentSiteSettingsService, AgentGlobalQuota agentGlobalQuota,
            AgentProtectionService agentProtectionService, LongSupplier nanoTime) {
        this.agentConversationMapper = agentConversationMapper;
        this.agentTurnMapper = agentTurnMapper;
        this.agentAiClient = agentAiClient;
        this.transactionTemplate = transactionTemplate;
        this.agentSiteSettingsService = agentSiteSettingsService;
        this.agentGlobalQuota = agentGlobalQuota;
        this.agentProtectionService = agentProtectionService;
        this.nanoTime = nanoTime;
    }

    @Override
    public AgentStatus status(String owner, boolean anonymous) {
        var settings = agentSiteSettingsService.read();
        int limit = personalLimit(anonymous, settings);
        // 没有既有访客身份时用量为零，无需建会话或查询轮次。
        long used = owner == null ? 0 : personalUsage(owner, null);
        var dailyQuota = new DailyQuota(anonymous, limit, used, Math.max(0, limit - used));
        return new AgentStatus(settings.agentEnabled(), agentProtectionService.offlineText(), dailyQuota);
    }

    public String create(String owner, boolean anonymous) {
        // 登录用户可以创建多个会话，普通插入失败应直接返回错误。
        if (!anonymous) {
            var conversation = new AgentConversation();
            conversation.setOwnerKey(owner);
            var createdAt = OffsetDateTime.now(ZoneOffset.UTC);
            conversation.setCreatedAt(createdAt);
            conversation.setTitle("新会话 " + DEFAULT_TITLE_TIME.format(createdAt));
            agentConversationMapper.insert(conversation);
            return conversation.getId().toString();
        }
        // 同一匿名访客只允许一个会话。并发初始化或回包丢失时复用数据库已有的会话。
        Long inserted = agentConversationMapper.insertAnonymous(owner);
        return requireFound(inserted == null ? agentConversationMapper.findAnonymous(owner) : inserted).toString();
    }

    public ConversationPage list(String owner, Long cursor) {
        var rows = agentConversationMapper.list(owner, cursor, CONVERSATION_PAGE_SIZE + 1);
        var items = rows.stream()
                .limit(CONVERSATION_PAGE_SIZE)
                .map(row -> new ConversationSummary(row.getId().toString(), row.getTitle(), row.getCreatedAt(), row.getUpdatedAt()))
                .toList();
        String nextCursor = rows.size() > CONVERSATION_PAGE_SIZE ? items.getLast().conversationId() : null;
        return new ConversationPage(items, nextCursor);
    }

    /** 登录后把仍归属访客的原会话转给当前账号，问答和计次随原会话继承。 */
    public String claimAnonymous(String visitor, String account) {
        if (visitor == null) {
            return null;
        }
        return transactionTemplate.execute(transaction -> {
            // 1. 先锁访客，再找仍归其所有的会话。重复认领在这里结束。
            agentTurnMapper.lockOwner(visitor);
            Long id = agentConversationMapper.findAnonymous(visitor);
            if (id == null) {
                return null;
            }
            // 2. 再锁账号，使窗口内历史轮次的转移与账号的新受理串行。
            agentTurnMapper.lockOwner(account);
            return agentConversationMapper.claimAnonymous(id, visitor, account) == 1 ? id.toString() : null;
        });
    }

    /**
     * 读取当前所有者的会话及按时间排列的问答历史，来源来自该轮保存的快照。
     *
     * @param id 会话编号
     * @param owner 当前会话所有者
     * @param before 更早一页的排他游标，空值表示从最新轮次起读
     * @return 会话信息及当页轮次，未知编号与他人会话统一返回不存在
     */
    public ConversationDetails details(Long id, String owner, Long before) {
        // 1. 先校验会话归属。
        AgentConversation conversation = agentConversationMapper.findOwned(id, owner);
        if (conversation == null) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "会话或执行不存在。");
        }
        // 2. 多读一轮判断是否还有更早页面；先截断再反转，正文仍按会话顺序展示。
        List<AgentTurn> recentTurns = agentTurnMapper.turns(id, before, CONVERSATION_TURN_PAGE_SIZE + 1);
        boolean hasOlder = recentTurns.size() > CONVERSATION_TURN_PAGE_SIZE;
        List<AgentTurn> page = hasOlder ? recentTurns.subList(0, CONVERSATION_TURN_PAGE_SIZE) : recentTurns;
        List<TurnView> turns = page.reversed().stream()
                .map(AgentConversationServiceImpl::turnView)
                .toList();
        String olderCursor = hasOlder ? page.getLast().getId().toString() : null;
        return new ConversationDetails(id.toString(), conversation.getTitle(), conversation.getCreatedAt(), turns,
                olderCursor);
    }

    /** 按请求号读取已落库轮次，供收到收据后断流的客户端查证，独立于最近页的位置。 */
    @Override
    public TurnView readTurn(Long conversationId, String owner, String requestId) {
        requireFound(agentConversationMapper.findOwned(conversationId, owner));
        return turnView(requireFound(agentTurnMapper.byRequestId(conversationId, requestId)));
    }

    private static TurnView turnView(AgentTurn turn) {
        return new TurnView(turn.getRequestId(), executionIdText(turn), turn.getQuestion(),
                turn.getAnswer(), turn.getSources(), turn.getStatus().getApiValue(), turn.getErrorMes(),
                turn.getInputTokens(), turn.getOutputTokens(), turn.getUsageStatus(),
                turn.getResponseKind(), turn.getErrorCode());
    }

    /** 清空当前所有者的会话内容，保留会话及已计轮次。 */
    public ConversationDetails clear(Long id, String owner) {
        return transactionTemplate.execute(transaction -> {
            // 清空与发送共用个人锁，防止检查空闲后插入新的生成轮次。
            agentTurnMapper.lockOwner(owner);
            var conversation = requireFound(agentConversationMapper.findOwned(id, owner));
            agentTurnMapper.failExpiredUnbound(id);
            if (agentTurnMapper.active(id)) {
                throw new ApiException(ApiErrorCode.DATA_CONFLICT, "请先停止当前生成，再清空聊天内容。");
            }
            String title = conversation.getTitle();
            if (agentTurnMapper.clear(id) > 0) {
                title = "新会话 " + DEFAULT_TITLE_TIME.format(conversation.getCreatedAt());
                agentConversationMapper.resetTitle(id, title);
            }
            return new ConversationDetails(id.toString(), title, conversation.getCreatedAt(), List.of(), null);
        });
    }

    @Override
    public AgentTurn submit(Long conversation, String owner, boolean anonymous, SubmitRequest input) {
        long deadline = nanoTime.getAsLong() + TimeUnit.SECONDS.toNanos(SUBMISSION_BUDGET_SECONDS);
        AgentSiteSettings settings = agentSiteSettingsService.read();
        if (!settings.agentEnabled()) {
            throw new ApiException(ApiErrorCode.FORBIDDEN, "网站 AI 功能未开启。");
        }
        String quote = input.quote() == null || input.quote().isBlank() ? null
                : input.quote().replace("\r\n", "\n").replace('\r', '\n');
        var ownsSubmission = new AtomicBoolean(false);
        try {
            StoredSubmission submission = admit(conversation, owner, anonymous, input, quote, settings, ownsSubmission);
            return sendStoredSubmission(submission, input, quote, deadline);
        } finally {
            if (ownsSubmission.get()) {
                submissionsInFlight.remove(input.requestId());
            }
        }
    }

    private StoredSubmission admit(Long conversation, String owner, boolean anonymous, SubmitRequest input,
            String quote, AgentSiteSettings settings, AtomicBoolean ownsSubmission) {
        try {
            return transactionTemplate.execute(transaction ->
                    storeSubmission(conversation, owner, anonymous, input, quote, settings, ownsSubmission));
        } catch (DataAccessException | TransactionException error) {
            // 事务未确认时保留原请求号供调用方查回，避免新号重复受理。
            throw pendingSubmission();
        }
    }

    private StoredSubmission storeSubmission(Long conversation, String owner, boolean anonymous, SubmitRequest input,
            String quote, AgentSiteSettings settings, AtomicBoolean ownsSubmission) {
        OffsetDateTime quotaAt = agentTurnMapper.lockOwner(owner);
        requireFound(agentConversationMapper.findOwned(conversation, owner));
        agentTurnMapper.failExpiredUnbound(conversation);
        String requestId = input.requestId();
        String storedQuestion = AgentQuoteText.forHistory(input.question(), quote, input.source());
        AgentTurn existing = agentTurnMapper.byRequestId(requestId);
        if (existing != null) {
            AgentTurn turn = matching(existing, conversation, storedQuestion);
            if (turn.getStatus() == AgentTurnState.PENDING) {
                reserveSubmission(requestId, ownsSubmission);
            }
            return new StoredSubmission(turn, false);
        }
        if (agentTurnMapper.active(conversation)) {
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "当前会话已有一轮正在生成。");
        }
        checkPersonalQuota(owner, anonymous, settings, quotaAt);
        AgentProtectionSnapshot.Match match = agentProtectionService.match(input.question(), quote);
        // 未命中静态护栏时先占用内存提交锁并校验全局额度，再落 PENDING 行；命中黑名单/FAQ 直接落终态。
        if (match == null) {
            reserveSubmission(requestId, ownsSubmission);
            quotaAt = agentGlobalQuota.requirePermit(requestId);
        }
        AgentTurn turn = newTurn(requestId, conversation, storedQuestion, quotaAt, match);
        int inserted = match == null ? agentTurnMapper.insertPending(turn) : agentTurnMapper.insertStatic(turn);
        // requestId 冲突（inserted == 0）时按幂等语义读回原记录，并校验会话与问题一致。
        if (inserted == 0) {
            return new StoredSubmission(matching(
                    agentTurnMapper.byRequestId(requestId), conversation, storedQuestion), false);
        }
        String title = turn.getResponseKind() == AgentResponseKind.BLOCKLIST
                ? "站内问答" : firstTitle(input.question());
        agentConversationMapper.applyFirstTitle(conversation, title);
        agentConversationMapper.touch(conversation);
        return new StoredSubmission(turn, true);
    }

    private void reserveSubmission(String requestId, AtomicBoolean ownsSubmission) {
        // 同号首次 POST 和重试串行，以免后一次连接拒绝掩盖先前可能已送达的请求。
        if (!submissionsInFlight.add(requestId)) {
            throw pendingSubmission();
        }
        ownsSubmission.set(true);
    }

    private static AgentTurn newTurn(String requestId, Long conversation, String question, OffsetDateTime quotaAt,
            AgentProtectionSnapshot.Match match) {
        AgentTurn turn;
        if (match == null) {
            turn = new AgentTurn(requestId, conversation, null, question, "", AgentTurnState.PENDING, null,
                    quotaAt.plusSeconds(ACCEPTANCE_WINDOW_SECONDS));
        } else {
            turn = new AgentTurn(requestId, conversation, null, question, match.answer(), AgentTurnState.COMPLETED,
                    null, quotaAt);
            turn.setResponseKind(match.kind());
            turn.setUsageStatus(1);
            turn.setInputTokens(0L);
            turn.setOutputTokens(0L);
        }
        turn.setQuotaAt(quotaAt);
        return turn;
    }

    private static String firstTitle(String question) {
        String cleaned = question.strip();
        int characters = Math.min(cleaned.codePointCount(0, cleaned.length()), TITLE_LIMIT);
        return cleaned.substring(0, cleaned.offsetByCodePoints(0, characters));
    }

    private AgentTurn sendStoredSubmission(StoredSubmission submission, SubmitRequest input, String quote,
            long deadline) {
        AgentTurn turn = submission.turn();
        if (turn.getExecutionId() != null || turn.getStatus().isTerminal()) {
            return turn;
        }
        // 查回原执行，或在本次发送的剩余预算和原受理窗口内尝试受理。
        try {
            return resumeOrSubmit(submission, turn, input, quote, deadline);
        } catch (AgentAiClient.AcceptanceExpired expired) {
            return rejectExpiredSubmission(turn);
        } catch (AgentAiClient.RequestConflict conflict) {
            throw new ApiException(ApiErrorCode.REQUEST_ID_CONFLICT, "请求编号已被使用。");
        } catch (RestClientException error) {
            throw pendingSubmission();
        }
    }

    private AgentTurn resumeOrSubmit(StoredSubmission submission, AgentTurn turn, SubmitRequest input,
            String quote, long deadline) {
        if (!submission.firstAttempt() || acceptanceExpired(turn)) {
            AgentTurn resolved = resolvePendingSubmission(turn, deadline);
            if (resolved != null) {
                return resolved;
            }
        }
        return attemptSubmission(turn, input, quote, deadline, submission.firstAttempt());
    }

    private AgentTurn resolvePendingSubmission(AgentTurn turn, long deadline) {
        PendingLookup prior = lookupPending(turn, deadline);
        if (prior.snapshot() != null) {
            return attach(turn, prior.snapshot().executionId(), deadline);
        }
        if (prior.expired()) {
            return rejectExpiredSubmission(turn);
        }
        return null;
    }

    private AgentTurn attemptSubmission(AgentTurn turn, SubmitRequest input, String quote, long deadline,
            boolean firstAttempt) {
        // 查证和历史读取也消耗总预算。截止后不再尝试创建执行，交由补偿继续查证。
        remainingBudget(deadline);
        List<AgentAiClient.History> history = submissionHistory(turn);
        if (acceptanceExpired(turn)) {
            throw pendingSubmission();
        }
        try {
            AgentAiClient.Accepted accepted = agentAiClient.submit(
                    new AgentAiClient.Submission(turn.getRequestId(), input.question(), quote, input.source(),
                            history, turn.getAcceptBefore()),
                    remainingBudget(deadline));
            return attach(turn, accepted.executionId(), deadline);
        } catch (AgentAiClient.ModelUnavailable error) {
            return failSubmission(turn, ApiErrorCode.MODEL_UNAVAILABLE);
        } catch (AgentAiClient.ConnectionNotEstablished error) {
            if (firstAttempt) {
                return failSubmission(turn, ApiErrorCode.AGENT_OFFLINE);
            }
            throw error;
        } catch (AgentAiClient.CapacityRejected busy) {
            // 这次 POST 未受理。若旧尝试已受理，仍用剩余预算查回原执行。
            AgentTurn resolved = resolvePendingSubmission(turn, deadline);
            if (resolved != null) {
                return resolved;
            }
            throw new ApiException(ApiErrorCode.CAPACITY_EXHAUSTED, "模型执行队列繁忙，请稍后重试本轮。",
                    BUSY_RETRY_AFTER_SECONDS);
        }
    }

    private List<AgentAiClient.History> submissionHistory(AgentTurn turn) {
        List<AgentAiClient.History> history = new ArrayList<>();
        // 已完成与访客主动中止的最近模型轮次共同进入上下文，与页面聊天记录保持一致。
        List<AgentTurn> recentTurns = agentTurnMapper.recentHistory(turn.getConversationId(), HISTORY_TURN_LIMIT);
        for (AgentTurn recentTurn : recentTurns.reversed()) {
            history.add(new AgentAiClient.History(ROLE_USER, recentTurn.getQuestion()));
            String answerText = historyAssistantText(recentTurn);
            if (answerText != null) {
                history.add(new AgentAiClient.History(ROLE_ASSISTANT, answerText));
            }
        }
        return history;
    }

    private static String historyAssistantText(AgentTurn turn) {
        String answer = turn.getAnswer();
        if (turn.getStatus() == AgentTurnState.INTERRUPTED) {
            // 中止轮次也须给出成对的助手消息，避免模型误以为漏答并在后续轮次擅自补答。
            if (answer == null || answer.isBlank()) {
                return HISTORY_INTERRUPTED_EMPTY;
            }
            return boundedInterruptedHistory(answer);
        }
        if (answer == null || answer.isBlank()) {
            return null;
        }
        return boundedHistory(answer);
    }

    private static String boundedInterruptedHistory(String text) {
        // 截断部分正文时先为中止说明留出预算，确保说明完整保留且总长不超助手历史上限。
        int suffixLength = HISTORY_INTERRUPTED_SUFFIX.codePointCount(0, HISTORY_INTERRUPTED_SUFFIX.length());
        return boundedHistory(text, HISTORY_ASSISTANT_LENGTH_LIMIT - suffixLength) + HISTORY_INTERRUPTED_SUFFIX;
    }

    private AgentTurn failSubmission(AgentTurn turn, ApiErrorCode code) {
        String message = code == ApiErrorCode.AGENT_OFFLINE ? "AI 向导暂时离线。" : UNAVAILABLE;
        boolean saved = Boolean.TRUE.equals(transactionTemplate.execute(transaction -> {
            if (agentTurnMapper.finishUnbound(turn.getRequestId(), AgentTurnState.FAILED, message, code.name()) == 0) {
                return false;
            }
            agentConversationMapper.touch(turn.getConversationId());
            return true;
        }));
        if (saved) {
            throw new ApiException(code, message);
        }
        // 取消或恢复先完成时，返回已经保存的结果。
        return agentTurnMapper.byRequestId(turn.getRequestId());
    }

    private AgentTurn rejectExpiredSubmission(AgentTurn turn) {
        AgentTurn current = rejectUnbound(turn);
        // 条件更新失败时，接回可能由并发请求绑定的执行。
        if (current.getExecutionId() != null) {
            return current;
        }
        throw new ApiException(ApiErrorCode.DATA_CONFLICT, "发送已超时，请重新发送。");
    }

    private static ApiException pendingSubmission() {
        return new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, "暂时无法确认发送结果，正在等待确认。");
    }

    private static int personalLimit(boolean anonymous, AgentSiteSettings settings) {
        return anonymous ? settings.visitorDailyTurnLimit() : settings.accountDailyTurnLimit();
    }

    /** 共用数据库时钟与统计窗口：受理沿用取锁时间，状态查询用当前语句时间。 */
    private long personalUsage(String owner, OffsetDateTime asOf) {
        return agentTurnMapper.countOwnerQuota(owner, asOf, PERSONAL_QUOTA_WINDOW_HOURS);
    }

    private void checkPersonalQuota(String owner, boolean anonymous, AgentSiteSettings settings, OffsetDateTime now) {
        if (personalUsage(owner, now) >= personalLimit(anonymous, settings)) {
            throw new ApiException(ApiErrorCode.RATE_LIMITED, "你的对话额度暂已用完，请稍后再试。");
        }
    }

    public Receipt receipt(AgentTurn turn) {
        return new Receipt(turn.getRequestId(), executionIdText(turn), turn.getStatus().getApiValue());
    }

    /**
     * 按请求号取消轮次：
     * 短事务内持个人锁先尝试将未绑定轮次直接置为 interrupted；
     * 若已绑定活动执行则在释放锁后通知上游停止，上游暂不可达时仍返回网站已知状态交由补偿任务收尾。
     */
    @Override
    public Cancellation cancel(Long conversationId, String owner, String requestId) {
        AgentTurn turn = transactionTemplate.execute(
                transaction -> cancelUnbound(conversationId, owner, requestId));
        if (turn == null) {
            return new Cancellation("not_found", null);
        }
        // 3. 已绑定的活动执行在释放个人锁后停止，由原有链路保存 AI 返回的终态。
        if (turn.getExecutionId() != null && !turn.getStatus().isTerminal()) {
            try {
                AgentExecutionSnapshot stopped = stop(turn);
                return new Cancellation(stopped.status(), stopped.executionId());
            } catch (ApiException error) {
                if (error.code() != ApiErrorCode.AGENT_UNAVAILABLE) {
                    throw error;
                }
                // 上游暂不可达时返回网站已知状态，原执行仍可读回或交由恢复任务收尾。
            }
        }
        return new Cancellation(turn.getStatus().getApiValue(), executionIdText(turn));
    }

    private AgentTurn cancelUnbound(Long conversationId, String owner, String requestId) {
        // 1. 与发送、清空和归属转移共用个人锁，只读取当前会话中仍可见的请求。
        agentTurnMapper.lockOwner(owner);
        requireFound(agentConversationMapper.findOwned(conversationId, owner));
        AgentTurn current = agentTurnMapper.byRequestId(conversationId, requestId);
        if (current != null && current.getStatus() == AgentTurnState.PENDING
                && current.getExecutionId() == null) {
            // 2. 未绑定请求在库内直接中断。条件更新失败时读回并发绑定后的状态。
            if (agentTurnMapper.finishUnbound(requestId, AgentTurnState.INTERRUPTED, null) == 1) {
                agentConversationMapper.touch(conversationId);
            }
            return agentTurnMapper.byRequestId(conversationId, requestId);
        }
        return current;
    }

    public AgentTurn ownedExecution(Long execution, String owner) {
        return requireFound(agentTurnMapper.byExecution(execution, owner));
    }

    public AgentExecutionSnapshot snapshot(AgentTurn turn) {
        if (turn.getStatus().isTerminal()) {
            return persisted(turn);
        }
        try {
            return reconcile(turn, agentAiClient.get(executionIdText(turn)));
        } catch (RestClientException error) {
            throw new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, UNAVAILABLE);
        }
    }

    /**
     * 停止已绑定的上游执行并落库中断结果；已进入终态的轮次直接返回本地持久化快照。
     */
    public AgentExecutionSnapshot stop(AgentTurn turn) {
        if (turn.getStatus().isTerminal()) {
            return persisted(turn);
        }
        try {
            return reconcile(turn, agentAiClient.stop(executionIdText(turn)));
        } catch (RestClientException error) {
            throw new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, "暂时无法确认停止结果，请读取原执行。");
        }
    }

    /**
     * 转发当前轮次的执行事件。已落库的终态直接重放，活动轮次的终态须持久化成功后再发送。
     *
     * @param turn 已校验归属的问答轮次
     * @param output 事件名称与 JSON 的输出回调
     * @param keepAlive 上游空闲时保持当前连接的回调
     */
    public void events(AgentTurn turn, BiConsumer<String, String> output, Runnable keepAlive) {
        if (turn.getStatus().isTerminal()) {
            String value = agentAiClient.json(persisted(turn));
            output.accept(EVENT_SNAPSHOT, value);
            output.accept(EVENT_TERMINAL, value);
            return;
        }
        // 首段正文出现后不再转发晚到的公开进度，避免覆盖已开始输出的正文状态。
        var bodyStarted = new AtomicBoolean(false);
        agentAiClient.events(executionIdText(turn), (event, eventJson) -> {
            if (EVENT_TERMINAL.equals(event)) {
                // 先提交网站正式结果。持久化失败时关闭流，浏览器按原执行编号恢复。
                AgentExecutionSnapshot saved = reconcile(turn, agentAiClient.snapshot(eventJson));
                output.accept(event, agentAiClient.json(saved));
            } else if (EVENT_SNAPSHOT.equals(event)) {
                AgentExecutionSnapshot snapshot = reconcile(turn, agentAiClient.snapshot(eventJson));
                if (StrUtil.isNotEmpty(snapshot.text())) {
                    bodyStarted.set(true);
                }
                output.accept(event, agentAiClient.json(snapshot));
            } else if (EVENT_PROGRESS.equals(event)) {
                forwardProgress(eventJson, bodyStarted.get(), output);
            } else if (EVENT_DELTA.equals(event)) {
                bodyStarted.set(true);
                output.accept(event, eventJson);
            } else if (EVENT_SOURCES.equals(event)) {
                output.accept(event, eventJson);
            }
        }, keepAlive);
    }

    private void forwardProgress(String eventJson, boolean bodyStarted, BiConsumer<String, String> output) {
        if (bodyStarted) {
            return;
        }
        String progressJson = agentAiClient.publicProgress(eventJson);
        if (progressJson != null) {
            output.accept(EVENT_PROGRESS, progressJson);
        }
    }

    @Scheduled(fixedDelay = RECOVERY_DELAY_MILLIS)
    void recoverUnfinished() {
        // 1. 整轮依赖不可用时让出后续调度机会。关闭新发送入口后仍继续收尾旧执行。
        if (recoveryRoundsToSkip > 0) {
            recoveryRoundsToSkip--;
            return;
        }
        long deadline = nanoTime.getAsLong() + TimeUnit.SECONDS.toNanos(RECOVERY_BUDGET_SECONDS);
        try {
            // 2. 从上轮游标接续，跑到表尾后回绕，给比当前批次更晚的轮次同等机会。
            List<AgentTurn> turns = agentTurnMapper.unfinished(recoveryCursor, RECOVERY_BATCH_SIZE);
            if (turns.isEmpty() && recoveryCursor != 0) {
                recoveryCursor = 0;
                turns = agentTurnMapper.unfinished(recoveryCursor, RECOVERY_BATCH_SIZE);
            }
            recoverBatch(turns, deadline);
        } catch (DataAccessException error) {
            LOG.warn("会话补偿暂时无法访问数据库，保留轮次等待后续扫描", error);
            backOffRecovery();
        }
    }

    private void recoverBatch(List<AgentTurn> turns, long deadline) {
        // 3. 在剩余预算内逐条恢复。单条传输失败只保留该轮，下次扫过时重查。
        boolean succeeded = turns.isEmpty();
        int attempted = 0;
        for (AgentTurn turn : turns) {
            if (deadline - nanoTime.getAsLong() <= 0) {
                break;
            }
            recoveryCursor = turn.getId();
            attempted++;
            try {
                recoverTurn(turn, deadline);
                succeeded = true;
                recoveryBackoffRounds = 0;
            } catch (RestClientException error) {
                // 上游未确认当前轮次的事实，保留本地状态，并继续查下一轮。
            }
        }
        if (attempted == turns.size() && turns.size() < RECOVERY_BATCH_SIZE) {
            recoveryCursor = 0;
        }
        // 4. 有一次成功查证就清除退避。所有已尝试的记录均失败时指数退避。
        if (succeeded) {
            recoveryBackoffRounds = 0;
        } else if (attempted > 0) {
            backOffRecovery();
        }
    }

    private void backOffRecovery() {
        recoveryBackoffRounds = Math.clamp(recoveryBackoffRounds * 2, 1, MAX_RECOVERY_SKIP_ROUNDS);
        recoveryRoundsToSkip = recoveryBackoffRounds;
    }

    private void recoverTurn(AgentTurn turn, long deadline) {
        if (turn.getExecutionId() != null) {
            recoverBound(turn, deadline);
            return;
        }
        PendingLookup prior = lookupPending(turn, deadline);
        if (prior.snapshot() != null) {
            AgentExecutionSnapshot snapshot = prior.snapshot();
            AgentTurn current = attach(turn, snapshot.executionId(), deadline);
            if (current.getExecutionId() != null) {
                reconcile(current, snapshot);
            }
        } else if (prior.expired()) {
            rejectUnbound(turn);
        }
    }

    private void recoverBound(AgentTurn turn, long deadline) {
        AgentExecutionSnapshot found = agentAiClient.findExecution(executionIdText(turn), remainingBudget(deadline));
        if (found == null) {
            // 上游明确确认执行不存在，只结束当前一轮，后续记录仍可恢复。
            AgentExecutionSnapshot missing = new AgentExecutionSnapshot(turn.getRequestId(), executionIdText(turn),
                    AgentTurnState.FAILED.getApiValue(), "", List.of(), null);
            saveTerminal(turn, missing, AgentTurnState.FAILED, EXECUTION_NOT_FOUND);
        } else {
            reconcile(turn, found);
        }
    }

    private PendingLookup lookupPending(AgentTurn turn, long deadline) {
        // 旧版上游只返回执行不存在，必须在查证开始前已过期，才能确定不再有新受理。
        boolean expiredBeforeLookup = acceptanceExpired(turn);
        try {
            AgentExecutionSnapshot snapshot =
                    agentAiClient.byRequest(turn.getRequestId(), turn.getAcceptBefore(), remainingBudget(deadline));
            return new PendingLookup(snapshot, snapshot == null && expiredBeforeLookup);
        } catch (AgentAiClient.AcceptanceExpired expired) {
            return new PendingLookup(null, true);
        }
    }

    private Duration remainingBudget(long deadline) {
        long remaining = deadline - nanoTime.getAsLong();
        if (remaining <= 0) {
            throw new RestClientException("AI execution budget exhausted");
        }
        return Duration.ofNanos(remaining);
    }

    private static boolean acceptanceExpired(AgentTurn turn) {
        return !OffsetDateTime.now(ZoneOffset.UTC).isBefore(turn.getAcceptBefore());
    }

    private AgentTurn attach(AgentTurn turn, String execution, long deadline) {
        agentTurnMapper.attach(turn.getRequestId(), Long.valueOf(execution));
        AgentTurn current = agentTurnMapper.byRequestId(turn.getRequestId());
        if (current.getExecutionId() == null && current.getStatus().isTerminal()) {
            // 取消或过期释放先于上游回包时，保留本地终态，在原预算内尽力停止迟到的执行。
            try {
                agentAiClient.stop(execution, remainingBudget(deadline));
            } catch (RestClientException error) {
                LOG.debug("未能确认迟到的 AI 执行已停止，executionId={}", execution);
            }
        }
        return current;
    }

    private AgentTurn rejectUnbound(AgentTurn turn) {
        return transactionTemplate.execute(transaction -> {
            if (agentTurnMapper.finishUnbound(
                    turn.getRequestId(), AgentTurnState.FAILED, "这次发送未受理，请重新发送。") == 1) {
                agentConversationMapper.touch(turn.getConversationId());
            }
            return agentTurnMapper.byRequestId(turn.getRequestId());
        });
    }

    private AgentExecutionSnapshot reconcile(AgentTurn turn, AgentExecutionSnapshot snapshot) {
        String code = snapshot.error() == null ? null : snapshot.error().code();
        // 上游已经清理正文时，网站不能保存一条成功的空答复。
        return switch (snapshot.status()) {
            case "completed" -> EXECUTION_TEXT_EXPIRED.equals(code)
                    ? saveTerminal(turn, snapshot, AgentTurnState.FAILED, EXECUTION_TEXT_EXPIRED)
                    : saveTerminal(turn, snapshot, AgentTurnState.COMPLETED, null);
            case "failed" -> saveTerminal(turn, snapshot, AgentTurnState.FAILED,
                    publicFailureCode(code));
            case "interrupted" -> saveTerminal(turn, snapshot, AgentTurnState.INTERRUPTED, null);
            default -> snapshot;
        };
    }

    private static String publicFailureCode(String code) {
        // V24 只允许网站失败码。流中断的具体语义保存在提示文案中。
        return MODEL_UNAVAILABLE.equals(code) ? MODEL_UNAVAILABLE : EXECUTION_FAILED;
    }

    private AgentExecutionSnapshot saveTerminal(AgentTurn turn, AgentExecutionSnapshot snapshot,
            AgentTurnState terminal, String errorCode) {
        return transactionTemplate.execute(transaction -> {
            // 终态与来源一起提交。若并发订阅已提交，直接读取网站保存的结果。
            int usageStatus = snapshot.usageStatus() == null || snapshot.usageStatus() == 0
                    ? 3 : snapshot.usageStatus();
            boolean textExpired = EXECUTION_TEXT_EXPIRED.equals(errorCode);
            String errorMes = terminalMessage(errorCode, snapshot.error());
            List<String> sources = textExpired ? List.of() : snapshot.sources();
            if (agentTurnMapper.saveTerminal(
                    turn.getRequestId(), Long.valueOf(snapshot.executionId()), snapshot.text(), sources, terminal,
                    errorMes, snapshot.inputTokens(), snapshot.outputTokens(), usageStatus, errorCode) == 1) {
                agentConversationMapper.touch(turn.getConversationId());
            }
            return persisted(agentTurnMapper.byRequestId(turn.getRequestId()));
        });
    }

    private static String terminalMessage(String code, AgentExecutionSnapshot.ExecutionError upstreamError) {
        if (code == null) {
            return null;
        }
        if (EXECUTION_TEXT_EXPIRED.equals(code)) {
            return "原回答已无法恢复。";
        }
        if (upstreamError != null && "MODEL_STREAM_INTERRUPTED".equals(upstreamError.code())) {
            return "模型输出已中断。";
        }
        return UNAVAILABLE;
    }

    private AgentExecutionSnapshot persisted(AgentTurn turn) {
        String code = turn.getErrorCode() == null ? EXECUTION_FAILED : turn.getErrorCode();
        AgentExecutionSnapshot.ExecutionError error = turn.getStatus() == AgentTurnState.FAILED
                ? new AgentExecutionSnapshot.ExecutionError(code, turn.getErrorMes(), turn.getRequestId()) : null;
        return new AgentExecutionSnapshot(turn.getRequestId(), executionIdText(turn),
                turn.getStatus().getApiValue(), turn.getAnswer(), turn.getSources(), error,
                turn.getInputTokens(), turn.getOutputTokens(), turn.getUsageStatus(), null, turn.getResponseKind());
    }

    private static AgentTurn matching(AgentTurn turn, Long conversation, String question) {
        if (turn == null || !turn.getConversationId().equals(conversation) || !turn.getQuestion().equals(question)
                || turn.isDeleted()) {
            throw new ApiException(ApiErrorCode.REQUEST_ID_CONFLICT, "请求编号已被使用。");
        }
        return turn;
    }

    private static String executionIdText(AgentTurn turn) {
        Long id = turn.getExecutionId();
        return id == null ? null : id.toString();
    }

    private static <T> T requireFound(T value) {
        if (value == null) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "会话或执行不存在。");
        }
        return value;
    }

    /**
     * 查证未绑定轮次时的上游核对结果。
     */
    private record PendingLookup(
            // 上游查回的执行快照，未找到时为空
            AgentExecutionSnapshot snapshot,

            // 是否已确认超过受理窗口且不会再产生新执行
            boolean expired) {}

    /**
     * 本地落库后的提交状态包装，用于区分首次尝试与幂等重放。
     */
    private record StoredSubmission(
            // 已持久化的问答轮次实体
            AgentTurn turn,

            // 是否由当前请求首次插入（首次建连失败可直接判离线）
            boolean firstAttempt) {}

    private static String boundedHistory(String text) {
        return boundedHistory(text, HISTORY_ASSISTANT_LENGTH_LIMIT);
    }

    private static String boundedHistory(String text, int limit) {
        int characters = text.codePointCount(0, text.length());
        if (characters <= limit) {
            return text;
        }
        return text.substring(0, text.offsetByCodePoints(0, limit));
    }
}
