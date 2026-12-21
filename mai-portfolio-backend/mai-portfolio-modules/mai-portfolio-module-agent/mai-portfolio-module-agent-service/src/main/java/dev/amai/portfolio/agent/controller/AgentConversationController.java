package dev.amai.portfolio.agent.controller;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.API_PATH;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EVENT_ACCEPTED;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.IDENTIFIER_PATTERN;

import cn.dev33.satoken.annotation.SaCheckLogin;
import dev.amai.portfolio.agent.component.AgentConversationOwnerResolver;
import dev.amai.portfolio.agent.component.AgentEventWriter;
import dev.amai.portfolio.agent.component.AgentStreamExecutor;
import dev.amai.portfolio.agent.component.AgentStreamTiming;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentTurn;
import dev.amai.portfolio.agent.entity.request.SubmitRequest;
import dev.amai.portfolio.agent.entity.vo.ConversationId;
import dev.amai.portfolio.agent.service.AgentConversationService;
import dev.amai.portfolio.common.R;
import dev.amai.portfolio.system.api.AnonymousConversation;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Pattern;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.function.BiConsumer;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.transaction.TransactionException;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;
import tools.jackson.databind.json.JsonMapper;

@RestController
@RequestMapping(API_PATH)
public class AgentConversationController {
    private final AgentConversationService agentConversationService;

    private final AgentConversationOwnerResolver agentConversationOwnerResolver;

    private final AgentStreamExecutor streams;

    private final JsonMapper jsonMapper;

    private final boolean chatTimingEnabled;

    public AgentConversationController(AgentConversationService agentConversationService,
            AgentConversationOwnerResolver agentConversationOwnerResolver, AgentStreamExecutor streams,
            JsonMapper jsonMapper, @Value("${site-guide.chat-timing.enabled:false}") boolean chatTimingEnabled) {
        this.agentConversationService = agentConversationService;
        this.agentConversationOwnerResolver = agentConversationOwnerResolver;
        this.streams = streams;
        this.jsonMapper = jsonMapper;
        this.chatTimingEnabled = chatTimingEnabled;
    }

    @Operation(summary = "查询数字人访客入口状态",
            description = "返回数字人开关、离线导览文案及当前身份的滚动 24 小时个人额度。")
    @GetMapping("/status")
    public R<AgentConversationService.AgentStatus> status(HttpServletRequest request, HttpServletResponse response) {
        // 响应包含请求身份的用量，浏览器和代理都不得缓存后复用于其他身份。
        response.setHeader(HttpHeaders.CACHE_CONTROL, CacheControl.noStore().getHeaderValue());
        var owner = agentConversationOwnerResolver.resolveExisting(request);
        return R.success(agentConversationService.status(owner.key(), owner.anonymous()));
    }

    @Operation(summary = "创建或复用数字人会话",
            description = "登录账号创建新会话；匿名访客若已有归属会话则复用原会话，尚无身份 Cookie 时自动签发。")
    @PostMapping("/conversations")
    @AnonymousConversation
    public R<ConversationId> create(HttpServletRequest request, HttpServletResponse response) {
        var owner = agentConversationOwnerResolver.resolve(request, response);
        return R.success(new ConversationId(agentConversationService.create(owner.key(), owner.anonymous())));
    }

    @Operation(summary = "分页查询登录账号会话列表",
            description = "仅登录用户可用，按游标倒序返回当前账号的历史会话摘要。")
    @GetMapping("/conversations")
    @SaCheckLogin
    public R<AgentConversationService.ConversationPage> list(
            @RequestParam(required = false) String cursor) {
        return R.success(agentConversationService.list(agentConversationOwnerResolver.accountOwner(), cursor == null ? null : positiveId(cursor)));
    }

    @Operation(summary = "认领匿名访客会话",
            description = "登录用户认领当前浏览器匿名 Cookie 关联的会话并归入账号历史；无待认领会话时返回空 ID。")
    @PostMapping("/conversations/claim")
    @SaCheckLogin
    public R<ConversationId> claimAnonymous(HttpServletRequest request) {
        String id = agentConversationService.claimAnonymous(
                agentConversationOwnerResolver.visitorOwner(request), agentConversationOwnerResolver.accountOwner());
        return R.success(new ConversationId(id));
    }

