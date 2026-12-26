package dev.amai.portfolio.blog.controller;

import static dev.amai.portfolio.blog.constant.BlogPolicy.*;
import static dev.amai.portfolio.document.constant.DocumentPolicy.REQUEST_ID_PATTERN;

import cn.dev33.satoken.annotation.*;
import cn.hutool.core.collection.CollUtil;
import dev.amai.portfolio.blog.entity.request.*;
import dev.amai.portfolio.blog.entity.vo.*;
import dev.amai.portfolio.blog.enums.BlogAction;
import dev.amai.portfolio.blog.service.BlogService;
import dev.amai.portfolio.common.ContentListRequest;
import dev.amai.portfolio.common.PageRequest;
import dev.amai.portfolio.common.PageVO;
import dev.amai.portfolio.common.R;
import dev.amai.portfolio.common.ViewPageVO;
import dev.amai.portfolio.document.api.DocumentExportService;
import dev.amai.portfolio.document.api.DocumentImportTaskService;
import dev.amai.portfolio.document.entity.vo.DocumentImportTaskVo;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.system.api.OwnerView;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.springdoc.core.annotations.ParameterObject;
import org.springframework.http.*;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;

/** HTTP 参数与响应适配；权限/修订/资源规则由认证层及业务服务承担。 */
@RestController
@RequestMapping("/api/v1/blogs")
@Tag(name = "博客")
public class BlogController {
    private final BlogService blogService;
    private final DocumentExportService documentExportService;

    private final DocumentImportTaskService documentImportTaskService;

    public BlogController(BlogService blogService, DocumentExportService documentExportService,
            DocumentImportTaskService documentImportTaskService) {
        this.blogService = blogService;
        this.documentExportService = documentExportService;
        this.documentImportTaskService = documentImportTaskService;
    }

