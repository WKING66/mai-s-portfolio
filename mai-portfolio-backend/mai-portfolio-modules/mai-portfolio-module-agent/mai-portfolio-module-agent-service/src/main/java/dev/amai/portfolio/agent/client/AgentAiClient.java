package dev.amai.portfolio.agent.client;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.ACCEPTANCE_EXPIRED;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.CAPACITY_EXHAUSTED;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.EXECUTION_NOT_FOUND;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.REQUEST_CONFLICT;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.SSE_DATA_PREFIX;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.SSE_EVENT_PREFIX;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.amai.portfolio.agent.entity.AgentExecutionSnapshot;
import dev.amai.portfolio.agent.entity.AgentPublicProgress;
import dev.amai.portfolio.agent.entity.request.QuoteSource;
import jakarta.annotation.PreDestroy;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.ConnectException;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import org.apache.hc.client5.http.ConnectTimeoutException;
import org.apache.hc.client5.http.classic.methods.HttpUriRequestBase;
import org.apache.hc.client5.http.config.ConnectionConfig;
import org.apache.hc.client5.http.config.RequestConfig;
import org.apache.hc.client5.http.impl.classic.CloseableHttpClient;
import org.apache.hc.client5.http.impl.classic.HttpClients;
import org.apache.hc.client5.http.impl.io.PoolingHttpClientConnectionManagerBuilder;
import org.apache.hc.core5.http.ClassicHttpResponse;
import org.apache.hc.core5.http.ContentType;
import org.apache.hc.core5.http.io.entity.ByteArrayEntity;
import org.apache.hc.core5.http.io.entity.EntityUtils;
import org.apache.hc.core5.io.CloseMode;
import org.apache.hc.core5.util.TimeValue;
import org.apache.hc.core5.util.Timeout;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.MediaType;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestClientResponseException;
import org.springframework.web.util.DefaultUriBuilderFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * AI 执行协议的内部 HTTP 入口。调用方提供已校验的执行编号或原发送请求号。
 * 例如按请求号确认受理后，可以按执行编号订阅事件；传输失败时由调用方保留待确认状态。
 */
@Component
public class AgentAiClient implements AutoCloseable {
    private static final String MODEL_UNAVAILABLE = "MODEL_UNAVAILABLE";
    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(2);
    private static final Duration EXECUTION_READ_TIMEOUT = Duration.ofSeconds(8);
    private static final Duration SSE_IDLE_TIMEOUT = Duration.ofSeconds(45);
    private static final Duration SETTINGS_CONNECT_TIMEOUT = Duration.ofSeconds(3);
    private static final Duration SETTINGS_READ_TIMEOUT = Duration.ofSeconds(5);
    private static final Duration MODEL_PROBE_READ_TIMEOUT = Duration.ofSeconds(15);

    private static final String PATH = "/internal/v1/executions";
    private static final String SETTINGS_PATH = "/internal/v1/settings";
    private static final String CATALOG_PATH = SETTINGS_PATH + "/catalog";
    private static final ParameterizedTypeReference<Map<String, Object>> SETTINGS_TYPE =
            new ParameterizedTypeReference<>() {};

    private final CloseableHttpClient executionHttpClient;

    private final CloseableHttpClient sseHttpClient;

    private final ScheduledThreadPoolExecutor executionTimeouts;

    private final DefaultUriBuilderFactory executionUris;

    private final RestClient settingsClient;

    private final RestClient modelProbeClient;

    private final String authorization;

    private final boolean configured;

    private final JsonMapper jsonMapper;

    public AgentAiClient(@Value("${site-guide.ai-base-url}") String baseUrl,
            @Value("${site-guide.ai-server-token:}") String token, JsonMapper jsonMapper) {
        this.executionHttpClient = executionClient(EXECUTION_READ_TIMEOUT);
        this.sseHttpClient = executionClient(SSE_IDLE_TIMEOUT);
        this.executionTimeouts = new ScheduledThreadPoolExecutor(
                1, Thread.ofPlatform().daemon().name("agent-control-timeout").factory());
        this.executionTimeouts.setRemoveOnCancelPolicy(true);
        this.executionUris = new DefaultUriBuilderFactory(baseUrl);
        this.authorization = "Bearer " + token;
        HttpClient settingsHttpClient = HttpClient.newBuilder().connectTimeout(SETTINGS_CONNECT_TIMEOUT).build();
        this.settingsClient = createSettingsClient(baseUrl, token, settingsHttpClient, SETTINGS_READ_TIMEOUT);
        this.modelProbeClient = createSettingsClient(baseUrl, token, settingsHttpClient, MODEL_PROBE_READ_TIMEOUT);
        this.configured = !baseUrl.isBlank() && !token.isBlank();
        this.jsonMapper = jsonMapper;
    }

