package dev.amai.portfolio.knowledge.config;

import dev.amai.portfolio.knowledge.controller.KnowledgeController;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import dev.amai.portfolio.web.security.InternalBearerAuthentication;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.Collections;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpHeaders;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

// 保护知识内部接口，要求执行方提供与 AI 服务配置一致的 Bearer 凭据。
@Configuration(proxyBeanMethods = false)
public class KnowledgeAuthentication implements WebMvcConfigurer {
    private final InternalBearerAuthentication authentication;

    // 公开目录和重建投影只供内部调用，拒绝浏览器直接访问。
    private final HandlerInterceptor originGuard = new HandlerInterceptor() {
        @Override
        public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
            if (Collections.list(request.getHeaders(HttpHeaders.ORIGIN)).stream()
                    .anyMatch(origin -> !origin.isEmpty())) {
                throw new ApiException(ApiErrorCode.FORBIDDEN, "Browser origins are not allowed on this knowledge endpoint");
            }
            return true;
        }
    };

    public KnowledgeAuthentication(@Value("${site-guide.ai-server-token:}") String token) {
        this.authentication = new InternalBearerAuthentication(token, "Knowledge token is missing or invalid");
    }

    /**
     * 为知识内部接口注册凭据拦截器，并对目录和重建投影限制 Origin。
     *
     * @param registry Spring MVC 拦截器注册表
     */
    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(authentication).addPathPatterns(KnowledgeController.PREFIX, KnowledgeController.PREFIX + "/**");
        registry.addInterceptor(originGuard).addPathPatterns(
                KnowledgeController.PREFIX + KnowledgeController.SITE_CATALOG_PATH,
                KnowledgeController.PREFIX + KnowledgeController.REBUILD_SOURCES_PATH,
                KnowledgeController.PREFIX + KnowledgeController.REBUILD_SOURCES_PATH + "/**");
    }
}
