package dev.amai.portfolio.blog.service.impl;

import dev.amai.portfolio.blog.entity.dto.PublishedBlogData;
import dev.amai.portfolio.document.api.DocumentPublicationOptions;
import dev.amai.portfolio.document.enums.DocumentPublishStatus;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import static dev.amai.portfolio.blog.constant.BlogPolicy.*;
import static dev.amai.portfolio.document.constant.DocumentPolicy.MAX_SOURCE_FILENAME_LENGTH;

import cn.dev33.satoken.stp.StpUtil;
import cn.hutool.core.util.StrUtil;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import dev.amai.portfolio.asset.api.*;
import dev.amai.portfolio.blog.convert.BlogConvert;
import dev.amai.portfolio.blog.entity.domain.BlogPostDO;
import dev.amai.portfolio.blog.entity.request.*;
import dev.amai.portfolio.blog.entity.vo.*;
import dev.amai.portfolio.blog.enums.BlogAction;
import dev.amai.portfolio.blog.mapper.BlogPostMapper;
import dev.amai.portfolio.blog.service.BlogService;
import dev.amai.portfolio.common.ContentListRequest;
import dev.amai.portfolio.common.ViewPageVO;
import dev.amai.portfolio.document.api.DocumentImportLimits;
import dev.amai.portfolio.document.api.DocumentImportTaskService;
import dev.amai.portfolio.document.api.DocumentParser;
import dev.amai.portfolio.document.api.DocumentResourcePreparationService;
import dev.amai.portfolio.document.api.DocumentResourceViewService;
import dev.amai.portfolio.document.api.DocumentService;
import dev.amai.portfolio.document.entity.domain.Document;
import dev.amai.portfolio.document.entity.domain.DocumentDraft;
import dev.amai.portfolio.document.entity.domain.DocumentInputResource;
import dev.amai.portfolio.document.entity.domain.ResourceBinding;
import dev.amai.portfolio.document.entity.domain.DocumentResource;
import dev.amai.portfolio.document.entity.domain.DocumentSummary;
import dev.amai.portfolio.document.entity.domain.PreparedDocument;
import dev.amai.portfolio.document.entity.vo.DocumentResourceVo;
import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.document.enums.DocumentOrigin;
import dev.amai.portfolio.document.enums.ResourceStatus;
import dev.amai.portfolio.redis.define.cache.RedisKeys;
import dev.amai.portfolio.security.context.AccountContext;
import dev.amai.portfolio.system.api.*;
import dev.amai.portfolio.validation.ValidationGroups;
import dev.amai.portfolio.web.exception.*;
import jakarta.validation.Validator;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.*;
import java.util.*;
import java.util.HexFormat;
import java.util.stream.Collectors;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.slf4j.*;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.multipart.MultipartFile;

/** 博客权限、公开状态与流程编排；内容、标签和资源关系由 Document 统一持久化。 */
@Service
public class BlogServiceImpl implements BlogService {
    private static final Logger LOG = LoggerFactory.getLogger(BlogServiceImpl.class);
    private static final Duration VIEW_WINDOW = Duration.ofHours(8);

    private final BlogPostMapper blogPostMapper;

    private final DocumentService documentService;

    private final DocumentImportTaskService documentImportTaskService;

    private final DocumentResourcePreparationService documentResourcePreparationService;

    private final DocumentParser documentParser;

    private final DocumentResourceViewService documentResourceViewService;

    private final AssetFileService assetFileService;

    private final AssetQueryService assetQueryService;

    private final TaxonomyQueryService taxonomyQueryService;

    private final DocumentImportLimits documentImportLimits;

    private final TransactionTemplate transactionTemplate;

    private final Validator validator;

    private final RedissonClient redissonClient;

    private final RedisKeys redisKeys;

    /**
     * 事务内落库完成后返回给外层的博客与文档最新快照对。
     */
    private record SavedDraft(
            // 最新博客记录
            BlogPostDO blog,

            // 最新文档草稿与资源快照
            Document document) {}

    public BlogServiceImpl(BlogPostMapper blogPostMapper, DocumentService documentService,
            DocumentImportTaskService documentImportTaskService,
            DocumentResourcePreparationService documentResourcePreparationService, DocumentParser documentParser,
            DocumentResourceViewService documentResourceViewService, AssetFileService assetFileService,
            AssetQueryService assetQueryService, TaxonomyQueryService taxonomyQueryService,
            DocumentImportLimits documentImportLimits,
            PlatformTransactionManager transactionManager, Validator validator,
            RedissonClient redissonClient, RedisKeys redisKeys) {
        this.blogPostMapper = blogPostMapper;
        this.documentService = documentService;
        this.documentImportTaskService = documentImportTaskService;
        this.documentResourcePreparationService = documentResourcePreparationService;
        this.documentParser = documentParser;
        this.documentResourceViewService = documentResourceViewService;
        this.assetFileService = assetFileService;
        this.assetQueryService = assetQueryService;
        this.taxonomyQueryService = taxonomyQueryService;
        this.documentImportLimits = documentImportLimits;
        this.transactionTemplate = new TransactionTemplate(transactionManager);
        this.validator = validator;
        this.redissonClient = redissonClient;
        this.redisKeys = redisKeys;
    }

