package dev.amai.portfolio.agent.controller;

import cn.dev33.satoken.annotation.SaCheckRole;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import dev.amai.portfolio.agent.service.AgentProtectionService.BlockInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.BlockView;
import dev.amai.portfolio.agent.service.AgentProtectionService.TemplateInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.TemplateView;
import dev.amai.portfolio.common.R;
import dev.amai.portfolio.system.api.AuthConstants;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;
import java.util.List;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** 站长管理内置文案、静态 FAQ 与黑名单的入口。 */
@RestController
@RequestMapping(AgentProtectionController.PATH)
@SaCheckRole(AuthConstants.OWNER_ROLE)
@SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
@Tag(name = "AI 向导确定性保护", description = "仅站长可管理配置，写操作需要 CSRF 令牌")
@ApiResponse(responseCode = "401", description = "未登录")
@ApiResponse(responseCode = "403", description = "没有站长权限或 CSRF 校验失败")
@ApiResponse(responseCode = "409", description = "键或短语冲突、配置已达容量上限或尝试删除系统模板")
@ApiResponse(responseCode = "422", description = "配置字段不符合要求")
public class AgentProtectionController {
    static final String PATH = "/api/v1/admin/agent/settings/protection";

    private final AgentProtectionService agentProtectionService;

    public AgentProtectionController(AgentProtectionService agentProtectionService) {
        this.agentProtectionService = agentProtectionService;
    }

    @GetMapping("/templates")
    public R<List<TemplateView>> templates() {
        return R.success(agentProtectionService.templates());
    }

    @GetMapping("/templates/{id}")
    public R<TemplateView> template(@PathVariable long id) {
        return R.success(agentProtectionService.template(id));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PostMapping("/templates")
    public R<TemplateView> createTemplate(@RequestBody TemplateInput input) {
        return R.success(agentProtectionService.saveTemplate(null, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PutMapping("/templates/{id}")
    public R<TemplateView> updateTemplate(@PathVariable long id, @RequestBody TemplateInput input) {
        return R.success(agentProtectionService.saveTemplate(id, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @DeleteMapping("/templates/{id}")
    public R<Void> deleteTemplate(@PathVariable long id) {
        agentProtectionService.deleteTemplate(id);
        return R.success(null);
    }

    @GetMapping("/blocks")
    public R<List<BlockView>> blocks() {
        return R.success(agentProtectionService.blocks());
    }

    @GetMapping("/blocks/{id}")
    public R<BlockView> block(@PathVariable long id) {
        return R.success(agentProtectionService.block(id));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PostMapping("/blocks")
    public R<BlockView> createBlock(@RequestBody BlockInput input) {
        return R.success(agentProtectionService.saveBlock(null, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PutMapping("/blocks/{id}")
    public R<BlockView> updateBlock(@PathVariable long id, @RequestBody BlockInput input) {
        return R.success(agentProtectionService.saveBlock(id, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @DeleteMapping("/blocks/{id}")
    public R<Void> deleteBlock(@PathVariable long id) {
        agentProtectionService.deleteBlock(id);
        return R.success(null);
    }

    /** 不把 JSON 反序列化异常或原始输入写入配置接口的错误响应。 */
    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<R<Void>> invalidBody() {
        return ResponseEntity.unprocessableEntity()
                .body(R.failure("VALIDATION_FAILED", "请求参数格式不正确。", List.of()));
    }
}
