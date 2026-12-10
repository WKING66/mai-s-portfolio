package dev.amai.portfolio.agent.client;

import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.RestClientException;
import tools.jackson.databind.json.JsonMapper;

class AgentAiClientProtectionTransportTest {
    private static final String REQUEST_ID = "46abe276-08b6-4d59-8d3d-7822920dcfac";
    private static final Duration BUDGET = Duration.ofSeconds(3);

    @ParameterizedTest
    @ValueSource(strings = {
        "{\"code\":\"MODEL_UNAVAILABLE\"}",
        "{\"code\":\"MODEL_UNAVAILABLE\",\"requestId\":\"46abe276-08b6-4d59-8d3d-7822920dcfac\"}"
    })
    void acceptsAuthorityWithMatchingOrAbsentRequestId(String body) throws Exception {
        HttpServer server = serveError(503, body);
        try (AgentAiClient client = client(server.getAddress().getPort())) {
            assertThatThrownBy(() -> client.submit(submission(), BUDGET))
                    .isInstanceOf(AgentAiClient.ModelUnavailable.class);
        } finally {
            server.stop(0);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "<html>proxy response</html>",
        "{\"code\":\"MODEL_UNAVAILABLE\",\"requestId\":\"46abe276-08b6-4d59-8d3d-7822920dcfad\"}",
        "{\"code\":\"DEPENDENCY_UNAVAILABLE\"}"
    })
    void leavesOther5xxResponsesUncertain(String body) throws Exception {
        HttpServer server = serveError(503, body);
        try (AgentAiClient client = client(server.getAddress().getPort())) {
            assertThatThrownBy(() -> client.submit(submission(), BUDGET))
                    .isInstanceOf(HttpServerErrorException.ServiceUnavailable.class);
        } finally {
            server.stop(0);
        }
    }

    @Test
    void leavesModelUnavailableErrorCodeUncertainOnNon503Response() throws Exception {
        HttpServer server = serveError(502, "{\"code\":\"MODEL_UNAVAILABLE\"}");
        try (AgentAiClient client = client(server.getAddress().getPort())) {
            assertThatThrownBy(() -> client.submit(submission(), BUDGET))
                    .isInstanceOf(HttpServerErrorException.BadGateway.class);
        } finally {
            server.stop(0);
        }
    }

    @Test
    void distinguishesRefusedConnectionFromReadTimeoutAfterPost() throws Exception {
        int unusedPort;
        try (var listener = new ServerSocket()) {
            listener.bind(new InetSocketAddress("127.0.0.1", 0));
            unusedPort = listener.getLocalPort();
        }
        try (AgentAiClient client = client(unusedPort)) {
            assertThatThrownBy(() -> client.submit(submission(), BUDGET))
                    .isInstanceOf(AgentAiClient.ConnectionNotEstablished.class);
        }

        var release = new CountDownLatch(1);
        var received = new CountDownLatch(1);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/executions", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                received.countDown();
                release.await(4, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        server.start();
        try (AgentAiClient client = client(server.getAddress().getPort())) {
            assertThatThrownBy(() -> client.submit(submission(), Duration.ofSeconds(1)))
                    .isInstanceOf(RestClientException.class)
                    .isNotInstanceOf(AgentAiClient.ConnectionNotEstablished.class)
                    .isNotInstanceOf(AgentAiClient.ModelUnavailable.class);
            org.assertj.core.api.Assertions.assertThat(received.getCount()).isZero();
        } finally {
            release.countDown();
            server.stop(0);
        }
    }

    private static HttpServer serveError(int status, String body) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/executions", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(status, bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
        server.start();
        return server;
    }

    private static AgentAiClient client(int port) {
        return new AgentAiClient("http://127.0.0.1:" + port, "transport-test", JsonMapper.builder().build());
    }

    private static AgentAiClient.Submission submission() {
        return new AgentAiClient.Submission(REQUEST_ID, "普通问题", null, null,
                List.of(), OffsetDateTime.now().plusMinutes(1));
    }
}
