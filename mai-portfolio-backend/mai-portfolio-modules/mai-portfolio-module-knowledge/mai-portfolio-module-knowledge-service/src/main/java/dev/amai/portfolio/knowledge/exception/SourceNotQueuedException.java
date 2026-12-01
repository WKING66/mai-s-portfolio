package dev.amai.portfolio.knowledge.exception;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;

public class SourceNotQueuedException extends ApiException {
    public SourceNotQueuedException() {
        super(ApiErrorCode.SOURCE_NOT_QUEUED, "Knowledge source is not queued");
    }
}
