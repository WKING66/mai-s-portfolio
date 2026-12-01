package dev.amai.portfolio.knowledge.exception;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;

public class InvalidChunkCountException extends ApiException {
    public InvalidChunkCountException() {
        super(
                ApiErrorCode.INVALID_REQUEST, "A build must report a positive chunk count; a cleanup must report zero");
    }
}
