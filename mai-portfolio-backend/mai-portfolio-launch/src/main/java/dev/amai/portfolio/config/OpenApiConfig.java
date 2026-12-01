package dev.amai.portfolio.config;

import dev.amai.portfolio.knowledge.controller.KnowledgeController;
import dev.amai.portfolio.system.api.AuthConstants;
import io.swagger.v3.oas.annotations.OpenAPIDefinition;
import io.swagger.v3.oas.annotations.enums.SecuritySchemeIn;
import io.swagger.v3.oas.annotations.enums.SecuritySchemeType;
import io.swagger.v3.oas.annotations.info.Info;
import io.swagger.v3.oas.annotations.security.SecurityScheme;
import io.swagger.v3.oas.models.Components;
import io.swagger.v3.oas.models.OpenAPI;
import io.swagger.v3.oas.models.media.StringSchema;
import io.swagger.v3.oas.models.parameters.Parameter;
import org.springdoc.core.customizers.OpenApiCustomizer;
import org.springdoc.core.models.GroupedOpenApi;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

// 配置项目 OpenAPI 元数据、公开文档和内部服务文档。
@Configuration
@OpenAPIDefinition(
        info = @Info(
                title = "阿霾个人作品集 API",
                version = "v1",
                description = "公开资料无需登录；账号共用登录会话 Cookie，管理接口还要求 OWNER 角色，写操作还需 CSRF 令牌。"))
@SecurityScheme(
        name = AuthConstants.OPENAPI_SESSION_SCHEME,
        type = SecuritySchemeType.APIKEY,
        in = SecuritySchemeIn.COOKIE,
        paramName = AuthConstants.SESSION_COOKIE_NAME,
        description = "由通用登录接口设置的 HttpOnly Cookie；不需要也不能在请求体中传递。")
public class OpenApiConfig {
    private static final String INTERNAL_PATHS = "/internal/**";

    /** 仅声明本项目 CSRF 头元数据；通用错误文档由 framework OpenAPI starter 自动装配。 */
    @Bean
    OpenAPI projectApiMetadata() {
        return new OpenAPI().components(new Components()
                .addParameters(AuthConstants.OPENAPI_CSRF_PARAMETER, new Parameter()
                        .name(AuthConstants.CSRF_HEADER_NAME)
                        .in("header")
                        .required(true)
                        .description("从登录响应或会话查询结果的 csrfToken 获取")
                        .schema(new StringSchema())));
    }

    /** 为 Swagger UI 提供公开分组，排除内部服务路径。 */
    @Bean
    GroupedOpenApi publicApi() {
        return GroupedOpenApi.builder()
                .group("public")
                .pathsToExclude(INTERNAL_PATHS)
                .build();
    }

    /** 默认文档与内部文档共用 AI 服务的 Bearer 认证方案。 */
    @Bean
    OpenApiCustomizer knowledgeBearerDocumentation() {
        return api -> {
            if (api.getComponents() == null) {
                api.setComponents(new Components());
            }
            api.getComponents().addSecuritySchemes(KnowledgeController.BEARER_SCHEME,
                    new io.swagger.v3.oas.models.security.SecurityScheme()
                            .type(io.swagger.v3.oas.models.security.SecurityScheme.Type.HTTP)
                            .scheme("bearer")
                            .description("使用环境配置中的 AI 服务共享令牌"));
        };
    }

    /** 仅收录内部路径，并在该分组中声明 AI 服务使用的 Bearer 凭据。 */
    @Bean
    GroupedOpenApi internalApi(
            @Qualifier("knowledgeBearerDocumentation") OpenApiCustomizer knowledgeBearerDocumentation) {
        return GroupedOpenApi.builder()
                .group("internal")
                .pathsToMatch(INTERNAL_PATHS)
                .addOpenApiCustomizer(knowledgeBearerDocumentation)
                .build();
    }
}
