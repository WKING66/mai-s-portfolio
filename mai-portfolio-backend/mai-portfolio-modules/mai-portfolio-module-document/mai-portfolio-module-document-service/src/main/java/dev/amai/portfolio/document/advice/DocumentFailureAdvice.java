package dev.amai.portfolio.document.advice;

import dev.amai.portfolio.document.service.impl.DocumentImportTaskServiceImpl.ImportConflict;
import dev.amai.portfolio.document.component.PublicDocument;
import java.util.List;
import org.springframework.core.annotation.Order;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

/** 仅为文档业务拒绝增加可操作的字段，其他异常沿用全局响应。 */
@RestControllerAdvice
@Order(0)
public class DocumentFailureAdvice {
    /** 导入防重响应与统一错误结构一致，附带可查询的任务身份。 */
    record Conflict(
            // 业务错误码
            String code,

            // 安全提示
            String message,

            // 未创建新草稿
            Void data,

            // 统一校验详情
            List<String> details,

            // 本账号已有任务
            long taskId) {}

    /** 发布预检使用原校验状态码，客户端可直接定位问题区间。 */
    record PublicationFailure(
            // 业务错误码
            String code,

            // 安全提示
            String message,

            // 未发布
            Void data,

            // 统一校验详情
            List<String> details,

            // 首个无法公开的区间
            List<PublicDocument.Issue> issues) {}

    @ExceptionHandler(PublicDocument.InvalidPublication.class)
    ResponseEntity<PublicationFailure> publication(PublicDocument.InvalidPublication failure) {
        return ResponseEntity.status(failure.code().status())
                .body(new PublicationFailure(failure.code().name(), failure.getMessage(), null, List.of(),
                        List.of(failure.issue)));
    }

    @ExceptionHandler(ImportConflict.class)
    ResponseEntity<Conflict> conflict(ImportConflict failure) {
        return ResponseEntity.status(failure.code().status())
                .body(new Conflict(failure.code().name(), failure.getMessage(), null, List.of(), failure.taskId));
    }
}
