package dev.amai.portfolio.knowledge.api;

//队列和内部接口使用的知识源类型。来源 ID 在各自的类型内唯一。
public enum KnowledgeSourceType {
    //文档的正式正文及其发布元数据。
    DOCUMENT(1);

    private final int code;

    KnowledgeSourceType(int code) {
        this.code = code;
    }

    public int code() {
        return code;
    }
}