    /** 公开列表只展示已上架正文；管理列表优先展示草稿，方便站长继续编辑。 */
    @Override
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public ViewPageVO<BlogCardVo> list(ContentListRequest request) {
        boolean manage = MANAGE_VIEW.equals(request.getView());
        int page = request.getPage();
        int size = request.sizeOrDefault();
        Integer status = listStatus(request, manage);
        Page<BlogPostDO> result = blogPostMapper.selectListPage(manage ? new Page<>(page, size) : new Page<>(1, -1), status,
                request.getKeyword(), manage, ContentStage.DRAFT.code(), ContentStage.PUBLISHED.code());
        if (!manage) {
            // 公开文章规模有界，先按同一授权快照筛选，再计算页数，避免隐藏文章计入总数。
            Set<Long> visible = publicBlogIds(result.getRecords());
            result.setTotal(visible.size());
            result.setRecords(result.getRecords().stream()
                    .filter(row -> visible.contains(row.getId()))
                    .skip((long) (page - 1) * size)
                    .limit(size)
                    .toList());
        }
        Map<Long, DocumentSummary> summaries = documentService.summaries(result.getRecords().stream()
                .map(BlogPostDO::getDocumentId)
                .collect(Collectors.toSet()), manage);
        List<BlogCardVo> cards = result.getRecords().stream()
                .map(blogPost -> {
                    DocumentSummary summary = summaries.get(blogPost.getDocumentId());
                    if (summary == null) {
                        throw new ApiException(ApiErrorCode.INTERNAL_ERROR, "文章内容缺失");
                    }
                    return BlogConvert.MAPPER.to(blogPost, summary, state(blogPost),
                            manage ? summary.hasDraft() : null);
                })
                .toList();
        return new ViewPageVO<>(manage ? MANAGE_VIEW : PUBLIC_VIEW, page, size, result.getTotal(), cards);
    }

    private Set<Long> publicBlogIds(List<BlogPostDO> blogs) {
        if (blogs.isEmpty()) {
            return Set.of();
        }
        Set<Long> ids = blogs.stream()
                .map(BlogPostDO::getDocumentId)
                .collect(Collectors.toSet());
        Set<Long> visible = documentResourceViewService.publicIds(documentService.publishedCandidates(ids));
        return blogs.stream()
                .filter(row -> visible.contains(row.getDocumentId()))
                .map(BlogPostDO::getId)
                .collect(Collectors.toSet());
    }

    private Integer listStatus(ContentListRequest request, boolean manage) {
        // 公开查询固定为已上架状态，只搜索正式正文；管理查询才按草稿优先选择标题。
        // keyword 只是缩小各自可见范围，不承担权限判断，也不因此拒绝公开搜索。
        if (!manage && request.getStatus() != null) {
            throw invalid("status 仅用于 MANAGE；公开列表固定返回已上架文章，请移除 status 参数");
        }
        Integer status = null;
        if (!manage) {
            status = DocumentPublishStatus.PUBLISHED.code();
        } else if (request.getStatus() != null && !request.getStatus().isBlank()) {
            // 入口已校验枚举名称，这里只负责映射既有数据库状态码。
            status = "DRAFT".equals(request.getStatus()) ? DocumentPublishStatus.UNPUBLISHED.code()
                    : DocumentPublishStatus.PUBLISHED.code();
        }
        return status;
    }

    /** 读取当前编辑内容；没有草稿时以正式正文初始化编辑，不因打开页面就创建一份草稿。 */
    @Override
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public BlogVo get(long id) {
        var blog = required(id);
        return project(blog, documentService.read(blog.getDocumentId(), true));
    }

    /** 访客只能按固定 slug 读取上架正文；下架后该入口不再提供文章，后台草稿从不在这里展示。 */
    @Override
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public PublicBlogVo publicArticle(String slug) {
        // 先在三表关联中定位上架的正式正文；不能为了少查一次而取草稿，也不把长正文与每张图片重复 JOIN。
        PublishedBlogData publishedArticle = blogPostMapper.selectPublishedArticle(
                slug, DocumentPublishStatus.PUBLISHED.code(), ContentStage.PUBLISHED.code());
        if (publishedArticle == null) {
            // 下架、没有正式正文或 slug 不存在均不提供公开文章；原有 OSS 地址不由这里撤销。
            throw missing();
        }
        Document publishedDocument = documentService.readPublished(publishedArticle.getDocument());
        return publicView(publishedArticle.getBlog(), publishedDocument);
    }

    @Override
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public PublicBlogVo publicById(long id) {
        var blog = required(id);
        if (blog.getPublishStatus() != DocumentPublishStatus.PUBLISHED.code()
                || blog.getVisibilityLevel() != DocumentVisibilityLevel.L1.code()) {
            throw missing();
        }
        return publicView(blog, documentService.read(blog.getDocumentId(), false));
    }

    private PublicBlogVo publicView(BlogPostDO blog, Document published) {
        return new PublicBlogVo(blog.getId(), state(blog), published.stage().name(), published.contentId(), blog.getSlug(), published.title(), published.summary(),
                documentResourceViewService.publicMarkdown(published), published.tags(),
                blog.getAllowVisitorDownload() == VISITOR_DOWNLOAD_ENABLED, blog.getViewCount(),
                blog.getPublishedAt(), blog.getUpdatedAt());
    }

