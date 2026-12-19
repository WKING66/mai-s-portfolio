package dev.amai.portfolio.agent.constant;

public final class AgentConversationConstants {
    public static final String API_PATH = "/api/agent/v1";
    public static final String IDENTIFIER_PATTERN =
            "(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    public static final int CONVERSATION_PAGE_SIZE = 20;
    public static final int CONVERSATION_TURN_PAGE_SIZE = 10;
    public static final int HISTORY_TURN_LIMIT = 3;
    public static final int HISTORY_ASSISTANT_LENGTH_LIMIT = 900;
    public static final String HISTORY_INTERRUPTED_EMPTY = "（访客已主动中止本轮回答，未生成正文。）";
    public static final String HISTORY_INTERRUPTED_SUFFIX = "\n\n（以上为未完成的部分正文，访客已主动中止本轮回答。）";
    public static final int MESSAGE_LENGTH_LIMIT = 300;
    public static final int ACCEPTANCE_WINDOW_SECONDS = 8;
    public static final int BUSY_RETRY_AFTER_SECONDS = 2;
    public static final int SUBMISSION_BUDGET_SECONDS = 6;
    public static final int RECOVERY_BATCH_SIZE = 12;
    public static final int RECOVERY_BUDGET_SECONDS = 8;
    public static final int MAX_RECOVERY_SKIP_ROUNDS = 6;
    public static final long RECOVERY_DELAY_MILLIS = 10_000;

    public static final String ROLE_USER = "user";
    public static final String ROLE_ASSISTANT = "assistant";
    public static final String SSE_EVENT_PREFIX = "event: ";
    public static final String SSE_DATA_PREFIX = "data: ";
    public static final String EVENT_ACCEPTED = "accepted";
    public static final String EVENT_SNAPSHOT = "snapshot";
    public static final String EVENT_PROGRESS = "progress";
    public static final String EVENT_TERMINAL = "terminal";
    public static final String EVENT_DELTA = "delta";
    public static final String EVENT_SOURCES = "sources";
    public static final String CAPACITY_EXHAUSTED = "CAPACITY_EXHAUSTED";
    public static final String REQUEST_CONFLICT = "REQUEST_CONFLICT";
    public static final String ACCEPTANCE_EXPIRED = "ACCEPTANCE_EXPIRED";
    public static final String EXECUTION_NOT_FOUND = "EXECUTION_NOT_FOUND";
    public static final String EXECUTION_TEXT_EXPIRED = "EXECUTION_TEXT_EXPIRED";

    private AgentConversationConstants() {}
}
