package dev.amai.portfolio.knowledge.exception;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;

public class SourceNotTerminalException extends ApiException {
    public SourceNotTerminalException() {
        super(ApiErrorCode.SOURCE_NOT_TERMINAL, "Knowledge source is not terminal");
    }
}
