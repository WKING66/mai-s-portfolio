package dev.amai.portfolio.knowledge.component;

import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.VectorOverview;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

/**
 * 用站间令牌读取 AI Server 向量状态。仅供已授权的管理端使用，响应不包含供应方凭据。
 * 连接、HTTP 或协议故障统一报告 KNOWLEDGE_UNAVAILABLE。
 */
@Component
public class KnowledgeVectorClient {
    private final RestClient restClient;
    private final boolean configured;

    public KnowledgeVectorClient(@Value("${site-guide.ai-base-url}") String baseUrl,
            @Value("${site-guide.ai-server-token:}") String token) {
        HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
        var requestFactory = new JdkClientHttpRequestFactory(httpClient);
        requestFactory.setReadTimeout(Duration.ofSeconds(6));
        restClient = RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .defaultHeaders(headers -> headers.setBearerAuth(token))
                .build();
        configured = !baseUrl.isBlank() && !token.isBlank();
    }

    /** 读取活动空间及实际文档计数，例如指纹变化时返回 CONFIGURATION_CHANGED。 */
    public VectorOverview overview() {
        if (configured) {
            try {
                VectorOverview vectorOverview = restClient.get().uri("/internal/v1/knowledge/vector-space")
                        .retrieve()
                        .body(VectorOverview.class);
                if (vectorOverview != null && vectorOverview.status() != null && vectorOverview.storedSpaces() != null) {
                    // 保留 AI 返回的降级状态，由运维据此区分空间未配置、不可用或需重建。
                    return vectorOverview;
                }
            } catch (RestClientException failure) {
                throw unavailable();
            }
        }
        throw unavailable();
    }

    private ApiException unavailable() {
        return new ApiException(ApiErrorCode.KNOWLEDGE_UNAVAILABLE, "暂时无法读取向量空间状态");
    }
}
