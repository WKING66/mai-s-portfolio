package dev.amai.portfolio.datasource;

import dev.amai.portfolio.common.R;
import dev.amai.portfolio.web.WebMessageConstants;
import dev.amai.portfolio.web.advice.GlobalExceptionHandler;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

/** 将数据库访问异常转换为稳定响应；业务校验仍必须在 Service 完成。 */
@RestControllerAdvice
@Order(Ordered.HIGHEST_PRECEDENCE + DataAccessExceptionHandler.ADVICE_PRIORITY_OFFSET)
public class DataAccessExceptionHandler {
    // 类型注解引用的优先级偏移，仅在本包可见；数据库冲突先于通用异常投影。
    static final int ADVICE_PRIORITY_OFFSET = 100;
    private static final Logger LOG = LoggerFactory.getLogger(DataAccessExceptionHandler.class);

    private final GlobalExceptionHandler globalExceptionHandler;

    /**
     * 装配通用异常处理器，用于未单独定义状态的数据库错误。
     *
     * @param globalExceptionHandler 通用异常处理器
     */
    public DataAccessExceptionHandler(GlobalExceptionHandler globalExceptionHandler) {
        this.globalExceptionHandler = globalExceptionHandler;
    }

    /** 知识执行方按 503 重试存储故障，公开端继续按已有数据库错误契约响应。 */
    @ExceptionHandler(DataAccessException.class)
    ResponseEntity<R<Void>> handleDataAccess(DataAccessException exception, HttpServletRequest request) {
        if (GlobalExceptionHandler.isInternalRequest(request)) {
            LOG.error("Knowledge storage unavailable", exception);
            return ResponseEntity.status(ApiErrorCode.KNOWLEDGE_UNAVAILABLE.status())
                    .body(R.failure(ApiErrorCode.KNOWLEDGE_UNAVAILABLE.name(),
                            "Knowledge storage is temporarily unavailable", List.of()));
        }
        if (!(exception instanceof DataIntegrityViolationException)) {
            return globalExceptionHandler.handleUnexpected(exception);
        }

        // 这里只投影既有数据库异常；业务预检查、事务及补偿仍由调用方负责。
        LOG.error("Unexpected database integrity violation", exception);
        return ResponseEntity.status(HttpStatus.CONFLICT)
                .body(
                        R.failure(
                                ApiErrorCode.DATA_CONFLICT.name(),
                                WebMessageConstants.DATA_CONFLICT,
                                List.of()));
    }
}
