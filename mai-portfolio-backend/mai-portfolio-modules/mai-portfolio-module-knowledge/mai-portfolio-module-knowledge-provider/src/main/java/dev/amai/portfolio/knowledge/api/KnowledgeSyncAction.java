package dev.amai.portfolio.knowledge.api;

/** 知识同步目标要求执行的动作。 */
public enum KnowledgeSyncAction {
    /** 根据当前投影构建或刷新索引。 */
    BUILD(1),

    /** 将已有索引撤出检索。 */
    WITHDRAW(2),

    /** 彻底清除该来源的向量数据。 */
    PURGE(3);

    private final int code;

    KnowledgeSyncAction(int code) {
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
