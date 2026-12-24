package dev.amai.portfolio.agent.controller;

import cn.dev33.satoken.annotation.SaCheckRole;
import dev.amai.portfolio.agent.service.AgentProtectionService;
import dev.amai.portfolio.agent.service.AgentProtectionService.BlockInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.BlockView;
import dev.amai.portfolio.agent.service.AgentProtectionService.TemplateInput;
import dev.amai.portfolio.agent.service.AgentProtectionService.TemplateView;
import dev.amai.portfolio.common.R;
import dev.amai.portfolio.system.api.AuthConstants;
import io.swagger.v3.oas.annotations.Operation;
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

@RestController
@RequestMapping(AgentProtectionController.PATH)
@SaCheckRole(AuthConstants.OWNER_ROLE)
@SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
@Tag(name = "AI 向导确定性保护", description = "仅已登录的站长（OWNER）可访问，写操作需携带有效的 X-CSRF-Token")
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
    @Operation(summary = "列出系统模板和静态 FAQ",
            description = "返回未软删除的模板及其别名，包含停用项。")
    public R<List<TemplateView>> templates() {
        return R.success(agentProtectionService.templates());
    }

    @GetMapping("/templates/{id}")
    @Operation(summary = "读取模板",
            description = "返回模板及其未软删除的别名。模板不存在或已删除时返回 404。")
    public R<TemplateView> template(@PathVariable long id) {
        return R.success(agentProtectionService.template(id));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PostMapping("/templates")
    @Operation(summary = "创建静态 FAQ",
            description = "仅支持创建 FAQ。启用的 FAQ 至少需要一条启用别名，每个 FAQ 最多 16 条别名。"
                    + "未软删除的 FAQ 最多 128 条，黑名单与 FAQ 别名合计最多 512 条，包含停用项。")
    public R<TemplateView> createTemplate(@RequestBody TemplateInput input) {
        return R.success(agentProtectionService.saveTemplate(null, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PutMapping("/templates/{id}")
    @Operation(summary = "更新 FAQ 或系统模板",
            description = "FAQ 别名全量替换，未提交的旧别名会被软删除，归一化后重复的别名返回 409。"
                    + "系统模板 system_refusal 和 system_offline 仅允许修改 answer。模板不存在或已删除时返回 404。")
    public R<TemplateView> updateTemplate(@PathVariable long id, @RequestBody TemplateInput input) {
        return R.success(agentProtectionService.saveTemplate(id, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @DeleteMapping("/templates/{id}")
    @Operation(summary = "删除静态 FAQ",
            description = "幂等软删除 FAQ 及其别名。尝试删除系统模板时返回 409。")
    public R<Void> deleteTemplate(@PathVariable long id) {
        agentProtectionService.deleteTemplate(id);
        return R.success(null);
    }

    @GetMapping("/blocks")
    @Operation(summary = "列出黑名单规则",
            description = "返回未软删除的黑名单规则，包含停用项。")
    public R<List<BlockView>> blocks() {
        return R.success(agentProtectionService.blocks());
    }

    @GetMapping("/blocks/{id}")
    @Operation(summary = "读取黑名单规则",
            description = "目标不存在、已删除或属于 FAQ 别名时返回 404。")
    public R<BlockView> block(@PathVariable long id) {
        return R.success(agentProtectionService.block(id));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PostMapping("/blocks")
    @Operation(summary = "创建黑名单规则",
            description = "mode 为 1（CONTAINS，子串）或 2（WORD，ASCII 单词），禁止使用 3（FAQ_ALIAS）。"
                    + "短语依次经过 NFKC、转小写、去零宽字符、折叠空白和仅去首尾空格，剩余控制字符会被拒绝。"
                    + "priority 必填，范围 0 至 999，数值越小越优先。仅启用的规则参与匹配。")
    public R<BlockView> createBlock(@RequestBody BlockInput input) {
        return R.success(agentProtectionService.saveBlock(null, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PutMapping("/blocks/{id}")
    @Operation(summary = "更新黑名单规则",
            description = "mode 为 1（CONTAINS）或 2（WORD）。短语采用与创建相同的归一化和校验规则。"
                    + "目标不存在、已删除或属于 FAQ 别名时返回 404。")
    public R<BlockView> updateBlock(@PathVariable long id, @RequestBody BlockInput input) {
        return R.success(agentProtectionService.saveBlock(id, input));
    }

    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @DeleteMapping("/blocks/{id}")
    @Operation(summary = "删除黑名单规则",
            description = "幂等软删除黑名单规则。不存在、已删除或属于 FAQ 别名时也返回成功。")
    public R<Void> deleteBlock(@PathVariable long id) {
        agentProtectionService.deleteBlock(id);
        return R.success(null);
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<R<Void>> invalidBody() {
        return ResponseEntity.unprocessableEntity()
                .body(R.failure("VALIDATION_FAILED", "请求参数格式不正确。", List.of()));
    }
}
