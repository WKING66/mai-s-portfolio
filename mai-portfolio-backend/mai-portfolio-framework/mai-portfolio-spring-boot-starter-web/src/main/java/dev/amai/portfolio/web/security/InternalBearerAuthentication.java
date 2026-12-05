package dev.amai.portfolio.web.security;

import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.http.HttpHeaders;
import org.springframework.web.servlet.HandlerInterceptor;

/** 校验内部 HTTP 服务的共享 Bearer 令牌。未配置令牌时拒绝所有请求。 */
public final class InternalBearerAuthentication implements HandlerInterceptor {
    private static final String BEARER = "Bearer ";

    private final byte[] token;
    private final String errorMessage;

    public InternalBearerAuthentication(String token, String errorMessage) {
        this.token = token.isBlank() ? new byte[0] : token.getBytes(StandardCharsets.UTF_8);
        this.errorMessage = errorMessage;
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        String header = request.getHeader(HttpHeaders.AUTHORIZATION);
        if (token.length != 0 && header != null && header.regionMatches(true, 0, BEARER, 0, BEARER.length())
                && MessageDigest.isEqual(token, header.substring(BEARER.length()).getBytes(StandardCharsets.UTF_8))) {
            return true;
        }
        response.setHeader(HttpHeaders.WWW_AUTHENTICATE, "Bearer");
        throw new ApiException(ApiErrorCode.UNAUTHORIZED, errorMessage);
    }
}
