package dev.amai.portfolio.web.advice;

import dev.amai.portfolio.common.R;
import dev.amai.portfolio.web.InternalApi;
import dev.amai.portfolio.web.WebMessageConstants;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Comparator;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.method.annotation.HandlerMethodValidationException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.multipart.support.MissingServletRequestPartException;
import org.springframework.web.servlet.HandlerMapping;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/** 将 MVC 绑定错误、业务拒绝和未知异常转换为统一 API 响应。 */
@RestControllerAdvice
@Order(Ordered.LOWEST_PRECEDENCE)
public class GlobalExceptionHandler {
    private static final Logger LOG = LoggerFactory.getLogger(GlobalExceptionHandler.class);

    /** 显式业务拒绝使用其错误码和 HTTP 状态，不转换为 DTO 校验失败。 */
    @ExceptionHandler(ApiException.class)
    ResponseEntity<R<Void>> handleBusiness(ApiException exception) {
        var response = ResponseEntity.status(exception.code().status()).contentType(MediaType.APPLICATION_JSON);
        if (exception.retryAfterSeconds() != null) {
            response.header(HttpHeaders.RETRY_AFTER, exception.retryAfterSeconds().toString());
        }
        return response.body(R.failure(exception.code().name(), exception.getMessage(), List.of()));
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    ResponseEntity<R<Void>> handleValidation(
            MethodArgumentNotValidException exception, HttpServletRequest request) {
        if (isInternalRequest(request)) {
            return invalidInternalRequest();
        }
        return validationFailure(
                exception.getBindingResult().getFieldErrors().stream()
                        .map(field -> field.getField() + ": " + (field.isBindingFailure()
                                ? "参数类型不正确，请按接口要求填写" : field.getDefaultMessage()))
                        .toList());
    }

    /** MVC 原生方法校验处理 query/path 约束；输入约束沿用对应接口的状态码。 */
    @ExceptionHandler(HandlerMethodValidationException.class)
    ResponseEntity<R<Void>> handleMethodValidation(
            HandlerMethodValidationException exception, HttpServletRequest request) {
        if (exception.isForReturnValue()) {
            // 返回值违反契约是服务端问题，不能伪装成用户输入错误。
            return handleUnexpected(exception);
        }
        if (isInternalRequest(request)) {
            return invalidInternalRequest();
        }
        return validationFailure(
                exception.getParameterValidationResults().stream()
                        .flatMap(
                                result ->
                                        result.getResolvableErrors().stream()
                                                .map(
                                                        error ->
                                                                result.getMethodParameter()
                                                                                .getParameterName()
                                                                        + ": "
                                                                        + error
                                                                                .getDefaultMessage()))
                        .toList());
    }

    private ResponseEntity<R<Void>> validationFailure(List<String> details) {
        // 两种入口校验共用字段错误信封；去重排序且不回显用户的原始输入。
        return ResponseEntity.unprocessableEntity()
                .body(
                        R.failure(
                                ApiErrorCode.VALIDATION_FAILED.name(),
                                details.isEmpty() ? WebMessageConstants.VALIDATION_FAILED : String.join("；", details),
                                details.stream()
                                        .distinct()
                                        .sorted(Comparator.naturalOrder())
                                        .toList()));
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<R<Void>> handleMalformedBody(HttpServletRequest request) {
        if (isInternalRequest(request)) {
            return invalidInternalRequest();
        }
        return ResponseEntity.badRequest()
                .body(
                        R.failure(
                                ApiErrorCode.MALFORMED_REQUEST.name(),
                                WebMessageConstants.MALFORMED_REQUEST,
                                List.of()));
    }

    @ExceptionHandler({
        MissingServletRequestParameterException.class,
        MissingServletRequestPartException.class
    })
    ResponseEntity<R<Void>> handleMissingRequestField(HttpServletRequest request) {
        if (isInternalRequest(request)) {
            return invalidInternalRequest();
        }
        return ResponseEntity.badRequest()
                .body(
                        R.failure(
                                ApiErrorCode.MALFORMED_REQUEST.name(),
                                WebMessageConstants.MALFORMED_REQUEST,
                                List.of()));
    }

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ResponseEntity<R<Void>> handlePayloadTooLarge(
            MaxUploadSizeExceededException exception) {
        return ResponseEntity.status(ApiErrorCode.PAYLOAD_TOO_LARGE.status())
                .body(
                        R.failure(
                                ApiErrorCode.PAYLOAD_TOO_LARGE.name(),
                                WebMessageConstants.PAYLOAD_TOO_LARGE,
                                List.of()));
    }

    @ExceptionHandler(NoResourceFoundException.class)
    ResponseEntity<R<Void>> handleUnknownRoute(NoResourceFoundException exception) {
        return ResponseEntity.status(HttpStatus.NOT_FOUND)
                .body(
                        R.failure(
                                ApiErrorCode.NOT_FOUND.name(),
                                WebMessageConstants.RESOURCE_NOT_FOUND,
                                List.of()));
    }

    /** 参数绑定在 Controller 调用之前发生，不应被未知系统异常兜底误报为 500。 */
    @ExceptionHandler(MethodArgumentTypeMismatchException.class)
    ResponseEntity<R<Void>> handleMalformedParameter(
            MethodArgumentTypeMismatchException exception, HttpServletRequest request) {
        if (isInternalRequest(request)) {
            return invalidInternalRequest();
        }
        return ResponseEntity.badRequest()
                .body(
                        R.failure(
                                ApiErrorCode.MALFORMED_REQUEST.name(),
                                "参数 " + exception.getName() + " 格式不正确，请按接口要求提供正确类型",
                                List.of()));
    }

    @ExceptionHandler(HttpRequestMethodNotSupportedException.class)
    ResponseEntity<R<Void>> handleUnsupportedMethod(
            HttpRequestMethodNotSupportedException exception) {
        HttpHeaders headers = new HttpHeaders();
        if (exception.getSupportedHttpMethods() != null) {
            headers.setAllow(exception.getSupportedHttpMethods());
        }
        return ResponseEntity.status(HttpStatus.METHOD_NOT_ALLOWED)
                .headers(headers)
                .body(
                        R.failure(
                                ApiErrorCode.METHOD_NOT_ALLOWED.name(),
                                WebMessageConstants.METHOD_NOT_ALLOWED,
                                List.of()));
    }

    @ExceptionHandler(HttpMediaTypeNotSupportedException.class)
    ResponseEntity<R<Void>> handleUnsupportedMediaType(
            HttpMediaTypeNotSupportedException exception) {
        HttpHeaders headers = new HttpHeaders();
        headers.setAccept(exception.getSupportedMediaTypes());
        return ResponseEntity.status(HttpStatus.UNSUPPORTED_MEDIA_TYPE)
                .headers(headers)
                .body(
                        R.failure(
                                ApiErrorCode.UNSUPPORTED_MEDIA_TYPE.name(),
                                WebMessageConstants.UNSUPPORTED_MEDIA_TYPE,
                                List.of()));
    }

    /** 隐藏内部故障细节，保留服务端日志和 HTTP 500。 */
    @ExceptionHandler(Exception.class)
    public ResponseEntity<R<Void>> handleUnexpected(Exception exception) {
        // 完整堆栈只写服务端日志；响应不暴露 SQL、路径或第三方服务的内部细节。
        LOG.error("Unexpected API error", exception);
        return ResponseEntity.internalServerError()
                .body(
                        R.failure(
                                ApiErrorCode.INTERNAL_ERROR.name(),
                                WebMessageConstants.SERVICE_UNAVAILABLE,
                                List.of()));
    }

    /**
     * 判断本次请求匹配的控制器是否使用内部接口契约。
     *
     * @param request 当前 MVC 请求
     * @return 请求已匹配到带内部接口标记的控制器时返回 true
     */
    public static boolean isInternalRequest(HttpServletRequest request) {
        return request.getAttribute(HandlerMapping.BEST_MATCHING_HANDLER_ATTRIBUTE) instanceof HandlerMethod handler
                && handler.getBeanType().isAnnotationPresent(InternalApi.class);
    }

    private ResponseEntity<R<Void>> invalidInternalRequest() {
        return ResponseEntity.badRequest()
                .body(R.failure(ApiErrorCode.INVALID_REQUEST.name(), "Invalid knowledge request", List.of()));
    }
}