    @Override
    public Long recordPublicView(String slug, boolean sameOrigin, String remoteAddr) {
        if (!sameOrigin) {
            return null;
        }
        Long blogPostId = null;
        try {
            blogPostId = blogPostMapper.selectPublicViewTargetId(
                    slug, DocumentPublishStatus.PUBLISHED.code(), ContentStage.PUBLISHED.code());
            if (blogPostId == null) {
                return null;
            }
            Object loginId = StpUtil.getLoginIdDefaultNull();
            if (loginId == null && StrUtil.isBlank(remoteAddr)) {
                return null;
            }
            String subject = loginId != null ? "u:" + loginId : "ip:" + remoteAddr;
            String key = redisKeys.blogView(blogPostId, subject);
            if (!redissonClient.getBucket(key, StringCodec.INSTANCE).setIfAbsent("1", VIEW_WINDOW)) {
                return null;
            }
            long id = blogPostId;
            return transactionTemplate.execute(status -> blogPostMapper.incrementViewCount(id));
        } catch (Exception ex) {
            // Redis 已占位时保留去重窗口，避免数据库提交结果不明时重复计数。
            LOG.warn("记录公开文章浏览失败 blogPostId={} errorType={}", blogPostId, ex.getClass().getSimpleName());
            return null;
        }
    }

    @Override
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public List<BlogMetaVo> publicMeta(List<String> slugs) {
        // 显式传入的标识均为空白时，不回退到全站目录。
        if (slugs != null && slugs.isEmpty()) {
            return List.of();
        }
        List<BlogMetaVo> rows = blogPostMapper.selectPublicMeta(slugs, ContentStage.PUBLISHED.code());
        if (rows.isEmpty()) {
            return rows;
        }
        List<Long> ids = rows.stream()
                .map(BlogMetaVo::id)
                .toList();
        Set<Long> visible = publicBlogIds(blogPostMapper.selectByIds(ids));
        return rows.stream()
                .filter(row -> visible.contains(row.id()))
                .toList();
    }

    /** 新建保留原有完整输入，创建一份草稿；重复请求找回同一文章，不重复上传资源。 */
    @Override
    public BlogVo create(BlogRequest request) {
        long account = AccountContext.currentAccount().id();
        String hash = writeFingerprint(request);
        var creation = documentService.findCreation(account, request.requestId());
        if (creation != null) {
            requireSameHash(creation.requestHash(), hash);
            return get(blogByDocument(creation.documentId()).getId());
        }
        requireAvailableSlug(cleanSlug(request.slug()), null);
        var tags = taxonomyQueryService.requireTags(request.tagIds());
        var prepared = documentResourcePreparationService.prepareEditor(request.content(), Map.of(), request.resourceBindings(),
                request.remoteRightsConfirmed(), account);
        var draft = new DocumentDraft(request.title(), request.summary(), prepared, tags,
                account, request.requestId(), hash);
        var saved = persistNew(request, draft, DocumentOrigin.EDITOR.code(), null, null);
        return project(saved.blog(), saved.document());
    }

