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

/**
 * 提供内置文案、静态 FAQ 与黑名单的站长管理接口。
 *
 * <p>所有端点要求已登录的 {@code OWNER} 角色，写请求还须携带有效的 {@code X-CSRF-Token}。
 * 未登录返回 401，缺少站长权限或 CSRF 校验失败返回 403。
 * 请求格式或业务字段不合法返回 {@code VALIDATION_FAILED}（422），
 * 查询或更新的目标不存在返回 {@code NOT_FOUND}（404）。
 * 配置冲突或超出总容量返回 {@code DATA_CONFLICT}（409），
 * 保存时存储不可用或缺失系统模板返回 {@code AGENT_UNAVAILABLE}（503）。
 */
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

    /**
     * 装配保护配置管理接口。
     *
     * @param agentProtectionService 查询、校验和发布保护配置的服务
     */
    public AgentProtectionController(AgentProtectionService agentProtectionService) {
        this.agentProtectionService = agentProtectionService;
    }

    /**
     * 列出可编辑的系统模板和 FAQ。
     *
     * @return 包含未软删除模板及其别名的成功响应，包含停用项
     */
    @GetMapping("/templates")
    public R<List<TemplateView>> templates() {
        return R.success(agentProtectionService.templates());
    }

    /**
     * 读取单个模板供编辑。
     *
     * @param id 路径中的模板 ID
     * @return 包含模板正文、启用状态和未软删除别名的成功响应
     */
    @GetMapping("/templates/{id}")
    public R<TemplateView> template(@PathVariable long id) {
        return R.success(agentProtectionService.template(id));
    }

    /**
     * 创建静态 FAQ，启用时至少提供一条启用别名。
     *
     * @param input FAQ 的 JSON 请求体，字段及完整载荷示例见 {@link TemplateInput}
     * @return 包含新模板 ID 和保存后配置的成功响应
     */
    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PostMapping("/templates")
    public R<TemplateView> createTemplate(@RequestBody TemplateInput input) {
        return R.success(agentProtectionService.saveTemplate(null, input));
    }

    /**
     * 更新 FAQ 的完整配置，或更新系统模板正文。
     * FAQ 更新会软删除未提交的旧别名。系统模板可只提交 {@code {"answer":"请稍后重试。"}}。
     *
     * @param id 路径中的模板 ID
     * @param input 模板 JSON 请求体，字段约束见 {@link TemplateInput}
     * @return 包含保存后的模板和别名的成功响应
     */
    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PutMapping("/templates/{id}")
    public R<TemplateView> updateTemplate(@PathVariable long id, @RequestBody TemplateInput input) {
        return R.success(agentProtectionService.saveTemplate(id, input));
    }

    /**
     * 幂等软删除 FAQ 及其别名。删除系统模板返回 {@code DATA_CONFLICT}（409）。
     *
     * @param id 路径中的模板 ID
     * @return 无业务载荷的成功响应，目标已删除或不存在时同样返回成功
     */
    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @DeleteMapping("/templates/{id}")
    public R<Void> deleteTemplate(@PathVariable long id) {
        agentProtectionService.deleteTemplate(id);
        return R.success(null);
    }

    /**
     * 列出可编辑的黑名单规则。
     *
     * @return 包含未软删除黑名单规则的成功响应，包含停用项
     */
    @GetMapping("/blocks")
    public R<List<BlockView>> blocks() {
        return R.success(agentProtectionService.blocks());
    }

    /**
     * 读取单条黑名单规则供编辑。
     *
     * @param id 路径中的黑名单规则 ID
     * @return 包含规则模式、归一化短语、优先级和启用状态的成功响应
     */
    @GetMapping("/blocks/{id}")
    public R<BlockView> block(@PathVariable long id) {
        return R.success(agentProtectionService.block(id));
    }

    /**
     * 创建黑名单规则，后端归一化短语后保存。
     *
     * @param input 黑名单 JSON 请求体，字段及载荷示例见 {@link BlockInput}
     * @return 包含新规则 ID 和保存后配置的成功响应
     */
    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PostMapping("/blocks")
    public R<BlockView> createBlock(@RequestBody BlockInput input) {
        return R.success(agentProtectionService.saveBlock(null, input));
    }

    /**
     * 更新黑名单规则的完整配置。
     *
     * @param id 路径中的黑名单规则 ID
     * @param input 黑名单 JSON 请求体，字段约束见 {@link BlockInput}
     * @return 包含保存后规则和归一化短语的成功响应
     */
    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @PutMapping("/blocks/{id}")
    public R<BlockView> updateBlock(@PathVariable long id, @RequestBody BlockInput input) {
        return R.success(agentProtectionService.saveBlock(id, input));
    }

    /**
     * 幂等软删除黑名单规则。
     *
     * @param id 路径中的黑名单规则 ID
     * @return 无业务载荷的成功响应，目标不存在、已删除或属于 FAQ 别名时同样返回成功
     */
    @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF)
    @DeleteMapping("/blocks/{id}")
    public R<Void> deleteBlock(@PathVariable long id) {
        agentProtectionService.deleteBlock(id);
        return R.success(null);
    }

    /**
     * 将请求体反序列化失败转换为管理端校验错误。
     *
     * @return {@code VALIDATION_FAILED}（422）及固定提示，不回显异常或原始输入
     */
    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<R<Void>> invalidBody() {
        return ResponseEntity.unprocessableEntity()
                .body(R.failure("VALIDATION_FAILED", "请求参数格式不正确。", List.of()));
    }
}
