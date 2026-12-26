package dev.amai.portfolio.agent.controller;

import cn.dev33.satoken.annotation.SaCheckRole;
import dev.amai.portfolio.agent.client.AgentAiClient;
import dev.amai.portfolio.agent.entity.AgentSiteSettings;
import dev.amai.portfolio.agent.entity.request.UpdateAgentSiteSettings;
import dev.amai.portfolio.agent.service.AgentSiteSettingsService;
import dev.amai.portfolio.common.R;
import dev.amai.portfolio.system.api.AuthConstants;
import io.swagger.v3.oas.annotations.Operation;
import jakarta.validation.Valid;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpMethod;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestClientResponseException;
import tools.jackson.databind.JsonNode;

@RestController
@RequestMapping("/api/v1/admin/agent/settings")
@SaCheckRole(AuthConstants.OWNER_ROLE)
public class AgentSettingsController {
    private final AgentAiClient agentAiClient;

    private final AgentSiteSettingsService agentSiteSettingsService;

    public AgentSettingsController(AgentAiClient agentAiClient,
            AgentSiteSettingsService agentSiteSettingsService) {
        this.agentAiClient = agentAiClient;
        this.agentSiteSettingsService = agentSiteSettingsService;
    }

    @Operation(summary = "读取数字人站点级设置",
            description = "返回站内数字人总开关与全站/个人额度配置，仅站长可访问。")
    @GetMapping("/site")
    public R<AgentSiteSettings> readSite() {
        return R.success(agentSiteSettingsService.read());
    }

    @Operation(summary = "更新数字人站点级设置",
            description = "保存站内数字人总开关与额度配置，通过 expectedUpdatedAt 做乐观并发校验（冲突返回 409），仅站长可访问。")
    @PutMapping("/site")
    public R<AgentSiteSettings> updateSite(@Valid @RequestBody UpdateAgentSiteSettings request) {
        return R.success(agentSiteSettingsService.save(request));
    }

    @Operation(summary = "读取模型目录与路由总览",
            description = "透传读取 AI 配置中心的供应商、模型与路由目录并附带站点功能开关，响应禁止缓存。")
    @GetMapping("/catalog")
    public ResponseEntity<R<?>> readCatalog() {
        return relay(agentAiClient::readCatalog);
    }

    @Operation(summary = "读取供应商余额与钱包状态",
            description = "透传读取 AI 配置中心各供应商钱包与额度信息，上游错误按脱敏状态码返回。")
    @GetMapping("/catalog/wallets")
    public ResponseEntity<R<?>> readWallets() {
        return relay(() -> agentAiClient.readCatalog("/wallets"));
    }

