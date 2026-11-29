package dev.amai.portfolio.knowledge.api;

/** 队列保存的最近一次处理失败原因。 */
public enum KnowledgeSyncError {
    /** 网络或跨服务调用失败。 */
    TRANSPORT(1),

    /** 索引供应方处理失败。 */
    VENDOR(2),

    /** 来源投影缺失或指纹已不匹配，当前目标无法继续构建。 */
    PROJECTION(3),

    /** 租约到期前未收到处理结果。 */
    LEASE_TIMEOUT(4);

    private final int code;

    KnowledgeSyncError(int code) {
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
