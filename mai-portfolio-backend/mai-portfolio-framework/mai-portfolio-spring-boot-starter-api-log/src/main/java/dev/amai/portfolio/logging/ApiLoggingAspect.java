package dev.amai.portfolio.logging;

import dev.amai.portfolio.logging.autoconfigure.ApiLogProperties;
import jakarta.servlet.http.HttpServletRequest;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.reflect.MethodSignature;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;
import org.springframework.web.servlet.HandlerMapping;

@Aspect
public class ApiLoggingAspect {
    private static final Logger LOG = LoggerFactory.getLogger(ApiLoggingAspect.class);
    private final SensitivePayloadSanitizer sensitivePayloadSanitizer;
    private final ApiLogProperties apiLogProperties;

    public ApiLoggingAspect(
            SensitivePayloadSanitizer sensitivePayloadSanitizer,
            ApiLogProperties apiLogProperties) {
        this.sensitivePayloadSanitizer = sensitivePayloadSanitizer;
        this.apiLogProperties = apiLogProperties;
    }

    /** 按既有顺序记录 Controller 请求与结果；业务调用最多执行一次，捕获的异常原样传播。 */
    @Around(
            "@within(dev.amai.portfolio.logging.annotation.ApiLog) "
                    + "|| @annotation(dev.amai.portfolio.logging.annotation.ApiLog)")
    public Object logControllerCall(ProceedingJoinPoint invocation) throws Throwable {
        // 1. 日志关闭或没有 Servlet 请求时直接执行原调用，不读取入参。
        if (!apiLogProperties.enabled()) {
            return invocation.proceed();
        }
        ServletRequestAttributes requestAttributes =
                (ServletRequestAttributes) RequestContextHolder.getRequestAttributes();
        if (requestAttributes == null) {
            return invocation.proceed();
        }
        // 2. 提取匹配路由和参数名，入参先脱敏再写请求日志。
        HttpServletRequest request = requestAttributes.getRequest();
        Object routePattern = request.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE);
        String route =
                routePattern instanceof String pattern
                        ? pattern
                        : invocation.getSignature().getName();
        String method = request.getMethod();
        logRequest(invocation, method, route);
        long startedAtNanos = System.nanoTime();
        try {
            Object result = invocation.proceed();
            long elapsedMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAtNanos);
            if (apiLogProperties.payloadEnabled()) {
                LOG.info("API response method={} route={} elapsedMs={} result={}", method, route,
                        elapsedMillis, sensitivePayloadSanitizer.sanitize("result", result));
            } else {
                LOG.info("API response method={} route={} elapsedMs={}", method, route, elapsedMillis);
            }
            return result;
        } catch (Throwable failure) {
            // 异常消息可能回显业务数据。只记录类型，并由统一异常处理器投影响应。
            LOG.warn("API failed method={} route={} elapsedMs={} errorType={}", method, route,
                    TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAtNanos),
                    failure.getClass().getSimpleName());
            throw failure;
        }
    }

    private void logRequest(ProceedingJoinPoint invocation, String method, String route) {
        // 生产只记录方法和路由模板，避免读取或序列化任何业务入参。
        if (!apiLogProperties.payloadEnabled()) {
            LOG.info("API request method={} route={}", method, route);
            return;
        }
        MethodSignature signature = (MethodSignature) invocation.getSignature();
        Map<String, String> arguments = new LinkedHashMap<>();
        String[] parameterNames = signature.getParameterNames();
        Object[] argumentValues = invocation.getArgs();
        for (int index = 0; index < argumentValues.length; index++) {
            String parameterName =
                    parameterNames != null && index < parameterNames.length
                            ? parameterNames[index]
                            : "arg" + index;
            arguments.put(
                    parameterName,
                    sensitivePayloadSanitizer.sanitize(parameterName, argumentValues[index]));
        }
        LOG.info("API request method={} route={} args={}", method, route, arguments);
    }
}
