package dev.amai.portfolio.knowledge.controller;

import dev.amai.portfolio.common.R;
import dev.amai.portfolio.knowledge.component.DocumentAuthSnapshot;
import dev.amai.portfolio.knowledge.component.PublicSiteCatalogSnapshot;
import dev.amai.portfolio.knowledge.service.KnowledgeSyncService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Tag(name = "知识同步", description = "供 AI 执行方领取任务、更新租约、校验引用及修复队列")
@SecurityRequirement(name = KnowledgeController.BEARER_SCHEME)
@ApiResponse(responseCode = "400", description = "请求字段缺失、格式不正确或来源编码无效")
@ApiResponse(responseCode = "401", description = "缺少有效的 AI 服务令牌")
@ApiResponse(responseCode = "500", description = "知识服务内部错误")
@ApiResponse(responseCode = "503", description = "知识存储暂不可用，可稍后重试")
@RequestMapping(value = KnowledgeController.PREFIX, produces = MediaType.APPLICATION_JSON_VALUE)
public class KnowledgeController {
    private static final Logger log = LoggerFactory.getLogger(KnowledgeController.class);

    public static final String PREFIX = "/internal/v1/knowledge";

    public static final String SITE_CATALOG_PATH = "/site-catalog";

    public static final String REBUILD_SOURCES_PATH = "/rebuild/sources";

    public static final String BEARER_SCHEME = "knowledgeBearer";

    @Schema(description = "领取请求")
    public record ClaimInput(
            @NotBlank
            @Schema(description = "执行方标识，仅用于关联领取日志，无需持久化；租约由令牌标识")
            String workerId,

            @Min(1)
            @Max(8)
            @Schema(description = "领取上限，省略时领取一条", defaultValue = "1")
            Integer limit,

            @Size(min = 1, max = 1)
            @Schema(description = "允许处理的来源类型编码，仅支持文档（1），省略时处理文档")
            List<
                    @NotNull
                    @Min(1)
                    @Max(1)
                    Integer> sourceTypes) {}

    @Schema(description = "续租时回传的租约身份")
    public record LeaseInput(
            @NotNull
            @Min(1)
            @Max(1)
            @Schema(description = "知识源类型编码，文档为 1", allowableValues = "1")
            Integer sourceType,

            @NotNull
            @Positive
            @Schema(description = "源记录 ID")
            Long sourceId,

            @NotNull
            @Positive
            @Schema(description = "领取时的队列变更序号")
            Long changeSeq,

            @NotNull
            @Schema(description = "领取时取得的租约令牌")
            UUID leaseToken) {
        KnowledgeSyncService.Lease lease() {
            return new KnowledgeSyncService.Lease(sourceType, sourceId, changeSeq, leaseToken);
        }
    }

    @Schema(description = "执行方提交的成功回报")
    public record CompleteInput(
            @NotNull
            @Min(1)
            @Max(1)
            @Schema(description = "知识源类型编码，文档为 1", allowableValues = "1")
            Integer sourceType,

            @NotNull
            @Positive
            @Schema(description = "源记录 ID")
            Long sourceId,

            @NotNull
            @Positive
            @Schema(description = "领取时的队列变更序号")
            Long changeSeq,

            @NotNull
            @Schema(description = "领取时取得的租约令牌")
            UUID leaseToken,

            @PositiveOrZero
            @Schema(description = "执行方可选回传的分块数，构建须为正数，撤回和彻底清除须为零")
            Integer chunkCount) {}

    @Schema(description = "执行方提交的失败回报")
    public record FailInput(
            @NotNull
            @Min(1)
            @Max(1)
            @Schema(description = "知识源类型编码，文档为 1", allowableValues = "1")
            Integer sourceType,

            @NotNull
            @Positive
            @Schema(description = "源记录 ID")
            Long sourceId,

            @NotNull
            @Positive
            @Schema(description = "领取时的队列变更序号")
            Long changeSeq,

            @NotNull
            @Schema(description = "领取时取得的租约令牌")
            UUID leaseToken,

            @NotNull
            @Min(1)
            @Max(4)
            @Schema(description = "失败原因编码")
            Integer errorKind,

            @Schema(description = "是否为永久失败")
            boolean permanent) {}

