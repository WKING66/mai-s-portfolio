package dev.amai.portfolio.knowledge.service;

import dev.amai.portfolio.common.PageRequest;
import dev.amai.portfolio.common.PageVO;
import dev.amai.portfolio.document.api.DocumentPublicationOptions;
import dev.amai.portfolio.document.api.DocumentService;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus;
import dev.amai.portfolio.knowledge.entity.request.KnowledgeDocumentListRequest;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.DocumentCounts;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.DocumentIndex;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.FailedCleanup;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.QueueCount;
import dev.amai.portfolio.knowledge.mapper.KnowledgeAdminMapper;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.EnumMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/** 读取管理投影并通过统一 Document 写约定变更索引可见性。调用端须已验证 OWNER 权限。 */
@Service
@RequiredArgsConstructor
public class KnowledgeAdminService {
    private final KnowledgeAdminMapper knowledgeAdminMapper;
    private final DocumentService documentService;

    /** 同一个数据库快照内的文档统计与队列计数，未出现的状态计数为零。 */
    public record Overview(
            DocumentCounts documents,

            Map<KnowledgeSyncStatus, Long> queueCounts) {}

    /** 可见性更新完成后的文档修订及保存的等级。 */
    public record Visibility(
            long id,

            long revision,

            DocumentVisibilityLevel visibilityLevel) {}

    /** 读取 Java 侧索引总览，失败时传播存储异常。 */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public Overview overview() {
        Map<KnowledgeSyncStatus, Long> counts = new EnumMap<>(KnowledgeSyncStatus.class);
        for (KnowledgeSyncStatus queueStatus : KnowledgeSyncStatus.values()) {
            counts.put(queueStatus, 0L);
        }
        for (QueueCount queueCount : knowledgeAdminMapper.queueCounts()) {
            counts.put(queueCount.status(), queueCount.count());
        }
        return new Overview(knowledgeAdminMapper.documentCounts(), counts);
    }

    /** 返回符合请求条件的文档页，例如 publishStatus=PUBLISHED 且 indexStatus=FAILED。 */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public PageVO<DocumentIndex> documents(KnowledgeDocumentListRequest request) {
        int page = request.getPage();
        int size = request.sizeOrDefault();
        String keyword = request.getKeyword() == null || request.getKeyword().isBlank()
                ? null : request.getKeyword().strip();
        Integer visibility = request.getVisibilityLevel() == null ? null : request.getVisibilityLevel().code();
        Integer publishStatus = request.getPublishStatus() == null ? null : request.getPublishStatus().code();
        Instant now = Instant.now();
        long total = knowledgeAdminMapper.countDocuments(keyword, visibility, publishStatus, request.getIndexStatus(), now);
        long offset = (long) (page - 1) * size;
        List<DocumentIndex> documents = offset < total
                ? knowledgeAdminMapper.documents(
                        keyword, visibility, publishStatus, request.getIndexStatus(), now, offset, size)
                : List.of();
        return new PageVO<>(page, size, total, documents);
    }

    /** 读取博客属性表单使用的索引选项，已删除或未知的文档返回 404。 */
    public DocumentIndex document(long id) {
        DocumentIndex documentIndex = knowledgeAdminMapper.document(id, Instant.now());
        if (documentIndex == null) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "文档不存在");
        }
        return documentIndex;
    }

    /**
     * 为已授权的 OWNER 读取需要手动处理的清理任务。
     *
     * @param request 已校验的分页参数，例如 page=1 且 size=12
     * @return 同一数据库快照中的实际计数与分页记录，超出范围时返回空页
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public PageVO<FailedCleanup> failedCleanups(PageRequest request) {
        int page = request.getPage();
        int size = request.sizeOrDefault();
        long total = knowledgeAdminMapper.countFailedCleanups();
        long offset = (long) (page - 1) * size;
        List<FailedCleanup> cleanups = offset < total ? knowledgeAdminMapper.failedCleanups(offset, size) : List.of();
        return new PageVO<>(page, size, total, cleanups);
    }

    /**
     * 修改指定文档的可见性，例如将等级设为 L2，同时同步当前索引资格。
     * revision 与 requestId 遵循统一文档写契约，过期修订或不同载荷的同请求 ID 会返回冲突。
     * 接受的新请求会登记请求标识并推进修订，即使所选等级原样保留。
     */
    @Transactional
    public Visibility visibility(long id, long revision, String requestId, DocumentVisibilityLevel visibility) {
        // 1. 锁定文档身份并核对写修订，同时识别同一请求的重放。
        String requestHash = visibilityFingerprint(visibility);
        boolean apply = documentService.beginWrite(id, revision, requestId, requestHash);

        if (!apply) {
            return new Visibility(id, document(id).revision(), visibility);
        }
        // 2. 应用确有变化的权限及索引目标，与文档写登记一起提交。
        documentService.changePublication(id, null,
                new DocumentPublicationOptions(visibility.code(), null, null, false));

        // 3. 在同一文档锁内记录已接受的指令，防止成功后用同一标识提交另一等级。
        documentService.recordWrite(id, requestId, requestHash);
        return new Visibility(id, revision + 1, visibility);
    }

    private String visibilityFingerprint(DocumentVisibilityLevel visibility) {
        try {
            byte[] payload = ("KNOWLEDGE_VISIBILITY:" + visibility.name()).getBytes(StandardCharsets.UTF_8);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(payload));
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException("SHA-256 is required", failure);
        }
    }
}
