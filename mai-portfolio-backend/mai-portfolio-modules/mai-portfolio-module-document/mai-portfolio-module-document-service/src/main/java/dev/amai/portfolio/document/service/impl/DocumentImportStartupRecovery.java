package dev.amai.portfolio.document.service.impl;

import dev.amai.portfolio.document.enums.ImportTaskStatus;
import dev.amai.portfolio.document.mapper.DocumentImportTaskMapper;
import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization;
import org.springframework.stereotype.Component;

/** 在数据库迁移完毕后、Web 容器接流前收尾上一进程未完成的同步导入。 */
@Component
@DependsOnDatabaseInitialization
@ConditionalOnProperty(name = "spring.flyway.enabled", havingValue = "true", matchIfMissing = true)
public class DocumentImportStartupRecovery {
    private static final Logger LOG = LoggerFactory.getLogger(DocumentImportStartupRecovery.class);

    private final DocumentImportTaskMapper taskMapper;

    public DocumentImportStartupRecovery(DocumentImportTaskMapper taskMapper) {
        this.taskMapper = taskMapper;
    }

    @PostConstruct
    void interruptPreviousImports() {
        // 同步导入的文件只在原请求中可用，重启后将状态收敛为可查询的中断结果。
        int updated = taskMapper.interruptProcessing(ImportTaskStatus.PROCESSING.code(),
                ImportTaskStatus.INTERRUPTED.code(), "服务重启导致同步导入中断，请检查导入记录后重新提交");
        if (updated > 0) {
            LOG.warn("服务启动时标记了 {} 条未完成的同步导入记录", updated);
        }
    }
}