    @Schema(description = "检索执行方提供的单条候选引用")
    public record AuthItem(
            @NotNull
            @Min(1)
            @Max(1)
            @Schema(description = "知识源类型编码，文档为 1", allowableValues = "1")
            Integer sourceType,

            @NotNull
            @Positive
            @Schema(description = "源记录 ID")
            Long sourceId,

            @NotNull
            @Positive
            @Schema(description = "候选索引记录对应的队列变更序号")
            Long changeSeq) {}

    @Schema(description = "内部批量引用授权请求")
    public record AuthInput(
            @NotNull
            @Size(max = 50)
            @Schema(description = "最多 50 条待校验候选引用")
            List<
                    @NotNull
                    @Valid
                    AuthItem> items) {}

    @Schema(description = "手动重试请求")
    public record RetryInput(
            @NotNull
            @Min(1)
            @Max(1)
            @Schema(description = "需重试的知识源类型编码，文档为 1", allowableValues = "1")
            Integer sourceType,

            @NotNull
            @Positive
            @Schema(description = "源记录 ID")
            Long sourceId) {}

    @Schema(description = "补录请求")
    public record BackfillInput(
            @Size(min = 1, max = 1)
            @Schema(description = "补录只扫描所选知识源类型。当前仅支持文档（1），省略时扫描文档")
            List<
                    @NotNull
                    @Min(1)
                    @Max(1)
                    Integer> sourceTypes,

            @Schema(description = "是否仅统计可入队数")
            boolean dryRun) {}

    @Schema(description = "队列对账请求")
    public record ReconcileInput(
            @Size(min = 1, max = 1)
            @Schema(description = "对账只检查所选知识源类型。当前仅支持文档（1），省略时对账文档")
            List<
                    @NotNull
                    @Min(1)
                    @Max(1)
                    Integer> sourceTypes,

            @Schema(description = "所选类型内的来源 ID，省略时检查该类型的当前来源与历史入队来源")
            List<
                    @NotNull
                    @Positive
                    Long> sourceIds) {}

    @Schema(description = "续租结果")
    public record Renewal(
            @Schema(description = "新的租约到期时间")
            Instant leaseUntil) {}

    @Schema(description = "任务完成确认")
    public record Completion(
            @Schema(description = "任务完成状态")
            String status,

            @Schema(description = "本次完成前是否已应用相同结果")
            boolean alreadyApplied) {}

    @Schema(description = "批量引用授权响应")
    public record Authorization(
            @Schema(description = "与请求中候选顺序对应的授权判定")
            List<DocumentAuthSnapshot.Decision> items) {}

    private final KnowledgeSyncService knowledgeSyncService;

    private final DocumentAuthSnapshot auth;

    private final PublicSiteCatalogSnapshot siteCatalog;

    public KnowledgeController(KnowledgeSyncService knowledgeSyncService, DocumentAuthSnapshot auth,
            PublicSiteCatalogSnapshot siteCatalog) {
        this.knowledgeSyncService = knowledgeSyncService;
        this.auth = auth;
        this.siteCatalog = siteCatalog;
    }