    /**
     * 现有 PATCH 只保存正文。旧 slug、属性表单错误或尚未提交的属性不参与本请求；
     * 准备资源后在同一文档锁内重读修订，避免迟到的正文保存覆盖刚提交的属性。
     */
    @Override
    public BlogVo saveContent(long id, BlogContentRequest request) {
        long account = AccountContext.currentAccount().id();
        String hash = contentFingerprint(request);
        BlogPostDO initial = required(id);
        Document current = documentService.read(initial.getDocumentId(), true);
        // 事务外先做修订号初判，旧修订直接按 requestId 尝试找回幂等结果，避免无意义重跑资源上传。
        if (current.revision() != request.revision()) {
            return savedRetry(initial, request.revision(), request.requestId(), hash);
        }
        PreparedDocument prepared = prepareContent(current, request, account);
        SavedDraft saved;
        try {
            // 短事务内持文档写锁二次核对修订与幂等键，并写入新草稿与请求记录。
            saved = transactionTemplate.execute(status -> {
                boolean apply = documentService.beginWrite(initial.getDocumentId(),
                        request.revision(), request.requestId(), hash);
                BlogPostDO blogPost = required(id);
                Document latest = documentService.read(blogPost.getDocumentId(), true);
                if (!apply || Objects.equals(latest.content(), prepared.content())
                        && latest.resources().equals(prepared.resources())) {
                    // 没有修改不创建草稿、不推进修订或改时间；未发生写入的新 requestId 不登记为已提交。
                    return new SavedDraft(blogPost, latest);
                }
                documentService.saveContent(latest, prepared, account);
                documentService.recordWrite(blogPost.getDocumentId(), request.requestId(), hash);
                blogPost.setUpdatedAt(updateBlogTime(blogPost.getId()));
                return new SavedDraft(blogPost, documentService.read(blogPost.getDocumentId(), true));
            });
        } catch (DuplicateKeyException failure) {
            discardCreated(prepared, account);
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "正文资源发生写入冲突，请重新读取后保存");
        } catch (RuntimeException failure) {
            discardCreated(prepared, account);
            throw failure;
        }
        // 事务外回收本次已准备但最终未被采纳的新建资源，避免孤儿对象残留。
        discardUnused(saved, prepared, account);
        return project(saved.blog(), saved.document());
    }

    private PreparedDocument prepareContent(Document current, BlogContentRequest request,
            long account) {
        if (request.resourceBindings().isEmpty() && Objects.equals(current.content(), request.content())) {
            return new PreparedDocument(current.content(), current.resources(), Set.of());
        }
        // 只使用当前槽位，避免恢复时误取另一个版本中同名的资源。
        Map<String, DocumentResource> previous = new HashMap<>();
        current.resources().forEach(resource -> previous.put(resource.key(), resource));
        return documentResourcePreparationService.prepareEditor(request.content(), previous,
                request.resourceBindings(), request.remoteRightsConfirmed(), account);
    }

    /**
     * 属性表单完整提交，但不接收正文。标题、摘要和标签属于草稿，
     * 下载开关属于博客设置并立即生效；只改设置时不制造一份相同正文草稿。
     */
    @Override
    public BlogVo saveProperties(long id, BlogPropertiesRequest request) {
        long account = AccountContext.currentAccount().id();
        BlogPostDO initial = required(id);
        String hash = propertiesFingerprint(request);
        SavedDraft saved;
        try {
            saved = transactionTemplate.execute(status -> {
                boolean apply = documentService.beginWrite(initial.getDocumentId(),
                        request.revision(), request.requestId(), hash);
                BlogPostDO blogPost = required(id);
                Document current = documentService.read(blogPost.getDocumentId(), true);
                if (!apply) {
                    return new SavedDraft(blogPost, current);
                }
                // 计算草稿字段、slug、下载开关与知识库发布配置四类变更；均未变时直接返回不推进修订。
                String slug = cleanSlug(request.slug());
                boolean slugChanged = !Objects.equals(blogPost.getSlug(), slug);
                if (slugChanged) {
                    validateChangedSlug(blogPost, current, request, slug);
                }
                String title = StrUtil.emptyToNull(request.title());
                String summary = StrUtil.emptyToNull(request.summary());
                boolean sameTags = sameTags(current, request);
                boolean draftChanged = draftChanged(current, title, summary, sameTags);
                int download = request.allowDownload() ? VISITOR_DOWNLOAD_ENABLED : VISITOR_DOWNLOAD_DISABLED;
                boolean publicationChanged = applyPublication(blogPost, request);
                if (propertiesUnchanged(blogPost, draftChanged, slugChanged, download, publicationChanged)) {
                    return new SavedDraft(blogPost, current);
                }
                if (draftChanged) {
                    List<TagData> tags = sameTags ? current.tags() : taxonomyQueryService.requireTags(request.tagIds());
                    documentService.saveProperties(current, title, summary, tags, account);
                }
                // 定向写入属性列，不用旧 Blog 对象整行覆盖其他操作的状态。
                blogPostMapper.update(null, Wrappers.<BlogPostDO>lambdaUpdate()
                        .eq(BlogPostDO::getId, id)
                        .set(BlogPostDO::getSlug, slug)
                        .set(BlogPostDO::getAllowVisitorDownload, download)
                        .set(BlogPostDO::getUpdatedAt, now()));
                documentService.recordWrite(blogPost.getDocumentId(), request.requestId(), hash);
                return new SavedDraft(required(id), documentService.read(blogPost.getDocumentId(), true));
            });
        } catch (DuplicateKeyException failure) {
            // 预检查后仍发生竞争时只将真实的其他文章占用标识映射为 slug 错误，不能误指所有唯一键冲突。
            requireAvailableSlug(cleanSlug(request.slug()), id);
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "属性发生写入冲突，请重新读取后保存");
        }
        return project(saved.blog(), saved.document());
    }

    private boolean applyPublication(BlogPostDO blogPost, BlogPropertiesRequest request) {
        DocumentPublicationOptions publicationOptions = request.publicationOptions();
        return publicationOptions.hasChanges()
                && documentService.changePublication(blogPost.getDocumentId(), null, publicationOptions);
    }

    private static boolean propertiesUnchanged(BlogPostDO blogPost, boolean draftChanged, boolean slugChanged,
            int download, boolean publicationChanged) {
        return !draftChanged && !slugChanged && blogPost.getAllowVisitorDownload() == download
                && !publicationChanged;
    }

    private static boolean draftChanged(Document current, String title, String summary, boolean sameTags) {
        return !Objects.equals(StrUtil.emptyToNull(current.title()), title)
                || !Objects.equals(StrUtil.emptyToNull(current.summary()), summary) || !sameTags;
    }

    private static boolean sameTags(Document current, BlogPropertiesRequest request) {
        Set<Long> tagIds = current.tags()
                .stream()
                .map(TagData::id)
                .collect(Collectors.toSet());
        return current.tags().size() == request.tagIds().size()
                && tagIds.equals(new HashSet<>(request.tagIds()));
    }

    /** 只对实际改变的 slug 检查格式与占用；历史原值不动时不会阻止保存属性，更不会阻止正文保存。 */
    private void validateChangedSlug(
            BlogPostDO blog, Document current, BlogPropertiesRequest request, String slug) {
        if (current.hasPublished()) {
            throw new ApiException(ApiErrorCode.BLOG_SLUG_IMMUTABLE, "首次发布后文章标识不可修改");
        }
        var violations = validator.validateProperty(request, "slug", ValidationGroups.Update.class);
        if (!violations.isEmpty()) {
            String message = violations.stream()
                    .map(value -> value.getMessage())
                    .sorted()
                    .findFirst()
                    .orElse("文章标识格式不正确");
            throw new ApiException(ApiErrorCode.BLOG_SLUG_INVALID, message);
        }
        requireAvailableSlug(slug, blog.getId());
    }

    private void requireAvailableSlug(String slug, Long id) {
        if (slug != null && blogPostMapper.existsOtherSlug(slug, id)) {
            throw new ApiException(ApiErrorCode.BLOG_SLUG_CONFLICT, "文章标识已被其他文章使用");
        }
    }

    /** 修订过期时仅原请求可找回已提交结果，不能重新执行资源上传或覆盖另一部分的编辑。 */
    private BlogVo savedRetry(BlogPostDO existing, long revision, String requestId, String hash) {
        transactionTemplate.executeWithoutResult(status -> {
            if (documentService.beginWrite(existing.getDocumentId(), revision, requestId, hash)) {
                throw new ApiException(ApiErrorCode.DOCUMENT_REVISION_CONFLICT, "文档已被修改，请重新读取后保存");
            }
        });
        return get(existing.getId());
    }

    private LocalDateTime updateBlogTime(long id) {
        LocalDateTime updatedAt = now();
        blogPostMapper.update(null, Wrappers.<BlogPostDO>lambdaUpdate()
                .eq(BlogPostDO::getId, id)
                .set(BlogPostDO::getUpdatedAt, updatedAt));
        return updatedAt;
    }

    private void discardCreated(PreparedDocument prepared, long account) {
        if (!prepared.newlyCreatedAssets().isEmpty()) {
            assetFileService.discardUnbound(prepared.newlyCreatedAssets(), account);
        }
    }

    private void discardUnused(SavedDraft saved, PreparedDocument prepared, long account) {
        var unused = new HashSet<>(prepared.newlyCreatedAssets());
        saved.document().resources().forEach(resource -> unused.remove(resource.assetId()));
        if (!unused.isEmpty()) {
            assetFileService.discardUnbound(unused, account);
        }
    }

    /**
     * 将 Markdown 和用户选中的本地资源导入为一篇草稿，不能导入即发布。
     * 单个图片或附件缺失时保存正文及具体问题，用户修正后再发布；整篇失败也保留来源记录。
     */
    @Override
    public BlogVo importDocument(MultipartFile file, List<MultipartFile> input,
            boolean rights, List<Long> tagIds, String requestId) {
        long account = AccountContext.currentAccount().id();
        // 1. 来源记录独立提交；解析或正文事务失败仍有可追溯入口。
        String filename = sourceFilename(file == null ? null : file.getOriginalFilename());
        long taskId = documentImportTaskService.begin(account, requestId, filename,
                file == null ? 0 : file.getSize());
        SavedDraft saved;
        try {
            byte[] source = read(file, documentImportLimits.getMaxContentBytes());
            String sourceSha256 = sha256(source);
            documentImportTaskService.recordSource(taskId, sourceSha256);
            var tags = taxonomyQueryService.requireTags(tagIds);
            var local = localResources(input);
            var parsed = documentParser.parse(filename, source, local);
            // 2. 来源差异止于 Parser；资源归档和保存复用编辑链路。
            var prepared = documentResourcePreparationService.prepare(parsed.content(), Map.of(),
                    parsed.resources(), rights, account);
            var request = new BlogRequest(null, requestId, "",
                    StrUtil.subPre(parsed.title(), MAX_TITLE_LENGTH), "",
                    prepared.content(), tagIds, true, rights, java.util.List.of());
            var draft = new DocumentDraft(request.title(), request.summary(), prepared, tags,
                    account, requestId, writeFingerprint(request));
            // 3. 博客、内容、关系、导入成功及资源问题清单共同提交。
            saved = persistNew(request, draft, parsed.origin().code(), taskId, sourceSha256);
        } catch (RuntimeException failure) {
            try {
                documentImportTaskService.failed(taskId, failure);
            } catch (RuntimeException traceFailure) {
                LOG.error("Import failure trace unavailable, taskId={}, failureType={}",
                        taskId, traceFailure.getClass().getSimpleName());
                failure.addSuppressed(traceFailure);
            }
            throw failure;
        }
        // 媒体预览投影在提交后生成，不把已成功的导入误报成失败。
        return project(saved.blog(), saved.document());
    }

    /** 按 Markdown 相对路径匹配上传文件，保留目录层级区分同名文件；不读取服务器上的同名路径。 */
    private Map<String, DocumentInputResource> localResources(List<MultipartFile> input) {
        if (input.size() > documentImportLimits.getMaxResources()) {
            throw invalid("本地资源数量过多");
        }
        Map<String, DocumentInputResource> local = new HashMap<>();
        long total = 0;
        for (var resource : input) {
            String path = documentResourcePreparationService.localPath(resource.getOriginalFilename());
            if (local.containsKey(path)) {
                throw invalid("本地资源路径重复");
            }
            total += resource.getSize();
            if (total > documentImportLimits.getMaxImportBytes()) {
                throw invalid("导入资源总大小超过限制");
            }
            local.put(path, new DocumentInputResource(path, resource.getContentType(),
                    read(resource, documentImportLimits.getMaxImportBytes())));
        }
        return local;
    }

    /** 新建/导入只创建一份草稿；任何一步失败都不能留下半篇新文章。 */
    private SavedDraft persistNew(BlogRequest request, DocumentDraft draft,
            int origin, Long importTaskId, String sourceSha256) {
        try {
            // 1. 单事务内原子创建文档、博客主行，并在导入路径同步标记导入任务成功。
            SavedDraft saved = transactionTemplate.execute(status -> {
                var document = documentService.create(draft.editor(), origin, draft);
                var blog = new BlogPostDO();
                blog.setSlug(cleanSlug(request.slug()));
                blog.setDocumentId(document.id());
                blog.setViewCount(0L);
                blog.setAllowVisitorDownload(request.allowDownload()
                        ? VISITOR_DOWNLOAD_ENABLED : VISITOR_DOWNLOAD_DISABLED);
                blog.setUpdatedAt(now());
                blog.setCreatedAt(blog.getUpdatedAt());
                blogPostMapper.insert(blog);
                if (importTaskId != null) {
                    documentImportTaskService.succeeded(importTaskId, document.id(), sourceSha256);
                }
                return new SavedDraft(blog, document);
            });
            // 2. 事务提交后回收未被正式草稿引用的临时上传资源。
            discardUnused(saved, draft.prepared(), draft.editor());
            return saved;
        } catch (DuplicateKeyException failure) {
            // 3. 唯一键冲突先清理本次新建资源；非导入请求优先按 requestId 核对哈希做幂等找回，否则再判 slug 占用。
            discardCreated(draft.prepared(), draft.editor());
            if (importTaskId == null) {
                var creation = documentService.findCreation(draft.editor(), draft.requestId());
                if (creation != null) {
                    requireSameHash(creation.requestHash(), draft.requestHash());
                    return new SavedDraft(blogByDocument(creation.documentId()),
                            documentService.read(creation.documentId(), true));
                }
            }
            requireAvailableSlug(cleanSlug(request.slug()), null);
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "文章发生写入冲突，请重新读取");
        } catch (RuntimeException failure) {
            discardCreated(draft.prepared(), draft.editor());
            throw failure;
        }
    }

    /** 发布草稿、下架正文、恢复正文和丢弃草稿是四种不同业务动作，不能相互代替。 */
    @Override
    public BlogVo transition(long id, BlogRevisionRequest request, BlogAction action) {
        BlogPostDO initial = required(id);
        DocumentPublicationOptions publicationOptions = request.publicationOptions(action == BlogAction.UNPUBLISH);
        String command = publicationOptions.equals(new DocumentPublicationOptions(null, null, false))
                ? action.name() : action.name() + publicationOptions;
        String actionHash = sha256(command.getBytes(StandardCharsets.UTF_8));
        transactionTemplate.executeWithoutResult(status -> {
            // 1. 同一身份锁和修订保护所有状态动作，重试不重复改变正文。
            if (!documentService.beginWrite(initial.getDocumentId(), request.revision(),
                    request.requestId(), actionHash)) {
                return;
            }
            BlogPostDO blogPost = required(id);
            Document current = documentService.read(blogPost.getDocumentId(), true);
            // 2. 发布提升草稿；恢复只开放正式正文；下架不删除内容。
            switch (action) {
                case PUBLISH -> publishDraft(blogPost, current, publicationOptions);
                case UNPUBLISH -> unpublish(blogPost, publicationOptions);
                case RESTORE -> restorePublished(blogPost, current, publicationOptions);
                case DISCARD_DRAFT -> {
                    // 只丢弃正在编辑的副本；正式正文及其上架状态保持原样。
                    documentService.discardDraft(blogPost.getDocumentId());
                }
            }
            if (action != BlogAction.PUBLISH) {
                updateBlogTime(blogPost.getId());
            }
            documentService.recordWrite(blogPost.getDocumentId(), request.requestId(),
                    actionHash);
        });
        return get(id);
    }

    private void unpublish(BlogPostDO blogPost, DocumentPublicationOptions publicationOptions) {
        // 下架保留正式正文和草稿；文档发布状态变更在提交后触发公开数据缓存失效。
        if (blogPost.getPublishStatus() != DocumentPublishStatus.PUBLISHED.code()) {
            throw invalid("文章当前未上架");
        }
        documentService.changePublication(blogPost.getDocumentId(), DocumentPublishStatus.OFFLINE, publicationOptions);
    }

    private void restorePublished(BlogPostDO blogPost, Document current, DocumentPublicationOptions publicationOptions) {
        // 恢复的是最近正式正文：即使同时有草稿，也不能把未发布修改提前展示给访客。
        if (blogPost.getPublishStatus() != DocumentPublishStatus.OFFLINE.code() || !current.hasPublished()) {
            throw invalid("只有已下架且存在正式正文的文章才能恢复");
        }
        validatePublish(blogPost, documentService.read(blogPost.getDocumentId(), false));
        documentService.changePublication(blogPost.getDocumentId(), DocumentPublishStatus.PUBLISHED, publicationOptions);
    }

    private void publishDraft(BlogPostDO blogPost, Document current, DocumentPublicationOptions publicationOptions) {
        // 发布只接受已经保存的草稿，不能把客户端尚未保存的编辑或旧正式正文当作新发布内容。
        if (!current.hasDraft()) {
            throw invalid("没有已保存的草稿；重新上架请使用恢复操作");
        }
        validatePublish(blogPost, current);
        LocalDateTime publishedAt = now();
        blogPostMapper.update(null, Wrappers.<BlogPostDO>lambdaUpdate()
                .eq(BlogPostDO::getId, blogPost.getId())
                .set(BlogPostDO::getPublishedAt, publishedAt)
                .set(BlogPostDO::getUpdatedAt, publishedAt));
        documentService.publish(blogPost.getDocumentId(), publicationOptions);
    }

    /** 发布/恢复前检查内容已完整保存、所有图片附件已归档，避免访客看到缺正文或坏引用的文章。 */
    private void validatePublish(BlogPostDO blog, Document document) {
        if (blog.getSlug() == null || document.title() == null
                || document.title().isBlank() || document.content().isBlank()) {
            throw invalid("发布需要已保存的文章标识、标题和正文");
        }
        if (document.resources().stream()
                .anyMatch(value -> value.status() != ResourceStatus.READY)) {
            throw invalid("请先解决全部图片和附件问题");
        }
        documentResourceViewService.validatePublication(document);
        validatePublicationAssets(document);
    }

    private void validatePublicationAssets(Document document) {
        // 写事务只校验/锁定元数据，不访问存储字节。
        var locked = assetQueryService.lockReady(document.resources().stream()
                .map(DocumentResource::assetId)
                .collect(Collectors.toSet()));
        for (DocumentResource resource : document.resources()) {
            AssetUsage expected = resource.type() == dev.amai.portfolio.document.enums.ResourceType.IMAGE
                    ? AssetUsage.IMAGE : AssetUsage.ATTACHMENT;
            var asset = locked.get(resource.assetId());
            if (asset == null || asset.usage() != expected || asset.type() != expected.assetType()) {
                throw invalid("引用资产用途或类型不匹配");
            }
        }
    }

    /**
     * 整篇删除只允许未公开的文章。已有正式正文时还需先处理草稿，
     * 不能因为想清理文章就连同未发布修改一起删除；共享图片和附件不随文章物理删除。
     */
    @Override
    public void delete(long id, BlogRevisionRequest request) {
        var initial = required(id);
        transactionTemplate.executeWithoutResult(status -> {
            documentService.beginWrite(initial.getDocumentId(), request.revision(),
                    request.requestId(), sha256("DELETE".getBytes(StandardCharsets.UTF_8)));
            var blog = required(id);
            // 先要求下架；拒绝时没有触碰正文、草稿或图片附件引用。
            if (blog.getPublishStatus() == DocumentPublishStatus.PUBLISHED.code()) {
                throw invalid("已上架文章不得删除，请先下架");
            }
            // 再检查正文是否还有草稿：有则提示先发布或丢弃，全部检查通过后才删除正文和引用；导入记录仍保留。
            documentService.delete(blog.getDocumentId());
            blogPostMapper.deleteById(id);
        });
    }

    /**
     * 管理导出读取站长当前编辑内容；公开导出只能读取已上架且允许下载的正式正文。
     * 此处选定导出内容，文件生成交给 ExportService；正文资源链接按已选业务视图投影。
     */
    @Override
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public AuthorizedExport exportDocument(long id, String view) {
        boolean manage = manage(view);
        var blog = required(id);
        if (!manage && (blog.getPublishStatus() != DocumentPublishStatus.PUBLISHED.code()
                || blog.getVisibilityLevel() != DocumentVisibilityLevel.L1.code())) {
            throw missing();
        }
        if (!manage && blog.getAllowVisitorDownload() != VISITOR_DOWNLOAD_ENABLED) {
            throw new ApiException(ApiErrorCode.FORBIDDEN, "该文章当前不允许下载");
        }
        return new AuthorizedExport(documentService.read(blog.getDocumentId(), manage), manage);
    }

    /** 组装页面所需资源地址；生成预览地址失败不应把已经保存成功的草稿误报为保存失败。 */
    private BlogVo project(BlogPostDO blog, Document document) {
        List<DocumentResourceVo> resources;
        String previewIssue = null;
        try {
            resources = documentResourceViewService.resources(document, true);
        } catch (ApiException failure) {
            if (!failure.code().status().is5xxServerError()) {
                throw failure;
            }
            LOG.warn("Blog preview unavailable, blogId={}, contentId={}", blog.getId(), document.contentId());
            previewIssue = "正文已保存，资源预览暂时不可用，请稍后重新读取。";
            resources = documentResourceViewService.resourcesWithoutPreview(document);
        }
        boolean resourcesReady = previewIssue == null
                && resources.stream()
                        .allMatch(resource -> resource.status() == ResourceStatus.READY);
        return BlogConvert.MAPPER.to(blog, document, state(blog),
                document.revision(), document.hasDraft(),
                resourcesReady, blog.getAllowVisitorDownload() == VISITOR_DOWNLOAD_ENABLED,
                previewIssue, resources);
    }

    private BlogPostDO required(long id) {
        BlogPostDO blogPost = blogPostMapper.selectWithPublication(id);
        if (blogPost == null) {
            throw missing();
        }
        return blogPost;
    }

    private BlogPostDO blogByDocument(long documentId) {
        var blog = blogPostMapper.selectOne(Wrappers.<BlogPostDO>lambdaQuery()
                .eq(BlogPostDO::getDocumentId, documentId));
        if (blog == null) {
            throw missing();
        }
        return blog;
    }

    private byte[] read(MultipartFile file, int max) {
        if (file == null || file.isEmpty() || file.getSize() > max) {
            throw invalid("导入文件为空或超过大小限制");
        }
        try (var input = file.getInputStream()) {
            byte[] bytes = input.readNBytes(max + 1);
            if (bytes.length > max) {
                throw invalid("导入文件超过大小限制");
            }
            return bytes;
        } catch (IOException failure) {
            throw invalid("导入文件读取失败");
        }
    }

    private String sourceFilename(String filename) {
        String name = filename == null ? "" : filename.replace('\\', '/');
        name = name.substring(name.lastIndexOf('/') + 1).strip();
        if (name.length() > MAX_SOURCE_FILENAME_LENGTH || name.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid("导入文件名不合法");
        }
        return name;
    }

    private boolean manage(String view) {
        if (MANAGE_VIEW.equals(view)) {
            return true;
        }
        if (PUBLIC_VIEW.equals(view)) {
            return false;
        }
        throw invalid("view 仅支持 PUBLIC（公开列表）或 MANAGE（管理列表）");
    }

    private String cleanSlug(String slug) {
        return slug == null || slug.isBlank() ? null : slug;
    }

    private void requireSameHash(String actual, String expected) {
        if (!Objects.equals(actual, expected)) {
            throw new ApiException(ApiErrorCode.REQUEST_ID_CONFLICT, "请求标识已用于不同内容，请生成新的 requestId");
        }
    }

    /**
     * 识别“同一请求标识却换了输入”的情况。这里只比较写入意图，
     * 不把原始文件摘要当成请求指纹；旧请求被后续写入超越后仍按 revision 返回冲突。
     */
    private String writeFingerprint(BlogRequest request) {
        var digest = sha256Digest();
        addFingerprintField(digest, "SAVE");
        addFingerprintField(digest, request.slug());
        addFingerprintField(digest, request.title());
        addFingerprintField(digest, request.summary());
        addFingerprintField(digest, request.content());
        addFingerprintField(digest, Boolean.toString(request.allowDownload()));
        addFingerprintField(digest, Boolean.toString(request.remoteRightsConfirmed()));
        fingerprintBindings(digest, request.resourceBindings());
        request.tagIds().forEach(id -> addFingerprintField(digest, id.toString()));
        return HexFormat.of().formatHex(digest.digest());
    }

    private void fingerprintBindings(MessageDigest digest, List<ResourceBinding> bindings) {
        // 集合顺序无关，签名地址与提示仍按完整字段参与幂等判断。
        addFingerprintField(digest, Integer.toString(bindings.size()));
        bindings.stream()
                .sorted(java.util.Comparator.comparing(ResourceBinding::key))
                .forEach(binding -> {
                    addFingerprintField(digest, binding.key());
                    addFingerprintField(digest, binding.type().name());
                    addFingerprintField(digest, binding.kind());
                    addFingerprintField(digest, binding.uri());
                    addFingerprintField(digest, binding.hint());
                });
    }

    private String contentFingerprint(BlogContentRequest request) {
        var digest = sha256Digest();
        addFingerprintField(digest, "SAVE_CONTENT");
        addFingerprintField(digest, request.content());
        addFingerprintField(digest, Boolean.toString(request.remoteRightsConfirmed()));
        fingerprintBindings(digest, request.resourceBindings());
        return HexFormat.of().formatHex(digest.digest());
    }

    private String propertiesFingerprint(BlogPropertiesRequest request) {
        var digest = sha256Digest();
        addFingerprintField(digest, "SAVE_PROPERTIES");
        addFingerprintField(digest, request.slug());
        addFingerprintField(digest, request.title());
        addFingerprintField(digest, request.summary());
        addFingerprintField(digest, Boolean.toString(request.allowDownload()));
        request.tagIds().forEach(id -> addFingerprintField(digest, id.toString()));
        DocumentPublicationOptions publicationOptions = request.publicationOptions();
        if (publicationOptions.hasChanges()) {
            addFingerprintField(digest, publicationOptions.toString());
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private String sha256(byte[] input) {
        return HexFormat.of().formatHex(sha256Digest().digest(input));
    }

    private MessageDigest sha256Digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException("JVM must support SHA-256", failure);
        }
    }

    private void addFingerprintField(MessageDigest digest, String value) {
        byte[] bytes = value == null ? null : value.getBytes(StandardCharsets.UTF_8);
        // 长度参与摘要：字段边界不同、null 与空字符串都不能被当成相同请求。
        digest.update(ByteBuffer.allocate(Integer.BYTES)
                .putInt(bytes == null ? -1 : bytes.length)
                .array());
        if (bytes != null) {
            digest.update(bytes);
        }
    }

    private String state(BlogPostDO blog) {
        return Integer.valueOf(DocumentPublishStatus.PUBLISHED.code()).equals(blog.getPublishStatus()) ? "PUBLISHED" : "DRAFT";
    }

    private LocalDateTime now() {
        return LocalDateTime.now(ZoneOffset.UTC);
    }

    private ApiException missing() {
        return new ApiException(ApiErrorCode.NOT_FOUND, "文章不存在或未公开");
    }

    private ApiException invalid(String message) {
        return new ApiException(ApiErrorCode.VALIDATION_FAILED, message);
    }
}
