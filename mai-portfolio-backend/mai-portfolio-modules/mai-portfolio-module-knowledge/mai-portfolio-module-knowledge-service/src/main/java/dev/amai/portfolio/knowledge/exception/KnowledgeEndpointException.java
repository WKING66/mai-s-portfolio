package dev.amai.portfolio.knowledge.exception;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;

/** 知识同步的业务拒绝，由统一异常处理器输出对应的 HTTP 状态和错误码。 */
public class KnowledgeEndpointException extends ApiException {
    private KnowledgeEndpointException(ApiErrorCode code, String message) {
        super(code, message);
    }

    /**
     * 创建租约过期或被替换时使用的冲突异常。
     *
     * @return HTTP 409 业务异常，执行方须放弃当前租约
     */
    public static KnowledgeEndpointException staleLease() {
        return new KnowledgeEndpointException(
                ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED, "Lease expired or was superseded");
    }

    /** 返回与同步动作不符的分块数错误（HTTP 400）。 */
    public static KnowledgeEndpointException invalidChunkCount() {
        return new KnowledgeEndpointException(
                ApiErrorCode.INVALID_REQUEST, "A build must report a positive chunk count; a cleanup must report zero");
    }

    /**
     * 创建来源尚未入队时的重试拒绝。
     *
     * @return HTTP 404 业务异常
     */
    public static KnowledgeEndpointException sourceNotQueued() {
        return new KnowledgeEndpointException(ApiErrorCode.SOURCE_NOT_QUEUED, "Knowledge source is not queued");
    }

    /**
     * 创建当前同步目标尚未终止时的重试拒绝。
     *
     * @return HTTP 409 业务异常
     */
    public static KnowledgeEndpointException sourceNotTerminal() {
        return new KnowledgeEndpointException(ApiErrorCode.SOURCE_NOT_TERMINAL, "Knowledge source is not terminal");
    }
}