    private static CloseableHttpClient executionClient(Duration readTimeout) {
        return HttpClients.custom()
                .setConnectionManager(PoolingHttpClientConnectionManagerBuilder.create()
                        .setDefaultConnectionConfig(ConnectionConfig.custom()
                                .setConnectTimeout(Timeout.of(CONNECT_TIMEOUT))
                                .setSocketTimeout(Timeout.of(readTimeout))
                                // 租用前检查已闲置的连接，避免把新请求发给已关闭连接的上游。
                                .setValidateAfterInactivity(TimeValue.ofSeconds(1))
                                .build())
                        // 业务并发由网站的流执行器控制，客户端连接池不另设更低的上限。
                        .setMaxConnTotal(Integer.MAX_VALUE)
                        .setMaxConnPerRoute(Integer.MAX_VALUE)
                        .build())
                .setDefaultRequestConfig(RequestConfig.custom()
                        .setConnectionRequestTimeout(Timeout.of(CONNECT_TIMEOUT))
                        .setResponseTimeout(Timeout.of(readTimeout))
                        .build())
                // 空闲驱逐阈值低于上游 5 秒的 Keep-Alive，且保持控制请求只发送一次。
                .evictExpiredConnections()
                .evictIdleConnections(TimeValue.ofSeconds(3))
                .disableAutomaticRetries()
                .disableRedirectHandling()
                .build();
    }

    private static RestClient createSettingsClient(String baseUrl, String token, HttpClient settingsHttpClient,
            Duration readTimeout) {
        var factory = new JdkClientHttpRequestFactory(settingsHttpClient);
        factory.setReadTimeout(readTimeout);
        return RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(factory)
                .defaultHeaders(headers -> headers.setBearerAuth(token))
                .build();
    }

    public boolean isConfigured() {
        return configured;
    }

    public Map<String, Object> readCatalog() {
        return settingsClient.get().uri(CATALOG_PATH).retrieve().body(SETTINGS_TYPE);
    }

    public Map<String, Object> readCatalog(String operation, Object... uriVariables) {
        return settingsClient.get().uri(CATALOG_PATH + operation, uriVariables)
                .retrieve().body(SETTINGS_TYPE);
    }

    public Map<String, Object> writeCatalog(HttpMethod method, String operation,
            Map<String, Object> request, Object... uriVariables) {
        return settingsClient.method(method).uri(CATALOG_PATH + operation, uriVariables)
                .contentType(MediaType.APPLICATION_JSON)
                .body(request)
                .retrieve().body(SETTINGS_TYPE);
    }

    public Map<String, Object> testModel(long modelId) {
        // 首包后模型还可能在推理，等待 Python 返回正文验证结果。
        return modelProbeClient.post().uri(CATALOG_PATH + "/models/{id}/test", modelId)
                .retrieve().body(SETTINGS_TYPE);
    }

    public Map<String, Object> deleteCatalog(String operation, long id) {
        // DELETE 只发送路径参数。校验删除回执后只转交协议字段。
        JsonNode result = settingsClient.delete().uri(CATALOG_PATH + operation, id)
                .retrieve().body(JsonNode.class);
        if (result == null || !result.path("id").isIntegralNumber() || !result.path("id").canConvertToLong()
                || result.path("id").longValue() != id || !result.path("deleted").isBoolean()
                || !result.path("deleted").booleanValue()) {
            throw new RestClientException("AI catalog deletion has invalid response fields");
        }
        return Map.of("id", id, "deleted", true);
    }

