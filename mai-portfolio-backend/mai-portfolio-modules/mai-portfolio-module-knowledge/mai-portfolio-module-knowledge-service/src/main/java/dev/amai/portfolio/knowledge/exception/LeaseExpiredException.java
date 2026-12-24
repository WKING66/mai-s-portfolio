package dev.amai.portfolio.knowledge.exception;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;

public class LeaseExpiredException extends ApiException {
    public LeaseExpiredException() {
        super(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED, "Lease expired or was superseded");
    }
}
