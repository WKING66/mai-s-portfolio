package dev.amai.portfolio.knowledge.config;

import dev.amai.portfolio.knowledge.controller.KnowledgeController;
import dev.amai.portfolio.web.security.InternalBearerAuthentication;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

// 保护知识内部接口，要求执行方提供与 AI 服务配置一致的 Bearer 凭据。
@Configuration(proxyBeanMethods = false)
public class KnowledgeAuthentication implements WebMvcConfigurer {
    private final InternalBearerAuthentication authentication;

    public KnowledgeAuthentication(@Value("${site-guide.ai-server-token:}") String token) {
        this.authentication = new InternalBearerAuthentication(token, "Knowledge token is missing or invalid");
    }

    /**
     * 为知识内部接口及其子路径注册凭据拦截器。
     *
     * @param registry Spring MVC 拦截器注册表
     */
    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(authentication).addPathPatterns(KnowledgeController.PREFIX, KnowledgeController.PREFIX + "/**");
    }
}
