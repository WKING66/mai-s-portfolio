package dev.amai.portfolio.knowledge.exception;

import static org.assertj.core.api.Assertions.assertThat;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;

class KnowledgeBusinessExceptionTest {
    @Test
    void invalidChunkCountHasItsOwnBadRequestMessage() {
        assertContract(new InvalidChunkCountException(), HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST,
                "A build must report a positive chunk count; a cleanup must report zero");
    }

    @Test
    void missingQueueEntryIsNotFound() {
        assertContract(new SourceNotQueuedException(), HttpStatus.NOT_FOUND, ApiErrorCode.SOURCE_NOT_QUEUED,
                "Knowledge source is not queued");
    }

    @Test
    void retryOfAnUnfinishedTaskConflicts() {
        assertContract(new SourceNotTerminalException(), HttpStatus.CONFLICT, ApiErrorCode.SOURCE_NOT_TERMINAL,
                "Knowledge source is not terminal");
    }

    private void assertContract(ApiException exception, HttpStatus status, ApiErrorCode code, String message) {
        assertThat(exception.code()).isEqualTo(code);
        assertThat(exception.code().status()).isEqualTo(status);
        assertThat(exception).hasMessage(message);
    }
}
