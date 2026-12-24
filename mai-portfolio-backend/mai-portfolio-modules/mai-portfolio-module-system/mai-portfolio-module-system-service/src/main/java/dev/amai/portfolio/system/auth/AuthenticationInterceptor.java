package dev.amai.portfolio.system.auth;

import cn.dev33.satoken.annotation.SaCheckLogin;
import cn.dev33.satoken.annotation.SaCheckRole;
import cn.dev33.satoken.stp.StpUtil;
import dev.amai.portfolio.security.context.AccountContext;
import dev.amai.portfolio.system.api.AnonymousConversation;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.system.api.OwnerView;
import dev.amai.portfolio.system.config.SecurityProperties;
import dev.amai.portfolio.system.constant.SystemMessageConstants;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Set;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.stereotype.Component;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/** 请求认证入口：HTTPS、Redis 登录身份和 CSRF；管理视图的条件角色授权也在入口完成。 */
@Component
public class AuthenticationInterceptor implements HandlerInterceptor, WebMvcConfigurer {
    /** 先于接口注解角色鉴权，统一完成请求与会话有效性检查。 */
    private static final int AUTHENTICATION_INTERCEPTOR_ORDER = -100;

    private static final String BLOG_VIEW_PATH = "/api/v1/blogs/by-slug/*/views";

    private static final Set<String> SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS");
    private final SecurityProperties securityProperties;

    public AuthenticationInterceptor(SecurityProperties securityProperties) {
        this.securityProperties = securityProperties;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this)
                .addPathPatterns(AuthConstants.API_PATH_PATTERN, "/api/agent/v1/**")
                .excludePathPatterns(BLOG_VIEW_PATH)
                .order(AUTHENTICATION_INTERCEPTOR_ORDER);
        registry.addInterceptor(new HandlerInterceptor() {
            @Override
            public boolean preHandle(
                    HttpServletRequest request, HttpServletResponse response, Object handler) {
                if ("POST".equals(request.getMethod()) && handler instanceof HandlerMethod) {
                    enforceHttpsIfRequired(request);
                    return true;
                }
                return AuthenticationInterceptor.this.preHandle(request, response, handler);
            }
        })
                .addPathPatterns(BLOG_VIEW_PATH)
                .order(AUTHENTICATION_INTERCEPTOR_ORDER);
    }

    @Override
    public boolean preHandle(
            HttpServletRequest request, HttpServletResponse response, Object handler) {

        // 1. 根据精确认证入口、HTTP 方法及接口注解决定是否进入认证边界。
        String path = request.getRequestURI().substring(request.getContextPath().length());
        boolean sessionEndpoint = AuthConstants.AUTH_SESSION_PATH.equals(path);
        String method = request.getMethod();
        boolean safeMethod = SAFE_METHODS.contains(method);
        boolean credentialsEndpoint = isCredentialsEndpoint(sessionEndpoint, path, method);
        // 角色/页面路径不再决定领域分类；接口注解及写操作决定是否进入认证边界。
        HandlerMethod endpoint = handler instanceof HandlerMethod mapped ? mapped : null;
        boolean ownerView = isOwnerView(request, endpoint);
        boolean anonymousConversation = allowsAnonymousConversation(endpoint);
        boolean protectedEndpoint = needsProtection(endpoint, anonymousConversation, safeMethod, ownerView);
        if (!credentialsEndpoint && !protectedEndpoint) {
            return true;
        }
        // 2. 先校验传输安全。
        enforceHttpsIfRequired(request);
        // 会话查询、登录和注册在传输校验后交给对应入口处理。
        if (credentialsEndpoint) {
            return true;
        }
        // 匿名访客只能从站内发起会话写入，已登录用户继续按正常流程校验 CSRF。
        if (anonymousConversation && !StpUtil.isLogin()) {
            if (!safeMethod && !"same-origin".equals(request.getHeader("Sec-Fetch-Site"))) {
                throw new ApiException(ApiErrorCode.CSRF_INVALID, SystemMessageConstants.CSRF_INVALID);
            }
            return true;
        }
        requireIdentity(sessionEndpoint, method, ownerView);
        // 4. 写操作采用恒定时间比较核对 CSRF。
        if (!safeMethod) {
            verifyCsrf(request);
        }
        return true;
    }

    private static boolean isCredentialsEndpoint(boolean sessionEndpoint, String path, String method) {
        return sessionEndpoint && ("GET".equals(method) || "POST".equals(method))
                || AuthConstants.AUTH_REGISTER_PATH.equals(path) && "POST".equals(method);
    }

    private static boolean allowsAnonymousConversation(HandlerMethod endpoint) {
        return endpoint != null
                && AnnotatedElementUtils.hasAnnotation(endpoint.getMethod(), AnonymousConversation.class);
    }

    private boolean needsProtection(HandlerMethod endpoint, boolean anonymousConversation,
            boolean safeMethod, boolean ownerView) {
        return anonymousConversation || !safeMethod || requiresSession(endpoint) || ownerView;
    }

    private static void requireIdentity(boolean sessionEndpoint, String method, boolean ownerView) {
        // 3. 注销只需有效登录；其他受保护入口直接读取 Redis 身份上下文。
        if (sessionEndpoint && "DELETE".equals(method)) {
            StpUtil.getLoginIdAsLong();
        } else {
            AccountContext.currentAccount();
        }
        // 混合视图只在管理查询时授权；固定权限接口继续由 @SaCheckRole 统一处理。
        if (ownerView) {
            StpUtil.checkRole(AuthConstants.OWNER_ROLE);
        }
    }

    private static void verifyCsrf(HttpServletRequest request) {
        String expected = CsrfToken.current();
        String supplied = request.getHeader(AuthConstants.CSRF_HEADER_NAME);
        if (expected == null
                || supplied == null
                || expected.isBlank()
                || supplied.isBlank()
                || !MessageDigest.isEqual(
                        expected.getBytes(StandardCharsets.UTF_8),
                        supplied.getBytes(StandardCharsets.UTF_8))) {
            throw new ApiException(
                    ApiErrorCode.CSRF_INVALID, SystemMessageConstants.CSRF_INVALID);
        }
    }

    private void enforceHttpsIfRequired(HttpServletRequest request) {
        // 只信任容器重建的连接状态，不自行信任客户端转发头。
        if (securityProperties.requireHttps() && !request.isSecure()) {
            throw new ApiException(ApiErrorCode.HTTPS_REQUIRED, SystemMessageConstants.LOGIN_HTTPS_REQUIRED);
        }
    }

    private boolean isOwnerView(HttpServletRequest request, HandlerMethod method) {
        if (method == null
                || !AnnotatedElementUtils.hasAnnotation(method.getMethod(), OwnerView.class)) {
            return false;
        }
        String[] views = request.getParameterValues("view");
        if (views == null) {
            return false;
        }
        // 任一管理值都先要求授权，避免重复参数的绑定差异暴露管理投影。
        return Arrays.asList(views).contains("MANAGE");
    }

    private boolean requiresSession(HandlerMethod method) {
        if (method == null) {
            return false;
        }
        return AnnotatedElementUtils.hasAnnotation(method.getMethod(), SaCheckLogin.class)
                || AnnotatedElementUtils.hasAnnotation(method.getBeanType(), SaCheckLogin.class)
                || AnnotatedElementUtils.hasAnnotation(method.getMethod(), SaCheckRole.class)
                || AnnotatedElementUtils.hasAnnotation(method.getBeanType(), SaCheckRole.class);
    }
}
