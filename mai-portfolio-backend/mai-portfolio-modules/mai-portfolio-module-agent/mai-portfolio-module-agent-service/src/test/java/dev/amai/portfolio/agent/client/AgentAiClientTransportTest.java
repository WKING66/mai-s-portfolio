package dev.amai.portfolio.agent.client;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.RestClientException;
import tools.jackson.databind.json.JsonMapper;

@Tag("slow")
class AgentAiClientTransportTest {
    private static final Duration CONTROL_BUDGET = Duration.ofSeconds(8);
    private static final String PATH = "/internal/v1/executions";
    private static final OffsetDateTime ACCEPT_BEFORE = OffsetDateTime.parse("2026-12-02T18:30:00+08:00");
    private static final String REQUEST_ID = "46abe276-08b6-4d59-8d3d-7822920dcfac";

    @Test
    void requestLookupSendsDeadlineAndOnlyRecognizesAuthoritativeErrors() throws IOException {
        HttpServer python = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicReference<String> query = new AtomicReference<>();
        python.createContext(PATH, exchange -> {
            query.set(URLDecoder.decode(exchange.getRequestURI().getRawQuery(), StandardCharsets.UTF_8));
            respond(exchange, 409, "{\"code\":\"ACCEPTANCE_EXPIRED\"}");
        });
        python.createContext(PATH + "/31", exchange -> respond(exchange, 404, "<html>gateway</html>"));
        python.createContext(PATH + "/32", exchange -> respond(exchange, 404, "{\"code\":\"EXECUTION_NOT_FOUND\"}"));
        python.start();
        try (AgentAiClient client = connectTo(python)) {
            assertThrows(AgentAiClient.AcceptanceExpired.class,
                    () -> client.byRequest(REQUEST_ID, ACCEPT_BEFORE, CONTROL_BUDGET));
            assertEquals("requestId=" + REQUEST_ID + "&acceptBefore=2026-12-02T18:30:00+08:00", query.get());
            assertThrows(HttpClientErrorException.NotFound.class,
                    () -> client.findExecution("31", Duration.ofSeconds(8)));
            assertNull(client.findExecution("32", Duration.ofSeconds(8)));
        } finally {
            python.stop(0);
        }
    }

