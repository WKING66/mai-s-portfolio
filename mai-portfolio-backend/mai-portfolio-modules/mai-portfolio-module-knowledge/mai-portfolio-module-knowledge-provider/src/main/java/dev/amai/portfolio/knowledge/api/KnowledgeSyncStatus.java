package dev.amai.portfolio.knowledge.api;

/** 知识同步任务的队列状态。 */
public enum KnowledgeSyncStatus {
    /** 等待首次领取。 */
    PENDING(0),

    /** 已发出租约，等待执行方回报。 */
    LEASED(1),

    /** 失败后等待下次领取。 */
    RETRY(2),

    /** 当前目标已经完成。 */
    COMPLETED(3),

    /** 已终止，等待修复目标或操作方重试。 */
    TERMINAL(4);

    private final int code;

    KnowledgeSyncStatus(int code) {
        this.code = code;
    }

    /**
     * 返回存储和内部接口使用的稳定编码。
     *
     * @return 当前枚举项的编码
     */
    public int code() {
        return code;
    }
}
