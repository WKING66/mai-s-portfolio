package dev.amai.portfolio.knowledge.component;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpServer;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.VectorOverview;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.VectorStatus;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;

class KnowledgeVectorClientTest {
    @Test
    void readsThePythonPayloadAndMapsUnavailableResponses() throws IOException {
        byte[] payload = """
                {
                  "ragEnabled": true,
                  "status": "AVAILABLE",
                  "configuredSpace": null,
                  "activeSpace": {
                    "fingerprint": "test-fingerprint", "modelId": 7, "modelRevision": 9,
                    "modelKey": "embed-test", "dimensions": 2, "preprocessVersion": "knowledge-text-v1"
                  },
                  "storedSpaces": [{"fingerprint": "test-fingerprint", "documents": 3}],
                  "retrievableDocuments": 2
                }
                """.getBytes(StandardCharsets.UTF_8);
        HttpServer upstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        upstream.createContext("/internal/v1/knowledge/vector-space", exchange -> {
            try (exchange) {
                if (!"Bearer test-token".equals(exchange.getRequestHeaders().getFirst("Authorization"))) {
                    exchange.sendResponseHeaders(401, -1);
                    return;
                }
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, payload.length);
                exchange.getResponseBody().write(payload);
            }
        });
        upstream.start();
        try {
            String baseUrl = "http://127.0.0.1:" + upstream.getAddress().getPort();
            VectorOverview overview = new KnowledgeVectorClient(baseUrl, "test-token").overview();
            assertThat(overview.status()).isEqualTo(VectorStatus.AVAILABLE);
            assertThat(overview.activeSpace().modelRevision()).isEqualTo(9);
            assertThat(overview.storedSpaces().getFirst().documents()).isEqualTo(3);
            assertThat(overview.retrievableDocuments()).isEqualTo(2);
            assertThatThrownBy(() -> new KnowledgeVectorClient(baseUrl, "wrong-token").overview())
                    .isInstanceOfSatisfying(ApiException.class,
                            failure -> assertThat(failure.code()).isEqualTo(ApiErrorCode.KNOWLEDGE_UNAVAILABLE));
        } finally {
            upstream.stop(0);
        }
    }
}