    @Operation(summary = "读取会话详情与历史轮次",
            description = "归属校验后返回最近 10 轮，传入 before 游标读取更早的 10 轮，直到读完已保留且未删除的轮次。编号无效或无权访问返回 404。")
    @GetMapping("/conversations/{id}")
    @AnonymousConversation
    public R<AgentConversationService.ConversationDetails> details(
            @PathVariable String id, @RequestParam(required = false) String before, HttpServletRequest request) {
        return R.success(agentConversationService.details(positiveId(id),
                agentConversationOwnerResolver.resolve(request, null).key(), before == null ? null : positiveId(before)));
    }

    @Operation(summary = "清空会话聊天内容",
            description = "清空指定会话的历史轮次但保留会话记录；若会话存在进行中的生成轮次则返回 409。")
    @PostMapping("/conversations/{id}/clear")
    @AnonymousConversation
    public R<AgentConversationService.ConversationDetails> clear(
            @PathVariable String id, HttpServletRequest request) {
        var owner = agentConversationOwnerResolver.resolve(request, null);
        return R.success(agentConversationService.clear(positiveId(id), owner.key()));
    }

    @Operation(summary = "提交单轮问答并订阅 SSE 回答流",
            description = "按 requestId 幂等受理提问并通过 text/event-stream 推送 accepted/progress/sources/delta/snapshot/terminal 事件；静态命中（FAQ/黑名单）直接落完成态，accepted 的 executionId 可为空并随后推送 snapshot 与 terminal；专用流线程满载或业务拒绝在开流前返回 JSON 错误。")
    @ApiResponse(responseCode = "503",
            description = "MODEL_UNAVAILABLE 或 AGENT_OFFLINE 表示本轮已失败，可展示离线导览。AGENT_UNAVAILABLE 表示服务暂不可用或受理结果待确认。",
            content = @Content(mediaType = MediaType.APPLICATION_JSON_VALUE, schema = @Schema(implementation = R.class)))
    @PostMapping(value = "/conversations/{id}/turns", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    @AnonymousConversation
    public StreamingResponseBody submit(@PathVariable String id,
            @Valid @RequestBody SubmitRequest input, HttpServletRequest request, HttpServletResponse response) {
        var requestStart = chatTimingEnabled ? AgentStreamTiming.RequestStart.now() : null;
        var owner = agentConversationOwnerResolver.resolve(request, null);
        long conversationId = positiveId(id);
        streams.select(request);
        // 专用线程可用后才开始受理。拒绝时响应尚未开流，可返回原业务状态码。
        return output -> streams.runSubmission(() -> stream(output, response, true, requestStart,
                () -> agentConversationService.submit(conversationId, owner.key(), owner.anonymous(), input)));
    }

    @Operation(summary = "按请求号查询已保存轮次",
            description = "用于断流后查证原请求，按会话归属及逻辑删除状态过滤；无权访问或不存在返回 404。")
    @GetMapping("/conversations/{id}/turns/{requestId}")
    @AnonymousConversation
    public R<AgentConversationService.TurnView> readTurn(
            @PathVariable String id, @PathVariable @Pattern(regexp = IDENTIFIER_PATTERN) String requestId,
            HttpServletRequest request) {
        AgentConversationOwnerResolver.Owner owner = agentConversationOwnerResolver.resolve(request, null);
        return R.success(agentConversationService.readTurn(
                positiveId(id), owner.key(), requestId.toLowerCase(Locale.ROOT)));
    }

    @Operation(summary = "按请求号取消本会话轮次",
            description = "供浏览器在尚未收到执行编号时按 requestId 取消轮次（不检查正文是否已输出；未绑定直接中断，已绑定尝试通知上游停止）；数据库不可用时返回 503 AGENT_UNAVAILABLE。")
    @PostMapping("/conversations/{id}/turns/{requestId}/cancel")
    @AnonymousConversation
    public R<AgentConversationService.Cancellation> cancel(
            @PathVariable String id, @PathVariable @Pattern(regexp = IDENTIFIER_PATTERN) String requestId,
            HttpServletRequest request) {
        AgentConversationOwnerResolver.Owner owner = agentConversationOwnerResolver.resolve(request, null);
        try {
            return R.success(agentConversationService.cancel(
                    positiveId(id), owner.key(), requestId.toLowerCase(Locale.ROOT)));
        } catch (DataAccessException | TransactionException error) {
            throw new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, "暂时无法确认取消结果，请稍后重试。");
        }
    }

