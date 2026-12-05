package dev.amai.portfolio.agent.entity.request;

import static dev.amai.portfolio.agent.constant.AgentConversationConstants.IDENTIFIER_PATTERN;
import static dev.amai.portfolio.agent.constant.AgentConversationConstants.MESSAGE_LENGTH_LIMIT;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.util.Locale;

/** 提交一轮问答的请求。 */
public record SubmitRequest(
        @NotNull
        @Pattern(regexp = IDENTIFIER_PATTERN)
        String requestId,

        @NotBlank
        @Size(max = MESSAGE_LENGTH_LIMIT)
        String question,

        @Size(max = 200)
        String quote,

        @Valid
        QuoteSource source) {
    public SubmitRequest {
        if (requestId != null) {
            requestId = requestId.toLowerCase(Locale.ROOT);
        }
        if (quote == null || quote.isBlank()) {
            source = null;
        }
    }
}