    /**
     * 用原请求号和初次发送的受理期限提交一次。例如查证旧轮次后，使用发送链剩余预算继续提交。
     *
     * @param submission 已通过校验的发送参数
     * @param budget 本次允许使用的剩余预算
     * @return 上游确认的执行编号及状态
     * @throws RestClientException 传输结果未知，或上游明确返回业务拒绝
     */
    public Accepted submit(Submission submission, Duration budget) {
        HttpUriRequestBase request = request(HttpMethod.POST, PATH);
        try {
            request.setEntity(new ByteArrayEntity(jsonMapper.writeValueAsBytes(submission), ContentType.APPLICATION_JSON));
            return control(request, budget, Accepted.class);
        } catch (HttpClientErrorException error) {
            throw submissionFailure(error, rejectionCode(error, submission.requestId()));
        } catch (HttpServerErrorException error) {
            if (error.getStatusCode().value() == 503
                    && MODEL_UNAVAILABLE.equals(rejectionCode(error, submission.requestId()))) {
                throw new ModelUnavailable(error);
            }
            throw error;
        } catch (JacksonException error) {
            throw new RestClientException("Cannot encode AI execution submission", error);
        }
    }

    private static RestClientException submissionFailure(HttpClientErrorException error, String code) {
        if (error.getStatusCode().value() == 409) {
            if (ACCEPTANCE_EXPIRED.equals(code)) {
                return new AcceptanceExpired(error);
            }
            if (REQUEST_CONFLICT.equals(code)) {
                return new RequestConflict(error);
            }
        }
        if (error.getStatusCode().value() == 429 && CAPACITY_EXHAUSTED.equals(code)) {
            return new CapacityRejected(error);
        }
        return error;
    }

    /** 上游在同一次 HTTP 请求中确认没有可用模型。 */
    public static final class ModelUnavailable extends RestClientException {
        public ModelUnavailable(Throwable cause) {
            super("AI models unavailable", cause);
        }
    }

    /** 本次请求尚未建立到上游的连接，未能交付请求。 */
    public static final class ConnectionNotEstablished extends RestClientException {
        public ConnectionNotEstablished(Throwable cause) {
            super("AI connection was not established", cause);
        }
    }

    public static final class CapacityRejected extends RestClientException {
        public CapacityRejected(Throwable cause) {
            super("AI execution capacity exhausted", cause);
        }
    }

    public static final class AcceptanceExpired extends RestClientException {
        public AcceptanceExpired(Throwable cause) {
            super("AI execution acceptance expired", cause);
        }
    }

    public static final class RequestConflict extends RestClientException {
        public RequestConflict(Throwable cause) {
            super("AI execution request ID conflicts", cause);
        }
    }

    /**
     * 按请求号查证受理结果，例如补偿尚未绑定执行编号的待确认轮次。
     *
     * @param requestId 原轮次请求号
     * @param acceptBefore 网站记录的原始受理期限，使用带时区的 ISO-8601 值
     * @param budget 本次允许使用的剩余预算
     * @return 已确认的执行快照，或上游明确返回执行不存在时的 {@code null}
     * @throws AcceptanceExpired 上游确认请求已过期且未受理
     * @throws RestClientException 上游响应无法证明受理结果
     */
    public AgentExecutionSnapshot byRequest(String requestId, OffsetDateTime acceptBefore, Duration budget) {
        HttpUriRequestBase request = request(
                HttpMethod.GET, PATH + "?requestId={id}&acceptBefore={deadline}", requestId,
                DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(acceptBefore));
        return lookup(request, requestId, budget);
    }

    /**
     * 按执行编号核对上游状态，例如补偿已绑定执行的轮次。
     *
     * @param executionId 网站已绑定的执行编号
     * @param budget 本次允许使用的剩余预算
     * @return 执行快照，仅在上游明确返回 HTTP 404 且错误码为 EXECUTION_NOT_FOUND 时返回 {@code null}
     * @throws RestClientException 网络故障、网关错误或其他无法确认执行状态的响应
     */
    public AgentExecutionSnapshot findExecution(String executionId, Duration budget) {
        return lookup(request(HttpMethod.GET, PATH + "/{id}", executionId), null, budget);
    }

    private AgentExecutionSnapshot lookup(HttpUriRequestBase request, String requestId, Duration budget) {
        try {
            return control(request, budget, AgentExecutionSnapshot.class);
        } catch (HttpClientErrorException error) {
            String code = rejectionCode(error, requestId);
            if (error.getStatusCode().value() == 404 && EXECUTION_NOT_FOUND.equals(code)) {
                return null;
            }
            if (requestId != null && error.getStatusCode().value() == 409 && ACCEPTANCE_EXPIRED.equals(code)) {
                throw new AcceptanceExpired(error);
            }
            throw error;
        }
    }

