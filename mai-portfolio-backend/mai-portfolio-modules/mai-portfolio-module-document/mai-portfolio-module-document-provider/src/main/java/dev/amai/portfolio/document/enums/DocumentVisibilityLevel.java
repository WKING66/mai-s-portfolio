package dev.amai.portfolio.document.enums;

//文档可见性分级，用于博客公开阅读和知识索引资格判断。
public enum DocumentVisibilityLevel {
    //已上架时可公开阅读，且允许按 AI 索引开关判断索引资格。
    L1(1),

    //已上架时可按 AI 索引开关判断索引资格，公开博客入口不直接展示。
    L2(2),

    //不具备公开博客阅读和知识索引资格。
    L3(3);

    private final int code;

    DocumentVisibilityLevel(int code) {
        this.code = code;
    }

    public static DocumentVisibilityLevel fromCode(int code) {
        return switch (code) {
            case 1 -> L1;
            case 2 -> L2;
            case 3 -> L3;
            default -> throw new IllegalArgumentException("Unknown document visibility level: " + code);
        };
    }

    public int code() {
        return code;
    }
}