    @Operation(summary = "新增模型供应商配置",
            description = "向 AI 配置中心注册新的模型供应商及其加密接入凭据，参数非法返回 422、冲突返回 409。")
    @PostMapping("/catalog/providers")
    public ResponseEntity<R<?>> addProvider(@RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.POST, "/providers", request));
    }

    @Operation(summary = "更新模型供应商配置",
            description = "按供应商 ID 更新接入地址、名称或凭据，并校验 expectedRevision（不匹配返回 409，目标不存在返回 404）。")
    @PutMapping("/catalog/providers/{id}")
    public ResponseEntity<R<?>> updateProvider(@PathVariable long id,
            @RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.PUT, "/providers/{id}", request, id));
    }

    @Operation(summary = "删除模型供应商",
            description = "仅允许删除不含模型配置的供应商，仍有模型返回 409，目标不存在返回 404。")
    @DeleteMapping("/catalog/providers/{id}")
    public ResponseEntity<R<?>> deleteProvider(@PathVariable long id) {
        return relay(() -> agentAiClient.deleteCatalog("/providers/{id}", id), CatalogDeletion.PROVIDER);
    }

    @Operation(summary = "新增模型目录项",
            description = "在指定供应商下新增可用模型配置，参数非法返回 422、重名冲突返回 409。")
    @PostMapping("/catalog/models")
    public ResponseEntity<R<?>> addModel(@RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.POST, "/models", request));
    }

    @Operation(summary = "更新模型目录项",
            description = "按模型 ID 更新模型参数与启用状态（候选优先级由路由链顺序决定），并校验 expectedRevision（不匹配返回 409，目标不存在返回 404）。")
    @PutMapping("/catalog/models/{id}")
    public ResponseEntity<R<?>> updateModel(@PathVariable long id,
            @RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.PUT, "/models/{id}", request, id));
    }

    @Operation(summary = "删除模型目录项",
            description = "仅允许删除未被执行链引用的模型，仍被引用返回 409 并列出执行链，目标不存在返回 404。")
    @DeleteMapping("/catalog/models/{id}")
    public ResponseEntity<R<?>> deleteModel(@PathVariable long id) {
        return relay(() -> agentAiClient.deleteCatalog("/models/{id}", id), CatalogDeletion.MODEL);
    }

    @Operation(summary = "测试单个模型连通性",
            description = "触发 AI 配置中心对指定模型执行一次探活调用并返回脱敏结果，服务不可用返回 503。")
    @PostMapping("/catalog/models/{id}/test")
    public ResponseEntity<R<?>> testModel(@PathVariable long id) {
        return relay(() -> agentAiClient.testModel(id));
    }

    @Operation(summary = "替换指定任务类型的模型路由链",
            description = "按任务类型编码整体替换候选模型顺序与降级链，参数非法返回 422。")
    @PutMapping("/catalog/routes/{type}")
    public ResponseEntity<R<?>> replaceRoute(@PathVariable int type,
            @RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.PUT, "/routes/{type}", request, type));
    }

    @Operation(summary = "读取 Prompt 模板目录",
            description = "读取 AI 配置中心全部 Prompt 模板及其当前生效版本摘要。")
    @GetMapping("/catalog/prompts")
    public ResponseEntity<R<?>> readPrompts() {
        return relay(() -> agentAiClient.readCatalog("/prompts"));
    }

    @Operation(summary = "读取指定 Prompt 的历史版本列表",
            description = "按 Prompt ID 返回历史发布版本记录，目标不存在返回 404。")
    @GetMapping("/catalog/prompts/{id}/versions")
    public ResponseEntity<R<?>> readPromptVersions(@PathVariable long id) {
        return relay(() -> agentAiClient.readCatalog("/prompts/{id}/versions", id));
    }

    @Operation(summary = "发布 Prompt 新版本",
            description = "为指定 Prompt 创建新的不可变版本并立即更新生效版本指针，参数非法返回 422、版本冲突返回 409。")
    @PostMapping("/catalog/prompts/{id}/versions")
    public ResponseEntity<R<?>> publishPromptVersion(@PathVariable long id,
            @RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.POST, "/prompts/{id}/versions", request, id));
    }

    @Operation(summary = "切换 Prompt 生效版本",
            description = "按目标版本 ID（version_id）切换指定 Prompt 的生效版本，校验 expectedActiveVersionId（不匹配返回 409，目标不存在返回 404）。")
    @PutMapping("/catalog/prompts/{id}/active-version")
    public ResponseEntity<R<?>> activatePromptVersion(@PathVariable long id,
            @RequestBody Map<String, Object> request) {
        return relay(() -> agentAiClient.writeCatalog(HttpMethod.PUT, "/prompts/{id}/active-version", request, id));
    }

    private ResponseEntity<R<?>> relay(Supplier<Map<String, Object>> loadSettings) {
        return relay(loadSettings, CatalogDeletion.NONE);
    }

    private ResponseEntity<R<?>> relay(Supplier<Map<String, Object>> loadSettings, CatalogDeletion deletion) {
        // 浏览器只接收脱敏结果。上游异常正文可能包含内部配置，不直接透传。
        if (!agentAiClient.isConfigured()) {
            return failure(503, "AI_SETTINGS_UNAVAILABLE", "数字人配置中心尚未连接。");
        }
        try {
            Map<String, Object> result = loadSettings.get();
            if (result == null) {
                return failure(503, "AI_SETTINGS_UNAVAILABLE", "数字人配置中心暂不可用。");
            }
            // 功能开关归网站。即使关闭，OWNER 仍可进入设置并完成供应商配置。
            Map<String, Object> settings = new LinkedHashMap<>(result);
            settings.put("featureEnabled", agentSiteSettingsService.read().agentEnabled());
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(R.success(settings));
        } catch (RestClientResponseException error) {
            return upstreamFailure(error, deletion);
        } catch (RestClientException error) {
            return failure(503, "AI_SETTINGS_UNAVAILABLE", "数字人配置中心暂不可用。");
        }
    }

    private ResponseEntity<R<?>> upstreamFailure(RestClientResponseException error, CatalogDeletion deletion) {
        return switch (error.getStatusCode().value()) {
            case 404 -> failure(404, "AI_SETTINGS_NOT_FOUND", "配置已不存在，请刷新后再试。");
            case 409 -> conflict(error, deletion);
            case 422 -> failure(422, "AI_SETTINGS_INVALID", deletion == CatalogDeletion.NONE
                    ? "无法保存，请检查模型、链顺序及供应商接入参数。"
                    : "无法删除，请检查要删除的配置编号。");
            default -> failure(503, "AI_SETTINGS_UNAVAILABLE", "数字人配置中心暂不可用。");
        };
    }

    private enum CatalogDeletion {
        NONE, PROVIDER, MODEL
    }

    private ResponseEntity<R<?>> conflict(RestClientResponseException error, CatalogDeletion deletion) {
        // 只解释当前删除资源对应的冲突码，避免把上游异常元数据展示给用户。
        JsonNode body = deletion == CatalogDeletion.NONE ? null : conflictBody(error);
        if (body != null) {
            String code = body.path("code").asText();
            if (deletion == CatalogDeletion.MODEL && "MODEL_IN_ROUTE".equals(code)) {
                return modelInRoute(body.path("routeTypes"));
            }
            if (deletion == CatalogDeletion.PROVIDER && "PROVIDER_HAS_MODELS".equals(code)) {
                return providerHasModels(body.path("modelCount"));
            }
        }
        return failure(409, "AI_SETTINGS_CONFLICT", "配置冲突，请重新读取并核对后再试。");
    }

    private JsonNode conflictBody(RestClientResponseException error) {
        try {
            return error.getResponseBodyAs(JsonNode.class);
        } catch (RestClientException | IllegalStateException invalidResponse) {
            return null;
        }
    }

    private ResponseEntity<R<?>> modelInRoute(JsonNode routeTypes) {
        List<String> names = new ArrayList<>();
        List<String> details = new ArrayList<>();
        if (routeTypes.isArray()) {
            for (JsonNode type : routeTypes) {
                if (type.isIntegralNumber() && type.canConvertToInt()) {
                    switch (type.intValue()) {
                        case 1 -> addRoute(names, details, "对话回答", "CHAT_REPLY");
                        case 2 -> addRoute(names, details, "向量检索", "EMBEDDING");
                        default -> { }
                    }
                }
            }
        }
        String chains = names.isEmpty() ? "" : "（" + String.join("、", names) + "）";
        return ResponseEntity.status(409).cacheControl(CacheControl.noStore())
                .body(R.failure("AI_SETTINGS_MODEL_IN_ROUTE",
                        "该模型正在被执行链引用" + chains + "，请先从执行链移出后再删除。", details));
    }

    private void addRoute(List<String> names, List<String> details, String name, String code) {
        if (!details.contains(code)) {
            names.add(name);
            details.add(code);
        }
    }

    private ResponseEntity<R<?>> providerHasModels(JsonNode count) {
        String models = count.isIntegralNumber() && count.canConvertToLong() && count.longValue() > 0
                ? " " + count.longValue() + " 个模型配置" : "模型配置";
        return failure(409, "AI_SETTINGS_PROVIDER_HAS_MODELS",
                "该供应商下仍有" + models + "，请先删除其下全部模型后再删除供应商。");
    }

    private ResponseEntity<R<?>> failure(int status, String code, String message) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore())
                .body(R.failure(code, message, List.of()));
    }
}
