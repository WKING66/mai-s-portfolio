package dev.amai.portfolio.knowledge.api;

//索引构建的调度模式。撤回和彻底清除始终使用立即模式。
public enum KnowledgeBuildMode {
    //任务到期后即可领取。
    IMMEDIATE(1),

    //仅在配置的离峰窗口领取构建任务。
    OFF_PEAK(2);

    private final int code;

    KnowledgeBuildMode(int code) {
        this.code = code;
    }

    public int code() {
        return code;
    }
}