    @OwnerView
    @GetMapping
    @Operation(summary = "分页读取博客", description = "PUBLIC 默认读取正式正文；MANAGE 需要 OWNER，可按 status=DRAFT/PUBLISHED 筛选；两种视图均可用 keyword 搜索；keyword 最多50字符，按当前编辑标题或文章标识进行不区分大小写的字面子串搜索。")
    public ResponseEntity<R<ViewPageVO<BlogCardVo>>> list(
            @Valid @ParameterObject @ModelAttribute ContentListRequest input) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(R.success(blogService.list(input)));
    }

    @GetMapping(value = "/meta", produces = MediaType.APPLICATION_JSON_VALUE)
    @Operation(summary = "读取公开博客元数据",
            description = "按发布时间和 ID 倒序。省略 slugs 时返回最近 100 篇；传入时最多 50 个标识，未公开或不存在的文章自动省略。")
    @ApiResponse(responseCode = "200", description = "公开博客元数据", useReturnTypeSchema = true)
    @ApiResponse(responseCode = "422", description = "标识不合法或超出批量上限",
            content = @Content(mediaType = MediaType.APPLICATION_JSON_VALUE, schema = @Schema(implementation = R.class)))
    public ResponseEntity<R<List<BlogMetaVo>>> meta(
            @Valid @ParameterObject @ModelAttribute(binding = false) BlogMetaQuery query) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(R.success(blogService.publicMeta(query.selectedSlugs())));
    }

    @GetMapping("/by-slug/{slug}")
    @Operation(summary = "读取公开文章", description = "下架文章返回 404；普通图片直接返回 同源媒体路径。")
    public ResponseEntity<R<PublicBlogVo>> article(@PathVariable String slug) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(R.success(blogService.publicArticle(slug)));
    }

    @PostMapping("/by-slug/{slug}/views")
    @Operation(summary = "记录公开文章浏览",
            description = "仅记录浏览器同源请求，开启 HTTPS 要求时必须使用 HTTPS。"
                    + "每篇文章按登录账号或匿名连接 IP 滚动去重 8 小时。"
                    + "成功返回新计数，重复、未公开、来源不符或统计异常时返回空。")
    public ResponseEntity<R<Long>> recordView(
            @Parameter(description = "公开文章标识") @PathVariable String slug,
            @Parameter(hidden = true) HttpServletRequest request) {
        boolean sameOrigin = "same-origin".equals(request.getHeader("Sec-Fetch-Site"));
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(R.ok(blogService.recordPublicView(slug, sameOrigin, request.getRemoteAddr())));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @GetMapping("/{id}")
    @Operation(summary = "读取当前编辑内容", description = "必须指定 view=MANAGE，仅 OWNER 可读。")
    public R<BlogVo> get(@PathVariable long id, @RequestParam(required = false) String view) {
        if (!MANAGE_VIEW.equals(view)) {
            throw new ApiException(ApiErrorCode.INVALID_REQUEST, "读取编辑内容必须指定 view=MANAGE");
        }
        return R.success(blogService.get(id));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PostMapping
    @Operation(
            summary = "新建博客草稿",
            description = "正文使用 resource://UUID，resourceBindings 为新增引用提供 assetId 或网络图片 remoteUrl。",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<BlogVo> create(@Valid @RequestBody BlogRequest input) {
        return R.success(blogService.create(input));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PatchMapping("/{id}")
    @Operation(
            summary = "保存草稿正文",
            description = "仅接收 revision/requestId/content/resourceBindings/remoteRightsConfirmed；只更新正文及资源，属性与公开正文不变。旧混合请求已收窄，客户端需同步更新。",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<BlogVo> save(
            @PathVariable long id,
            @Valid @RequestBody BlogContentRequest input) {
        return R.success(blogService.saveContent(id, input));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PatchMapping("/{id}/properties")
    @Operation(
            summary = "保存文章属性",
            description = "完整属性表单；标题、摘要和标签保存到草稿，下载开关立即生效；不解析正文或重新上传资源。无修改不推进 revision。",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<BlogVo> saveProperties(
            @PathVariable long id,
            @Valid @RequestBody BlogPropertiesRequest input) {
        return R.success(blogService.saveProperties(id, input));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PostMapping(value = "/imports", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    @Operation(
            summary = "导入 Markdown 草稿",
            description = "file 是 UTF-8 .md；resources 按正文相对路径提供本地图片/附件，兼容 Windows 引用分隔符。支持 Base64 data URI 图片，经统一 Asset 校验归档；网络图片须确认使用权。失败资源保留草稿，管理投影返回具体 errorMessage。",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<BlogVo> importDocument(
            @RequestPart MultipartFile file,
            @RequestPart(required = false) List<MultipartFile> resources,
            @RequestParam(defaultValue = "false") boolean remoteRightsConfirmed,
            @RequestParam(required = false)
            @Size(max = MAX_TAGS)
            List<@NotNull @Positive Long> tagIds,
            @RequestParam
            @NotBlank
            @Pattern(regexp = REQUEST_ID_PATTERN)
            String requestId) {
        return R.success(
                blogService.importDocument(
                        file, CollUtil.emptyIfNull(resources), remoteRightsConfirmed,
                        CollUtil.emptyIfNull(tagIds), requestId));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PostMapping("/{id}/publish")
    @Operation(
            summary = "发布已保存草稿并替换正式正文",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<BlogVo> publish(@PathVariable long id, @Valid @RequestBody BlogRevisionRequest input) {
        return R.success(blogService.transition(id, input, BlogAction.PUBLISH));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PostMapping("/{id}/unpublish")
    @Operation(
            summary = "下架文章，不删除文档或资源",
            parameters = @Parameter(ref = AuthConstants.OPENAPI_CSRF_PARAMETER_REF))
    public R<BlogVo> unpublish(
            @PathVariable long id, @Valid @RequestBody BlogRevisionRequest input) {
        return R.success(blogService.transition(id, input, BlogAction.UNPUBLISH));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @PostMapping("/{id}/restore")
    @Operation(summary = "恢复已下架的正式正文", description = "不提升草稿，不改变最近正式正文和发布时间。")
    public R<BlogVo> restore(@PathVariable long id, @Valid @RequestBody BlogRevisionRequest input) {
        return R.success(blogService.transition(id, input, BlogAction.RESTORE));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @DeleteMapping("/{id}/draft")
    @Operation(summary = "丢弃工作草稿", description = "必须已有正式正文；正式正文和公开状态不变。只有草稿的新文章请整篇删除。")
    public R<BlogVo> discardDraft(@PathVariable long id, @Valid @RequestBody BlogRevisionRequest input) {
        return R.success(blogService.transition(id, input, BlogAction.DISCARD_DRAFT));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @DeleteMapping("/{id}")
    @Operation(summary = "删除未上架文章", description = "上架中拒绝删除；正式正文仍有草稿也拒绝。仅解绑资源，不删除共享 Asset。")
    public R<Void> delete(@PathVariable long id, @Valid @RequestBody BlogRevisionRequest input) {
        blogService.delete(id, input);
        return R.success(null);
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @GetMapping("/imports")
    @Operation(summary = "分页读取导入记录", description = "可按 documentId 筛选；按记录 ID 倒序，可继续翻页查看历史导入。")
    public R<PageVO<DocumentImportTaskVo>> imports(
            @RequestParam(required = false)
            @Positive
            Long documentId,
            @Valid @ParameterObject @ModelAttribute PageRequest pagination) {
        return R.success(documentImportTaskService.page(documentId, pagination));
    }

    @SaCheckRole(AuthConstants.OWNER_ROLE)
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @GetMapping("/imports/{taskId}")
    @Operation(summary = "读取导入来源、结果和具体问题")
    public R<DocumentImportTaskVo> importTask(@PathVariable long taskId) {
        return R.success(documentImportTaskService.get(taskId));
    }

    @SaCheckLogin
    @SecurityRequirement(name = AuthConstants.OPENAPI_SESSION_SCHEME)
    @OwnerView
    @GetMapping("/{id}/export")
    @Operation(
            summary = "导出 Markdown 或资源 ZIP",
            description =
                    "登录必需；PUBLIC 还需已发布且允许下载。MANAGE 需 OWNER。includeResources=true 且有资源时 ZIP，其余返回"
                            + " .md。")
    public ResponseEntity<StreamingResponseBody> export(
            @PathVariable long id,
            @RequestParam(defaultValue = PUBLIC_VIEW) String view,
            @RequestParam(defaultValue = "false") boolean includeResources) {
        // 权限和资源就绪检查在提交响应前完成；writer 只在异步线程向容器输出流写数据。
        // Sa-Token 请求上下文由 Security starter 为 REQUEST/ASYNC 绑定，不跨线程复制上下文。
        var exportPlan =
                documentExportService.prepare(
                        blogService.exportDocument(id, view), includeResources, "MANAGE".equals(view));
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .contentType(MediaType.parseMediaType(exportPlan.contentType()))
                .header(
                        HttpHeaders.CONTENT_DISPOSITION,
                        ContentDisposition.attachment()
                                .filename(exportPlan.filename(), StandardCharsets.UTF_8)
                                .build()
                                .toString())
                .header("X-Content-Type-Options", "nosniff")
                .body(exportPlan.writer()::write);
    }
}
