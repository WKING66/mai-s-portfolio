package dev.amai.portfolio.knowledge.controller;

import static dev.amai.portfolio.document.constant.DocumentPolicy.REQUEST_ID_PATTERN;

import cn.dev33.satoken.annotation.SaCheckRole;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import dev.amai.portfolio.common.PageRequest;
import dev.amai.portfolio.common.PageVO;
import dev.amai.portfolio.common.R;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.component.KnowledgeVectorClient;
import dev.amai.portfolio.knowledge.entity.request.KnowledgeDocumentListRequest;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.Dashboard;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.DocumentIndex;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.FailedCleanup;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.VectorOverview;
import dev.amai.portfolio.knowledge.service.KnowledgeAdminService;
import dev.amai.portfolio.knowledge.service.KnowledgeSyncService;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.web.exception.ApiException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import java.util.List;
import lombok.RequiredArgsConstructor;
import org.springdoc.core.annotations.ParameterObject;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** 站长通过登录会话查看索引并执行维护，写操作同时遵循站点的 CSRF 校验。 */
@RestController
@RequestMapping("/api/v1/admin/knowledge")
@SaCheckRole(AuthConstants.OWNER_ROLE)
@SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
@Tag(name = "知识索引管理")
@RequiredArgsConstructor
public class KnowledgeAdminController {
    private final KnowledgeAdminService knowledgeAdminService;
    private final KnowledgeSyncService knowledgeSyncService;
    private final KnowledgeVectorClient knowledgeVectorClient;

    /** 指定文档当前修订及本次设置的可见性等级。 */
    public record VisibilityRequest(
            @NotNull
            @Positive
            Long revision,

            @NotNull
            @Pattern(regexp = REQUEST_ID_PATTERN)
            String requestId,

            @NotNull
            @Pattern(regexp = "L[123]")
            @Schema(allowableValues = {"L1", "L2", "L3"})
            String visibilityLevel) {}

    /** documentIds 省略时对账所有文档及已有队列项；dryRun 为 true 时仅统计差异。 */
    @Schema(additionalProperties = Schema.AdditionalPropertiesValue.FALSE)
    public record ReconcileRequest(
            @Size(max = 100)
            List<
                    @NotNull
                    @Positive
                    Long> documentIds,

            @Schema(defaultValue = "false")
            Boolean dryRun) {
        @JsonAnySetter
        void rejectUnknown(String property, Object ignored) {
            // 字段拼错可能把指定范围或预演变成全量写入，绑定阶段必须拒绝。
            throw new IllegalArgumentException("Unknown knowledge reconcile field: " + property);
        }
    }

    /** 省略 documentIds 扫描所有文档；dryRun 为 true 时返回可补录数量并跳过写入。 */
    @Schema(additionalProperties = Schema.AdditionalPropertiesValue.FALSE)
    public record BackfillRequest(
            @Size(max = 100)
            List<
                    @NotNull
                    @Positive
                    Long> documentIds,

            @Schema(defaultValue = "false")
            Boolean dryRun) {
        @JsonAnySetter
        void rejectUnknown(String property, Object ignored) {
            throw new IllegalArgumentException("Unknown knowledge backfill field: " + property);
        }
    }

    @GetMapping("/overview")
    @Operation(summary = "读取文档索引总览")
    public R<Dashboard> overview() {
        KnowledgeAdminService.Overview overview = knowledgeAdminService.overview();
        VectorOverview vectors;
        try {
            vectors = knowledgeVectorClient.overview();
        } catch (ApiException unavailable) {
            // AI Server 故障时仍展示真实的 Java 队列状态，空字段在管理端显示为不可用。
            vectors = null;
        }
        return R.ok(new Dashboard(overview.documents(), overview.queueCounts(), vectors));
    }

    @GetMapping("/vector-space")
    @Operation(summary = "读取向量空间状态")
    public R<VectorOverview> vectorSpace() {
        return R.ok(knowledgeVectorClient.overview());
    }

    @GetMapping("/documents")
    @Operation(summary = "分页检查文档索引")
    public R<PageVO<DocumentIndex>> documents(@Valid @ParameterObject KnowledgeDocumentListRequest request) {
        return R.ok(knowledgeAdminService.documents(request));
    }

    @GetMapping("/documents/{id}")
    @Operation(summary = "读取单篇文档索引属性")
    public R<DocumentIndex> document(@PathVariable @Positive long id) {
        return R.ok(knowledgeAdminService.document(id));
    }

    @PatchMapping("/documents/{id}/visibility")
    @Operation(summary = "修改文档可见性", parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<KnowledgeAdminService.Visibility> visibility(@PathVariable @Positive long id,
            @Valid @RequestBody VisibilityRequest request) {
        return R.ok(knowledgeAdminService.visibility(id, request.revision(), request.requestId(),
                DocumentVisibilityLevel.valueOf(request.visibilityLevel())));
    }

    @PostMapping("/documents/{id}/retry")
    @Operation(summary = "重试单篇同步任务", description = "可用失败清理任务返回的 sourceId 重试已删除文档。",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<KnowledgeSyncService.Retry> retry(@PathVariable @Positive long id) {
        return R.ok(knowledgeSyncService.retry(id));
    }

    @GetMapping("/sync/failed-cleanups")
    @Operation(summary = "分页读取已终止的清理任务", description = "包含文档永久删除后保留的彻底清理任务。")
    public R<PageVO<FailedCleanup>> failedCleanups(@Valid @ParameterObject PageRequest request) {
        return R.ok(knowledgeAdminService.failedCleanups(request));
    }

    @PostMapping("/sync/reconcile")
    @Operation(summary = "对账文档索引同步目标", parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<KnowledgeSyncService.Reconcile> reconcile(@Valid @RequestBody ReconcileRequest request) {
        return R.ok(knowledgeSyncService.reconcile(null, request.documentIds(), Boolean.TRUE.equals(request.dryRun())));
    }

    @PostMapping("/sync/backfill")
    @Operation(summary = "补录尚未登记的文档", parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<KnowledgeSyncService.Backfill> backfill(@Valid @RequestBody BackfillRequest request) {
        return R.ok(knowledgeSyncService.backfill(null, request.documentIds(), Boolean.TRUE.equals(request.dryRun())));
    }
}
