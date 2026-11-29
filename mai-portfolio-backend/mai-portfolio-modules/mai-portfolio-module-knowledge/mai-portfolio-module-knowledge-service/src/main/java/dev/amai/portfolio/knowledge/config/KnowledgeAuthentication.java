package dev.amai.portfolio.knowledge.config;

import dev.amai.portfolio.knowledge.controller.KnowledgeController;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpHeaders;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/** 保护知识内部接口，要求执行方提供与 AI 服务配置一致的 Bearer 凭据。 */
@Configuration(proxyBeanMethods = false)
public class KnowledgeAuthentication implements WebMvcConfigurer, HandlerInterceptor {
    private static final String BEARER = "Bearer ";

    private final byte[] token;

    /**
     * 载入知识内部接口使用的共享凭据。
     *
     * @param token 配置的 AI 服务令牌，空配置将拒绝所有知识接口请求
     */
    public KnowledgeAuthentication(@Value("${site-guide.ai-server-token:}") String token) {
        this.token = token.isBlank() ? new byte[0] : token.getBytes(StandardCharsets.UTF_8);
    }

    /**
     * 为知识内部接口及其子路径注册凭据拦截器。
     *
     * @param registry Spring MVC 拦截器注册表
     */
    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this).addPathPatterns(KnowledgeController.PREFIX, KnowledgeController.PREFIX + "/**");
    }

    /**
     * 在业务请求处理前校验 Bearer 凭据。凭据无效时由统一异常处理器返回 401。
     *
     * @param request 当前 HTTP 请求
     * @param response 写入拒绝结果的 HTTP 响应
     * @param handler 已匹配的请求处理器
     * @return 凭据有效时返回 true
     * @throws ApiException 凭据缺失、无效或服务端未配置共享令牌
     */
    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        // 1. 读取 Bearer 凭据，以恒定时间比较令牌字节。
        String header = request.getHeader(HttpHeaders.AUTHORIZATION);
        if (token.length != 0 && header != null && header.regionMatches(true, 0, BEARER, 0, BEARER.length())
                && MessageDigest.isEqual(token, header.substring(BEARER.length()).getBytes(StandardCharsets.UTF_8))) {
            return true;
        }
        // 2. 按内部接口契约返回认证失败，终止后续请求处理。
        response.setHeader(HttpHeaders.WWW_AUTHENTICATE, "Bearer");
        throw new ApiException(ApiErrorCode.UNAUTHORIZED, "Knowledge token is missing or invalid");
    }
}