    @Operation(summary = "领取知识同步任务", description = "领取到期任务并返回下一次调度时间")
    @ApiResponse(responseCode = "200", description = "领取到期任务并返回下一次调度时间")
    @PostMapping("/sync/claims")
    public R<KnowledgeSyncService.Claims> claim(
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "执行方标识、领取上限和文档来源筛选")
            @Valid
            @RequestBody
            ClaimInput input) {
        int limit = input.limit() == null ? 1 : input.limit();
        KnowledgeSyncService.Claims claimBatch = input.sourceTypes() == null ? knowledgeSyncService.claim(limit)
                : knowledgeSyncService.claim(limit, input.sourceTypes().getFirst());
        if (log.isDebugEnabled()) {
            String workerId = input.workerId().substring(0, Math.min(input.workerId().length(), 128))
                    .replaceAll("[\\p{Cntrl}\\p{Zl}\\p{Zp}]", "_");
            log.debug("知识同步领取 workerId={}，任务数={}", workerId, claimBatch.claims().size());
        }
        return R.ok(claimBatch);
    }

    @Operation(summary = "读取租约对应的知识投影", description = "租约有效且目标未变化时返回投影")
    @ApiResponse(responseCode = "200", description = "租约有效且目标未变化时返回投影，清理任务的投影字段为空")
    @ApiResponse(responseCode = "409", description = "租约已过期、已被替换或投影发生变化")
    @GetMapping("/sync/claims/{queueId}/projection")
    public R<KnowledgeSyncService.ProjectionResponse> projection(
            @Parameter(description = "知识同步队列记录 ID")
            @PathVariable
            @Positive
            long queueId,
            @Parameter(description = "领取任务时的队列变更序号")
            @RequestParam
            @Positive
            long changeSeq,
            @Parameter(description = "领取任务时的租约令牌")
            @RequestParam
            UUID leaseToken) {
        return R.ok(knowledgeSyncService.projection(queueId, changeSeq, leaseToken));
    }

    @Operation(summary = "为知识同步任务续租", description = "延长当前执行方的有效租约并返回到期时间")
    @ApiResponse(responseCode = "200", description = "延长当前执行方的有效租约并返回到期时间")
    @ApiResponse(responseCode = "409", description = "租约已过期或已被替换")
    @PostMapping("/sync/claims/{queueId}/renew")
    public R<Renewal> renew(
            @Parameter(description = "知识同步队列记录 ID")
            @PathVariable
            @Positive
            long queueId,
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "领取时取得的租约身份")
            @Valid
            @RequestBody
            LeaseInput input) {
        return R.ok(new Renewal(knowledgeSyncService.renew(queueId, input.lease())));
    }

    @Operation(summary = "回报知识同步成功", description = "确认当前目标已执行并完成队列任务")
    @ApiResponse(responseCode = "200", description = "确认当前目标已执行并完成队列任务")
    @ApiResponse(responseCode = "409", description = "租约已过期或已被替换")
    @PostMapping("/sync/claims/{queueId}/complete")
    public R<Completion> complete(
            @Parameter(description = "知识同步队列记录 ID")
            @PathVariable
            @Positive
            long queueId,
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "租约身份及可选分块数")
            @Valid
            @RequestBody
            CompleteInput input) {
        boolean alreadyApplied = knowledgeSyncService.complete(queueId, new KnowledgeSyncService.Lease(
                input.sourceType(), input.sourceId(), input.changeSeq(), input.leaseToken()), input.chunkCount());
        return R.ok(new Completion("completed", alreadyApplied));
    }

    @Operation(summary = "回报知识同步失败", description = "按失败原因和尝试次数安排重试或终止")
    @ApiResponse(responseCode = "200", description = "按失败原因和尝试次数安排重试或终止")
    @ApiResponse(responseCode = "409", description = "租约已过期或已被替换")
    @PostMapping("/sync/claims/{queueId}/fail")
    public R<KnowledgeSyncService.Failure> fail(
            @Parameter(description = "知识同步队列记录 ID")
            @PathVariable
            @Positive
            long queueId,
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "租约身份、错误分类及永久失败标记")
            @Valid
            @RequestBody
            FailInput input) {
        return R.ok(knowledgeSyncService.fail(queueId, new KnowledgeSyncService.Lease(
                input.sourceType(), input.sourceId(), input.changeSeq(), input.leaseToken()),
                input.errorKind(), input.permanent()));
    }

    @Operation(summary = "读取公开站点内容目录", description = "返回公开且允许索引的标题级目录，供问答侧复用")
    @ApiResponse(responseCode = "200", description = "当前公开内容目录快照")
    @ApiResponse(responseCode = "403", description = "拒绝带浏览器 Origin 的请求")
    @GetMapping(SITE_CATALOG_PATH)
    public R<PublicSiteCatalogSnapshot.Catalog> siteCatalog() {
        return R.ok(siteCatalog.catalog());
    }

    @Operation(summary = "批量校验检索引用授权", description = "依请求顺序返回当前授权判定")
    @ApiResponse(responseCode = "200", description = "依请求顺序返回当前授权判定")
    @PostMapping("/auth/validate")
    public R<Authorization> validate(
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "待校验的候选引用列表")
            @Valid
            @RequestBody
            AuthInput input) {
        return R.ok(new Authorization(auth.validate(input.items().stream()
                .map(item -> new DocumentAuthSnapshot.Candidate(item.sourceType(), item.sourceId(), item.changeSeq()))
                .toList())));
    }

    @Operation(summary = "手动重试知识同步任务", description = "重新登记已变化的目标，或立即重排重试中和已终止的任务")
    @ApiResponse(responseCode = "200", description = "任务已重新进入即时队列")
    @ApiResponse(responseCode = "404", description = "文档尚未入队")
    @ApiResponse(responseCode = "409", description = "队列目标未变化且任务未处于重试或终止状态")
    @PostMapping("/sync/retry")
    public R<KnowledgeSyncService.Retry> retry(
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "需要重新安排同步的文档")
            @Valid
            @RequestBody
            RetryInput input) {
        return R.ok(knowledgeSyncService.retry(input.sourceId()));
    }

    @Operation(summary = "补录文档知识同步任务", description = "扫描可索引文档并补录缺失任务，支持预演")
    @ApiResponse(responseCode = "200", description = "扫描可索引文档并补录缺失任务，支持预演")
    @PostMapping("/sync/backfill")
    public R<KnowledgeSyncService.Backfill> backfill(
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "扫描来源及预演开关")
            @Valid
            @RequestBody
            BackfillInput input) {
        return R.ok(knowledgeSyncService.backfill(input.sourceTypes(), input.dryRun()));
    }

    /**
     * 查询离线重建需要覆盖的当前序号，供 AI 服务构建及切流确认。
     *
     * @return 可索引文档的版本列表
     */
    @GetMapping(REBUILD_SOURCES_PATH)
    @Operation(summary = "读取离线重建的知识来源版本")
    @ApiResponse(responseCode = "403", description = "拒绝带浏览器 Origin 的请求")
    @ApiResponse(responseCode = "404", description = "有可索引文档尚未登记知识版本")
    public R<List<KnowledgeSyncService.RebuildVersion>> rebuildVersions() {
        return R.ok(knowledgeSyncService.rebuildVersions());
    }

    /**
     * 读取一个指定序号的正式投影。版本变化或文档不可索引时拒绝返回正文。
     *
     * @param sourceId 此前列出的文档 ID
     * @param changeSeq 此前列出的文档序号
     * @return 带摘要的已脱敏投影
     */
    @GetMapping(REBUILD_SOURCES_PATH + "/{sourceId}")
    @Operation(summary = "读取指定重建来源的正式投影")
    @ApiResponse(responseCode = "403", description = "拒绝带浏览器 Origin 的请求")
    @ApiResponse(responseCode = "409", description = "来源版本已变更或已失去索引资格")
    public R<KnowledgeSyncService.RebuildProjection> rebuildProjection(
            @PathVariable @Positive long sourceId, @RequestParam @Positive long changeSeq) {
        return R.ok(knowledgeSyncService.rebuildProjection(sourceId, changeSeq));
    }

    @Operation(summary = "对账并修复文档同步任务", description = "比较当前文档投影和队列目标并修复差异")
    @ApiResponse(responseCode = "200", description = "比较当前文档投影和队列目标并修复差异")
    @PostMapping("/sync/reconcile")
    public R<KnowledgeSyncService.Reconcile> reconcile(
            @io.swagger.v3.oas.annotations.parameters.RequestBody(description = "要对账的来源和文档 ID 范围")
            @Valid
            @RequestBody
            ReconcileInput input) {
        return R.ok(knowledgeSyncService.reconcile(input.sourceTypes(), input.sourceIds()));
    }
}
