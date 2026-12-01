package dev.amai.portfolio.knowledge.advice;

import dev.amai.portfolio.common.R;
import dev.amai.portfolio.knowledge.controller.KnowledgeController;
import dev.amai.portfolio.web.WebMessageConstants;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.dao.DataAccessException;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.HandlerMethodValidationException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.multipart.support.MissingServletRequestPartException;

/**
 * 仅为知识控制器应用内部接口的参数校验和存储失败契约。
 * MVC 在进入控制器前抛出参数绑定和校验异常，业务代码无法将其替换为专用业务异常。
 */
@RestControllerAdvice(assignableTypes = KnowledgeController.class)
@Order(Ordered.HIGHEST_PRECEDENCE)
public class KnowledgeExceptionHandler {
    private static final Logger LOG = LoggerFactory.getLogger(KnowledgeExceptionHandler.class);

    @ExceptionHandler({
        MethodArgumentNotValidException.class,
        HttpMessageNotReadableException.class,
        MissingServletRequestParameterException.class,
        MissingServletRequestPartException.class,
        MethodArgumentTypeMismatchException.class
    })
    ResponseEntity<R<Void>> handleInvalidRequest() {
        return ResponseEntity.badRequest()
                .body(R.failure(ApiErrorCode.INVALID_REQUEST.name(), "Invalid knowledge request", List.of()));
    }

    @ExceptionHandler(HandlerMethodValidationException.class)
    ResponseEntity<R<Void>> handleMethodValidation(HandlerMethodValidationException exception) {
        if (exception.isForReturnValue()) {
            // 返回值校验失败表示服务端违反契约，应保留 HTTP 500。
            LOG.error("Unexpected API error", exception);
            return ResponseEntity.internalServerError()
                    .body(R.failure(ApiErrorCode.INTERNAL_ERROR.name(), WebMessageConstants.SERVICE_UNAVAILABLE,
                            List.of()));
        }
        return handleInvalidRequest();
    }

    @ExceptionHandler(DataAccessException.class)
    ResponseEntity<R<Void>> handleDataAccess(DataAccessException exception) {
        LOG.error("Knowledge storage unavailable", exception);
        return ResponseEntity.status(ApiErrorCode.KNOWLEDGE_UNAVAILABLE.status())
                .body(R.failure(ApiErrorCode.KNOWLEDGE_UNAVAILABLE.name(),
                        "Knowledge storage is temporarily unavailable", List.of()));
    }
}
