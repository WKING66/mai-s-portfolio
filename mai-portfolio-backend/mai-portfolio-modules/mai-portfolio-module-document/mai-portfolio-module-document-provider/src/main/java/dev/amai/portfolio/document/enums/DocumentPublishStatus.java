package dev.amai.portfolio.document.enums;

//文档统一发布状态，供发布流程、公开阅读和知识索引判断。
public enum DocumentPublishStatus {
    //文档尚未上架。
    UNPUBLISHED(0),

    //文档已上架。
    PUBLISHED(1),

    //文档已下架，可保留正式正文供恢复。
    OFFLINE(2);

    private final int code;

    DocumentPublishStatus(int code) {
        this.code = code;
    }

    public int code() {
        return code;
    }
}
