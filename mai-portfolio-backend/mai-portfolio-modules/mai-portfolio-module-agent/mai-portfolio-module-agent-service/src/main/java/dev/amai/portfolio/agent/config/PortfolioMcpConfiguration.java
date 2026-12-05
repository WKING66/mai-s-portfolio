package dev.amai.portfolio.agent.config;

import dev.amai.portfolio.portfolio.api.PublicPortfolioQuery;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import dev.amai.portfolio.web.security.InternalBearerAuthentication;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.ai.tool.ToolCallbackProvider;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.ai.tool.method.MethodToolCallbackProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpHeaders;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/** 在 AI 内部端点注册两项公开只读查询，内部调用直接使用 Portfolio provider。 */
@Configuration(proxyBeanMethods = false)
public class PortfolioMcpConfiguration implements WebMvcConfigurer, HandlerInterceptor {
    private final PublicPortfolioQuery publicPortfolioQuery;
    private final InternalBearerAuthentication authentication;
    private final String endpoint;

    public PortfolioMcpConfiguration(PublicPortfolioQuery publicPortfolioQuery,
            @Value("${site-guide.ai-server-token:}") String token,
            @Value("${spring.ai.mcp.server.streamable-http.mcp-endpoint:/mcp}") String endpoint) {
        this.publicPortfolioQuery = publicPortfolioQuery;
        this.authentication = new InternalBearerAuthentication(token, "MCP token is missing or invalid");
        this.endpoint = endpoint;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this).addPathPatterns(endpoint, endpoint + "/**");
    }

    /** MCP 只接收内部服务请求。即使凭据正确，浏览器的 Origin 也不在允许范围内。 */
    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        authentication.preHandle(request, response, handler);
        if (request.getHeader(HttpHeaders.ORIGIN) != null) {
            throw new ApiException(ApiErrorCode.FORBIDDEN, "Browser origins are not allowed on the MCP endpoint");
        }
        return true;
    }

    @Bean
    ToolCallbackProvider publicPortfolioTools() {
        return MethodToolCallbackProvider.builder().toolObjects(this).build();
    }

    /** 读取站长当前的公开资料，例如昵称、技术栈和公开联系渠道。 */
    @Tool(name = "get_site_profile", description = "Read the site owner's public profile and public contact information.")
    public PublicPortfolioQuery.Profile getSiteProfile() {
        return publicPortfolioQuery.profile();
    }

    /** 按公开标题或标识搜索已发布项目，空词读取前 20 张项目卡片。 */
    @Tool(name = "list_public_projects", description = "List up to 20 public project cards, optionally filtered by title or slug.")
    public List<PublicPortfolioQuery.Project> listPublicProjects(
            @ToolParam(required = false, description = "Public project title or slug, at most 120 characters.")
            String keyword) {
        if (keyword != null && keyword.length() > 120) {
            throw new IllegalArgumentException("Project keyword must be at most 120 characters.");
        }
        return publicPortfolioQuery.projects(keyword);
    }
}