    @Operation(summary = "查询单次执行快照",
            description = "校验归属后返回指定执行编号的当前状态、已生成正文、引用来源与错误信息。")
    @GetMapping("/executions/{id}")
    @AnonymousConversation
    public R<AgentExecutionSnapshot> snapshot(@PathVariable String id, HttpServletRequest request) {
        var turn = agentConversationService.ownedExecution(positiveId(id), agentConversationOwnerResolver.resolve(request, null).key());
        return R.success(agentConversationService.snapshot(turn));
    }

    @Operation(summary = "续订执行 SSE 事件流",
            description = "校验归属后以 text/event-stream 续订指定执行；已落库终态直接重放 terminal，进行中则转发实时增量。")
    @GetMapping(value = "/executions/{id}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    @AnonymousConversation
    public StreamingResponseBody events(@PathVariable String id, HttpServletRequest request,
            HttpServletResponse response) {
        var requestStart = chatTimingEnabled ? AgentStreamTiming.RequestStart.now() : null;
        var turn = agentConversationService.ownedExecution(positiveId(id), agentConversationOwnerResolver.resolve(request, null).key());
        streams.select(request);
        return output -> stream(output, response, false, requestStart, () -> turn);
    }

    @Operation(summary = "停止正在生成的执行",
            description = "校验归属后通知上游停止生成并按上游实际返回状态对账落库（已终态保留原终态，不保证结果必为中断），返回当前执行快照。")
    @PostMapping("/executions/{id}/stop")
    @AnonymousConversation
    public R<AgentExecutionSnapshot> stop(@PathVariable String id, HttpServletRequest request) {
        var turn = agentConversationService.ownedExecution(positiveId(id), agentConversationOwnerResolver.resolve(request, null).key());
        return R.success(agentConversationService.stop(turn));
    }

    private static long positiveId(String id) {
        try {
            long parsed = Long.parseLong(id);
            if (parsed > 0) {
                return parsed;
            }
        } catch (NumberFormatException ignored) {
            // 旧会话编号和无效编号统一按不存在处理，浏览器可用访客 Cookie 找回当前会话。
        }
        throw new ApiException(ApiErrorCode.NOT_FOUND, "会话或执行不存在。");
    }

    private void stream(OutputStream output, HttpServletResponse response, boolean sendReceipt,
            AgentStreamTiming.RequestStart requestStart, Supplier<AgentTurn> loadTurn) {
        long workerStart = requestStart == null ? 0 : System.nanoTime();
        var turn = loadTurn.get();
        response.setContentType(MediaType.TEXT_EVENT_STREAM_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.setHeader(HttpHeaders.CACHE_CONTROL, CacheControl.noStore().getHeaderValue());
        response.setHeader("X-Accel-Buffering", "no");

        var writer = new AgentEventWriter(output, response);
        var timing = requestStart != null
                ? new AgentStreamTiming(writer, jsonMapper, turn, sendReceipt, requestStart, workerStart) : null;
        BiConsumer<String, String> writeEvent = timing == null ? writer::write : timing::write;
        boolean disconnected = false;
        try {
            if (sendReceipt) {
                var receipt = agentConversationService.receipt(turn);
                writeEvent.accept(EVENT_ACCEPTED, jsonMapper.writeValueAsString(receipt));
            }
            agentConversationService.events(turn, writeEvent, writer::keepAlive);
        } catch (AgentEventWriter.Disconnected ignored) {
            // 断线结束本次订阅并关闭上游 SSE 响应。执行继续由 AI 托管，终态可通过续订或补存找回。
            disconnected = true;
        } finally {
            if (timing != null) {
                timing.logFinished(disconnected);
            }
        }
    }
}