    private String rejectionCode(RestClientResponseException error, String requestId) {
        try {
            AgentExecutionSnapshot.ExecutionError rejection = jsonMapper.readValue(
                    error.getResponseBodyAsByteArray(), AgentExecutionSnapshot.ExecutionError.class);
            // 上游通用错误可省略请求号。代理 HTML 或其他请求的错误不能当成权威业务结果。
            if (rejection != null
                    && (requestId == null || rejection.requestId() == null || requestId.equals(rejection.requestId()))) {
                return rejection.code();
            }
        } catch (JacksonException invalidResponse) {
            return null;
        }
        return null;
    }

    public AgentExecutionSnapshot get(String executionId) {
        return control(request(HttpMethod.GET, PATH + "/{id}", executionId),
                EXECUTION_READ_TIMEOUT, AgentExecutionSnapshot.class);
    }

    public AgentExecutionSnapshot stop(String executionId) {
        return stop(executionId, EXECUTION_READ_TIMEOUT);
    }

    /** 按调用链剩余预算通知上游停止执行，例如停止取消后才返回编号的执行。 */
    public AgentExecutionSnapshot stop(String executionId, Duration budget) {
        AgentExecutionSnapshot stopped = control(request(HttpMethod.POST, PATH + "/{id}/stop", executionId),
                budget, AgentExecutionSnapshot.class);
        if (!executionId.equals(stopped.executionId()) || stopped.status() == null || stopped.text() == null) {
            throw new RestClientException("AI stop response has invalid execution fields");
        }
        return stopped;
    }

    private HttpUriRequestBase request(HttpMethod method, String path, Object... variables) {
        var request = new HttpUriRequestBase(method.name(), executionUris.expand(path, variables));
        request.setHeader(HttpHeaders.AUTHORIZATION, authorization);
        return request;
    }

    private <T> T control(HttpUriRequestBase request, Duration budget, Class<T> responseType) {
        Duration timeout = budget.compareTo(EXECUTION_READ_TIMEOUT) < 0 ? budget : EXECUTION_READ_TIMEOUT;
        if (timeout.isZero() || timeout.isNegative()) {
            throw new RestClientException("AI execution budget exhausted");
        }
        // 控制请求的预算覆盖正文。即使上游持续缓慢写字节，到期也取消连接上的本次请求。
        ScheduledFuture<?> cancellation = executionTimeouts.schedule(
                (Runnable) request::cancel, timeout.toNanos(), TimeUnit.NANOSECONDS);
        try {
            return executionHttpClient.execute(request, response -> decodeControl(response, responseType));
        } catch (ConnectException | ConnectTimeoutException error) {
            throw new ConnectionNotEstablished(error);
        } catch (IOException | JacksonException error) {
            throw new RestClientException("AI execution control request failed", error);
        } finally {
            cancellation.cancel(false);
        }
    }

    private <T> T decodeControl(ClassicHttpResponse response, Class<T> responseType) throws IOException {
        byte[] body = response.getEntity() == null ? new byte[0] : EntityUtils.toByteArray(response.getEntity());
        HttpStatusCode status = HttpStatusCode.valueOf(response.getCode());
        if (status.is4xxClientError()) {
            throw HttpClientErrorException.create(
                    status, response.getReasonPhrase(), HttpHeaders.EMPTY, body, StandardCharsets.UTF_8);
        }
        if (!status.is2xxSuccessful()) {
            throw HttpServerErrorException.create(
                    status, response.getReasonPhrase(), HttpHeaders.EMPTY, body, StandardCharsets.UTF_8);
        }
        T value = jsonMapper.readValue(body, responseType);
        if (value == null) {
            throw new RestClientException("AI execution response has no body");
        }
        return value;
    }

