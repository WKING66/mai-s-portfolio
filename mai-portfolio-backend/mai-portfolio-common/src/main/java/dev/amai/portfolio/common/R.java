package dev.amai.portfolio.common;

import java.util.List;

/**
 * 统一 HTTP API 响应信封。
 * data 等字段名称属于既有 JSON 契约，HTTP 状态码由调用方另行决定。
 */
public record R<T>(
        // 机器可读的响应码（成功固定为 OK）
        String code,

        // 面向调用方的响应消息
        String message,

        // 成功响应携带的业务数据，失败时为 null
        T data,

        // 错误详情列表，未提供时为空列表
        List<String> details) {
    public static final String SUCCESS_CODE = "OK";

    public static <T> R<T> success(T data) {
        return ok(data);
    }

    public static <T> R<T> ok(T data) {
        return new R<>(SUCCESS_CODE, ResponseMessageConstants.SUCCESS, data, List.of());
    }

    public static R<Void> failure(String code, String message, List<String> details) {
        // 详情保存为不可变快照；列表及其元素均不得为 null。
        return new R<>(code, message, null, List.copyOf(details));
    }
}
