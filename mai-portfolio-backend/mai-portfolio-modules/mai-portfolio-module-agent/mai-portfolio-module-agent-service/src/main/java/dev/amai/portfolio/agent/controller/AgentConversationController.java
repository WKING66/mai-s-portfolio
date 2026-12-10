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

    @GetMapping("/status")
    public R<AgentStatus> status() {
        return R.success(new AgentStatus(agentConversationService.enabled(), agentConversationService.offlineText()));
    }

    /** 访客入口开关和已发布的离线导览文案。 */
    public record AgentStatus(
            boolean enabled,

            String offlineText) {}

    @PostMapping("/conversations")
    @AnonymousConversation
    public R<ConversationId> create(HttpServletRequest request, HttpServletResponse response) {
        var owner = agentConversationOwnerResolver.resolve(request, response);
        return R.success(new ConversationId(agentConversationService.create(owner.key(), owner.anonymous())));
    }

    @GetMapping("/conversations")
    @SaCheckLogin
    public R<AgentConversationService.ConversationPage> list(
            @RequestParam(required = false) String cursor) {
        return R.success(agentConversationService.list(agentConversationOwnerResolver.accountOwner(), cursor == null ? null : positiveId(cursor)));
    }

    @PostMapping("/conversations/claim")
    @SaCheckLogin
    public R<ConversationId> claimAnonymous(HttpServletRequest request) {
        String id = agentConversationService.claimAnonymous(
                agentConversationOwnerResolver.visitorOwner(request), agentConversationOwnerResolver.accountOwner());
        return R.success(new ConversationId(id));
    }

    @GetMapping("/conversations/{id}")
    @AnonymousConversation
    public R<AgentConversationService.ConversationDetails> details(
            @PathVariable String id, HttpServletRequest request) {
        return R.success(agentConversationService.details(positiveId(id), agentConversationOwnerResolver.resolve(request, null).key()));
    }

    @PostMapping("/conversations/{id}/clear")
    @AnonymousConversation
    public R<AgentConversationService.ConversationDetails> clear(
            @PathVariable String id, HttpServletRequest request) {
        var owner = agentConversationOwnerResolver.resolve(request, null);
        return R.success(agentConversationService.clear(positiveId(id), owner.key()));
    }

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

    /** 通过原请求号停止本会话的发送，供浏览器尚未收到执行编号时使用。 */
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

    @GetMapping("/executions/{id}")
    @AnonymousConversation
    public R<AgentExecutionSnapshot> snapshot(@PathVariable String id, HttpServletRequest request) {
        var turn = agentConversationService.ownedExecution(positiveId(id), agentConversationOwnerResolver.resolve(request, null).key());
        return R.success(agentConversationService.snapshot(turn));
    }

    @GetMapping(value = "/executions/{id}/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    @AnonymousConversation
    public StreamingResponseBody events(@PathVariable String id, HttpServletRequest request,
            HttpServletResponse response) {
        var requestStart = chatTimingEnabled ? AgentStreamTiming.RequestStart.now() : null;
        var turn = agentConversationService.ownedExecution(positiveId(id), agentConversationOwnerResolver.resolve(request, null).key());
        streams.select(request);
        return output -> stream(output, response, false, requestStart, () -> turn);
    }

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
            // 断线只结束订阅，定时任务会补存执行终态。
            disconnected = true;
        } finally {
            if (timing != null) {
                timing.logFinished(disconnected);
            }
        }
    }
}