    /**
     * 订阅已受理执行的上游事件。例如模型思考时仍将 Python 心跳转交给下游。
     *
     * @param executionId 已绑定的执行编号
     * @param receive 接受事件名和事件正文
     * @param keepAlive 接受上游注释行
     * @throws RestClientException 上游拒绝开流或在读空闲期限内没有送达任何字节
     */
    public void events(String executionId, BiConsumer<String, String> receive, Runnable keepAlive) {
        HttpUriRequestBase request = request(HttpMethod.GET, PATH + "/{id}/events", executionId);
        request.setHeader(HttpHeaders.ACCEPT, MediaType.TEXT_EVENT_STREAM_VALUE);
        request.setHeader(HttpHeaders.ACCEPT_ENCODING, "identity");
        try (ClassicHttpResponse response = sseHttpClient.executeOpen(null, request, null)) {
            try {
                if (!HttpStatusCode.valueOf(response.getCode()).is2xxSuccessful() || response.getEntity() == null) {
                    throw new RestClientException("AI execution stream unavailable");
                }
                readEvents(response, receive, keepAlive);
            } catch (IOException | RuntimeException error) {
                // 下游取消或读空闲时丢弃连接，避免关闭响应时继续等待上游正文。
                request.cancel();
                throw error;
            }
        } catch (IOException error) {
            throw new RestClientException("AI execution stream read failed", error);
        }
    }

    private static void readEvents(ClassicHttpResponse response, BiConsumer<String, String> receive,
            Runnable keepAlive) throws IOException {
        // 空行才是事件边界。外层持有响应，读取失败时先取消连接，再释放响应和流。
        var reader = new BufferedReader(new InputStreamReader(response.getEntity().getContent(), StandardCharsets.UTF_8));
        String event = null;
        var data = new StringBuilder();
        String line;
        while ((line = reader.readLine()) != null) {
            if (line.isEmpty()) {
                dispatchEvent(event, data, receive);
                event = null;
                data.setLength(0);
            } else if (line.startsWith(":")) {
                keepAlive.run();
            } else if (line.startsWith(SSE_EVENT_PREFIX)) {
                event = line.substring(SSE_EVENT_PREFIX.length());
            } else if (line.startsWith(SSE_DATA_PREFIX)) {
                if (!data.isEmpty()) {
                    data.append('\n');
                }
                data.append(line.substring(SSE_DATA_PREFIX.length()));
            }
        }
    }

    private static void dispatchEvent(String event, StringBuilder data, BiConsumer<String, String> receive) {
        if (event != null && !data.isEmpty()) {
            receive.accept(event, data.toString());
        }
    }

    @Override
    @PreDestroy
    public void close() {
        executionHttpClient.close(CloseMode.IMMEDIATE);
        sseHttpClient.close(CloseMode.IMMEDIATE);
        executionTimeouts.shutdownNow();
    }

    /** 以快照同一规则校验 AI 进度，非法事件丢弃，其余上游字段不进入网站流。 */
    public String publicProgress(String data) {
        try {
            AgentPublicProgress progress = AgentPublicProgress.fromJson(jsonMapper.readTree(data));
            return progress == null ? null : json(progress);
        } catch (JacksonException error) {
            return null;
        }
    }

    public String json(Object value) {
        return jsonMapper.writeValueAsString(value);
    }

    public AgentExecutionSnapshot snapshot(String data) {
        return jsonMapper.readValue(data, AgentExecutionSnapshot.class);
    }

    /**
     * AI 服务受理执行请求后返回的收据。
     */
    public record Accepted(
            // 上游分配的执行编号
            String executionId,

            // 受理时的初始执行状态
            String status) {}

    /**
     * 发送给 AI 服务的单条历史对话轮次上下文。
     */
    public record History(
            // 对话角色（user / assistant）
            String role,

            // 历史消息文本（助手回复已按上限截断）
            String text) {}

    /**
     * 网站后端向 AI 服务提交新执行时的请求载荷。
     */
    public record Submission(
            // 客户端幂等请求号
            String requestId,

            // 用户当前提问正文
            String question,

            // 可选的独立划词摘录文本
            @JsonInclude(JsonInclude.Include.NON_NULL)
            String quote,

            // 可选的摘录来源元信息
            @JsonInclude(JsonInclude.Include.NON_NULL)
            QuoteSource source,

            // 按时间正序排列的近期已完成与访客主动中止对话历史
            List<History> history,

            // 本次提交的受理截止时间（UTC），超时后上游须拒绝受理
            OffsetDateTime acceptBefore) {}
}