    @Test
    void submitDistinguishesAuthorityFromTransientAndMalformedResponses() throws IOException {
        HttpServer python = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicInteger requests = new AtomicInteger();
        python.createContext(PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            switch (requests.getAndIncrement()) {
                case 0 -> respond(exchange, 409, "{\"code\":\"REQUEST_CONFLICT\"}");
                case 1 -> respond(exchange, 409, "{\"code\":\"ACCEPTANCE_EXPIRED\"}");
                case 2 -> respond(exchange, 503, "{\"code\":\"ACCEPTANCE_EXPIRED\"}");
                default -> respond(exchange, 404, "<html>gateway</html>");
            }
        });
        python.start();
        try (AgentAiClient client = connectTo(python)) {
            assertThrows(AgentAiClient.RequestConflict.class, () -> client.submit(submission(), CONTROL_BUDGET));
            assertThrows(AgentAiClient.AcceptanceExpired.class, () -> client.submit(submission(), CONTROL_BUDGET));
            assertThrows(HttpServerErrorException.ServiceUnavailable.class, () -> client.submit(submission(), CONTROL_BUDGET));
            assertThrows(HttpClientErrorException.NotFound.class, () -> client.submit(submission(), CONTROL_BUDGET));
            assertEquals(4, requests.get());
        } finally {
            python.stop(0);
        }
    }

    @Test
    void postWithLostResponseIsNeverReplayed() throws IOException {
        HttpServer python = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicInteger posts = new AtomicInteger();
        python.createContext(PATH, exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                posts.incrementAndGet();
            }
        });
        python.start();
        try (AgentAiClient client = connectTo(python)) {
            assertThrows(RestClientException.class, () -> client.submit(submission(), CONTROL_BUDGET));
            assertEquals(1, posts.get());
        } finally {
            python.stop(0);
        }
    }

    @Test
    @Timeout(12)
    void closedIdleControlConnectionIsReplacedWithoutRetry() throws Exception {
        CountDownLatch closeFirstConnection = new CountDownLatch(1);
        CountDownLatch firstConnectionClosed = new CountDownLatch(1);
        try (var listener = new ServerSocket(0, 2, InetAddress.getByName("127.0.0.1"));
                var executor = Executors.newVirtualThreadPerTaskExecutor();
                AgentAiClient client = connectTo(listener.getLocalPort())) {
            listener.setSoTimeout(4_000);
            Future<Void> server = executor.submit(() -> {
                try (Socket first = listener.accept()) {
                    writeKeepAliveSnapshot(first, "first");
                    assertTrue(closeFirstConnection.await(4, TimeUnit.SECONDS));
                }
                firstConnectionClosed.countDown();
                try (Socket second = listener.accept()) {
                    writeKeepAliveSnapshot(second, "second");
                }
                return null;
            });

            assertEquals("first", client.get("31").text());
            // 在校验阈值之后关闭 HTTP 对端，确保它没有用 Connection: close 提前通知客户端。
            Thread.sleep(Duration.ofMillis(1_250));
            closeFirstConnection.countDown();
            assertTrue(firstConnectionClosed.await(2, TimeUnit.SECONDS));
            assertEquals("second", client.get("31").text());
            server.get(2, TimeUnit.SECONDS);
        }
    }

    @Test
    @Timeout(85)
    void controlsTimeOutAtEightSecondsWhileHeartbeatsKeepStreamsAlivePastSixty() throws Exception {
        HttpServer python = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        CountDownLatch releaseSilentStream = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            python.setExecutor(executor);
            python.createContext(PATH, exchange -> serveTricklingControl(exchange));
            python.createContext(PATH + "/31/events", AgentAiClientTransportTest::serveLongStream);
            python.createContext(PATH + "/32/events", exchange -> serveIdleStream(exchange, releaseSilentStream));
            python.start();
            try (AgentAiClient client = connectTo(python)) {
                Future<?> longStream = executor.submit(() -> {
                    AtomicInteger beats = new AtomicInteger();
                    AtomicReference<String> event = new AtomicReference<>();
                    long start = System.nanoTime();
                    client.events("31", (name, text) -> event.set(name), beats::incrementAndGet);
                    assertElapsed(start, 60, 78);
                    assertEquals(8, beats.get());
                    assertEquals("terminal", event.get());
                });
                Future<?> idleStream = executor.submit(() -> {
                    long start = System.nanoTime();
                    assertThrows(RestClientException.class,
                            () -> client.events("32", (name, text) -> {}, () -> {}));
                    assertElapsed(start, 30, 38);
                });

                long start = System.nanoTime();
                assertThrows(RestClientException.class, () -> client.submit(submission(), CONTROL_BUDGET));
                assertElapsed(start, 7, 11);
                idleStream.get(40, TimeUnit.SECONDS);
                longStream.get(82, TimeUnit.SECONDS);
            } finally {
                releaseSilentStream.countDown();
                python.stop(0);
            }
        }
    }

    private static AgentAiClient connectTo(HttpServer python) {
        return connectTo(python.getAddress().getPort());
    }

    private static AgentAiClient connectTo(int port) {
        return new AgentAiClient("http://127.0.0.1:" + port, "test-token",
                JsonMapper.builder().build());
    }

    private static AgentAiClient.Submission submission() {
        return new AgentAiClient.Submission(REQUEST_ID, "问题", null, null, List.of(), ACCEPT_BEFORE);
    }

    private static void respond(HttpExchange exchange, int status, String content) throws IOException {
        try (exchange) {
            byte[] body = content.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, body.length);
            exchange.getResponseBody().write(body);
        }
    }

    private static void writeKeepAliveSnapshot(Socket socket, String text) throws IOException {
        socket.setSoTimeout(2_000);
        var request = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
        assertEquals("GET " + PATH + "/31 HTTP/1.1", request.readLine());
        String header;
        do {
            header = request.readLine();
        } while (header != null && !header.isEmpty());
        String body = "{\"executionId\":\"31\",\"status\":\"accepted\",\"text\":\"" + text + "\"}";
        String response = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: application/json\r\n"
                + "Connection: keep-alive\r\n"
                + "Content-Length: " + body.length() + "\r\n\r\n"
                + body;
        socket.getOutputStream().write(response.getBytes(StandardCharsets.US_ASCII));
    }

    private static void serveTricklingControl(HttpExchange exchange) throws IOException {
        try (exchange) {
            exchange.getRequestBody().readAllBytes();
            exchange.sendResponseHeaders(202, 0);
            for (int index = 0; index < 12; index++) {
                write(exchange, " ");
                Thread.sleep(Duration.ofSeconds(1));
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
    }

    private static void serveLongStream(HttpExchange exchange) throws IOException {
        try (exchange) {
            startStream(exchange);
            for (int heartbeat = 0; heartbeat < 8; heartbeat++) {
                write(exchange, ": keepalive\n\n");
                if (heartbeat < 7) {
                    Thread.sleep(Duration.ofSeconds(9));
                }
            }
            write(exchange, "event: terminal\ndata: {}\n\n");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
    }

    private static void serveIdleStream(HttpExchange exchange, CountDownLatch release) throws IOException {
        try (exchange) {
            startStream(exchange);
            // 即使收到半行，应用卡在 readLine 时也必须能在无后续字节时退出。
            write(exchange, ": partial heartbeat");
            release.await();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
    }

    private static void startStream(HttpExchange exchange) throws IOException {
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, 0);
    }

    private static void write(HttpExchange exchange, String content) throws IOException {
        exchange.getResponseBody().write(content.getBytes(StandardCharsets.UTF_8));
        exchange.getResponseBody().flush();
    }

    private static void assertElapsed(long start, long minimumSeconds, long maximumSeconds) {
        Duration elapsed = Duration.ofNanos(System.nanoTime() - start);
        assertTrue(elapsed.compareTo(Duration.ofSeconds(minimumSeconds)) >= 0, elapsed.toString());
        assertTrue(elapsed.compareTo(Duration.ofSeconds(maximumSeconds)) < 0, elapsed.toString());
    }
}
