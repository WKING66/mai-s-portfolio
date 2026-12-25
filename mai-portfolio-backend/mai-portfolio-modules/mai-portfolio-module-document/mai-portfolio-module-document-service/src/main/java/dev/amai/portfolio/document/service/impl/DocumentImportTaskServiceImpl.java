package dev.amai.portfolio.document.service.impl;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import dev.amai.portfolio.common.PageRequest;
import dev.amai.portfolio.common.PageVO;
import dev.amai.portfolio.document.api.DocumentImportTaskService;
import dev.amai.portfolio.document.convert.DocumentImportTaskConvert;
import dev.amai.portfolio.document.entity.domain.DocumentImportTaskDO;
import dev.amai.portfolio.document.entity.vo.DocumentImportTaskVo;
import dev.amai.portfolio.document.enums.ImportTaskStatus;
import dev.amai.portfolio.document.mapper.DocumentImportTaskMapper;
import dev.amai.portfolio.web.exception.*;
import java.time.*;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** PROCESSING/失败单独提交；成功状态必须与博客、内容及资源关系共同提交。 */
@Service
public class DocumentImportTaskServiceImpl implements DocumentImportTaskService {
    private static final int SOURCE_FORMAT_MARKDOWN = 0;

    private final DocumentImportTaskMapper documentImportTaskMapper;

    public DocumentImportTaskServiceImpl(DocumentImportTaskMapper documentImportTaskMapper) {
        this.documentImportTaskMapper = documentImportTaskMapper;
    }

    /** 仅同上传者命中已存在任务时返回编号，不从提示文本解析。 */
    public static final class ImportConflict extends ApiException {
        public final long taskId;

        ImportConflict(long taskId) {
            super(ApiErrorCode.DATA_CONFLICT, "该请求已有导入记录，请先核对任务结果");
            this.taskId = taskId;
        }
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public long begin(long uploader, String requestId, String filename, long size) {
        // 先查本账号是否发起过同一导入，返回可定位的记录，避免超时后重复创建博客和上传文件。
        var previous = documentImportTaskMapper.selectOne(Wrappers.<DocumentImportTaskDO>lambdaQuery()
                .eq(DocumentImportTaskDO::getUploaderAccountId, uploader)
                .eq(DocumentImportTaskDO::getRequestId, requestId));
        if (previous != null) {
            throw new ImportConflict(previous.getId());
        }
        // 正文尚未解析也先保留来源记录；后续解析失败时，用户仍能看到本次导入及原因。
        var task = new DocumentImportTaskDO();
        task.setUploaderAccountId(uploader);
        task.setRequestId(requestId);
        task.setOriginalFilename(filename);
        task.setSourceSize(size);
        task.setSourceFormat(SOURCE_FORMAT_MARKDOWN);
        task.setStatus(ImportTaskStatus.PROCESSING.code());
        task.setCreatedAt(LocalDateTime.now(ZoneOffset.UTC));
        task.setUpdatedAt(task.getCreatedAt());
        try {
            documentImportTaskMapper.insert(task);
        } catch (DuplicateKeyException failure) {
            // 相同请求并发到达时唯一索引只负责竞争仲裁，业务层返回可理解的冲突。
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "该导入请求已存在，请先查询最近导入记录");
        }
        return task.getId();
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void recordSource(long id, String sha256) {
        // 只补充仍在处理中的原始文件摘要，已经结束的导入记录不能被迟到请求改写。
        int updated = documentImportTaskMapper.update(null, Wrappers.<DocumentImportTaskDO>lambdaUpdate()
                .eq(DocumentImportTaskDO::getId, id)
                .eq(DocumentImportTaskDO::getStatus, ImportTaskStatus.PROCESSING.code())
                .set(DocumentImportTaskDO::getSourceSha256, sha256)
                .set(DocumentImportTaskDO::getUpdatedAt, LocalDateTime.now(ZoneOffset.UTC)));
        if (updated != 1) {
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "导入记录已结束，不能覆盖来源信息");
        }
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void succeeded(long id, long documentId, String sha256) {
        // 正文和引用已经保存，再记录成功；存在坏图片/附件时标为“已保存但有问题”，供用户修正后发布。
        if (documentImportTaskMapper.succeeded(id, documentId, sha256,
                ImportTaskStatus.PROCESSING.code(), ImportTaskStatus.SUCCEEDED.code(),
                ImportTaskStatus.SUCCEEDED_WITH_ISSUES.code()) != 1) {
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "导入记录已结束，不能重复提交");
        }
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void failed(long id, RuntimeException failure) {
        // 导入没有保存成功时，把失败原因写到最初的记录中；不因正文事务回滚而丢失记录。
        String code = failure instanceof ApiException api ? api.code().name() : ApiErrorCode.INTERNAL_ERROR.name();
        String message = failure instanceof ApiException ? failure.getMessage() : "导入未完成，请检查服务日志";
        // 只接受业务边界已经裁剪的说明；数据库/SDK 原始异常不写入任务记录。
        documentImportTaskMapper.failed(id, code, message,
                ImportTaskStatus.PROCESSING.code(), ImportTaskStatus.FAILED.code());
    }

    /** 管理员按记录 ID 查看一次导入的来源和失败说明，不返回数据库实体。 */
    @Override
    public DocumentImportTaskVo get(long id) {
        var task = documentImportTaskMapper.selectById(id);
        if (task == null) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "导入记录不存在");
        }
        return DocumentImportTaskConvert.MAPPER.to(task);
    }

    /** 按时间倒序分页；即使文章已经删除，未按文档筛选时仍可查看保留的导入记录。 */
    @Override
    public PageVO<DocumentImportTaskVo> page(Long documentId, PageRequest pagination) {
        int page = pagination.getPage();
        int size = pagination.sizeOrDefault();
        var result = documentImportTaskMapper.selectPage(new Page<DocumentImportTaskDO>(page, size),
                Wrappers.<DocumentImportTaskDO>lambdaQuery()
                        .eq(documentId != null, DocumentImportTaskDO::getDocumentId, documentId)
                        .orderByDesc(DocumentImportTaskDO::getId));
        var items = result.getRecords()
                .stream()
                .map(DocumentImportTaskConvert.MAPPER::to)
                .toList();
        return new PageVO<>(page, size, result.getTotal(), items);
    }
}
