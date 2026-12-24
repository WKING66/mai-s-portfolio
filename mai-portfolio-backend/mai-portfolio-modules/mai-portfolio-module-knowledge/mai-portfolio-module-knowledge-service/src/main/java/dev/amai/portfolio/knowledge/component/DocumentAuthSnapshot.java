package dev.amai.portfolio.knowledge.component;

import static dev.amai.portfolio.knowledge.api.KnowledgeSourceType.DOCUMENT;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.blog.api.BlogKnowledgeSource;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceChanged;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncAction;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import io.swagger.v3.oas.annotations.media.Schema;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionTemplate;

/** 按数据库当前授权、投影指纹和队列序号复核检索候选。 */
@Service
public class DocumentAuthSnapshot {
    //执行方提交的待授权引用。
    public record Candidate(
            //知识源类型编码
            int sourceType,

            //源记录 ID
            long sourceId,

            //索引候选记录中的变更序号
            long changeSeq) {}

    @Schema(description = "单条检索候选的当前授权结果")
    public record Decision(
            @Schema(description = "知识源类型编码", allowableValues = "1")
            int sourceType,

            @Schema(description = "源记录 ID")
            long sourceId,

            @Schema(description = "候选索引的变更序号")
            long changeSeq,

            @Schema(description = "是否允许引用")
            boolean authorized,

            @Schema(description = "当前队列序号，尚未入队时为空")
            Long currentChangeSeq,

            @Schema(description = "当前检索生效的序号，尚未构建成功或已撤回时为空")
            Long readyChangeSeq,

            @Schema(description = "授权成功时的引用标题")
            String title,

            @Schema(description = "授权成功且可公开访问的博客标识")
            String slug,

            @Schema(description = "当前来源可见性编码，无法取得时为空")
            Integer visibilityLevel) {}

    //按知识源类型和来源 ID 定位快照条目。
    private record SourceKey(
            //知识源类型编码
            int sourceType,

            //来源记录 ID
            long sourceId) {}

    //从当前投影得到的授权资格与引用元数据。
    private record Access(
            //是否允许引用
            boolean permitted,

            //引用标题
            String title,

            //博客标识
            String slug,

            //当前来源可见性
            DocumentVisibilityLevel visibilityLevel) {}

    //授权快照中单个来源的资格和队列版本。
    private record Entry(
            //引用权限和元数据
            Access access,

            //当前队列变更序号，尚未入队时为空
            Long seq,

            //当前检索生效的序号，尚未构建成功或已撤回时为空
            Long readySeq) {}

    private final KnowledgeQueueMapper knowledgeQueueMapper;

    private final DocumentKnowledgeSource documentKnowledgeSource;

    private final BlogKnowledgeSource blogKnowledgeSource;

    private final TransactionTemplate transaction;

    private final AtomicLong revision = new AtomicLong();

    public DocumentAuthSnapshot(KnowledgeQueueMapper knowledgeQueueMapper, DocumentKnowledgeSource documentKnowledgeSource,
            BlogKnowledgeSource blogKnowledgeSource, PlatformTransactionManager transactionManager) {
        this.knowledgeQueueMapper = knowledgeQueueMapper;
        this.documentKnowledgeSource = documentKnowledgeSource;
        this.blogKnowledgeSource = blogKnowledgeSource;
        transaction = new TransactionTemplate(transactionManager);
        transaction.setReadOnly(true);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        transaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    /**
     * 每批重新读取数据库的同一快照。只有当前投影仍可索引，且指纹与候选序号匹配时才授权。
     * 只有当前为 L1 的授权文档返回 Slug。
     *
     * @param candidates 待校验的候选及其索引序号
     * @return 按候选顺序返回的授权判定
     */
    public List<Decision> validate(List<Candidate> candidates) {
        if (candidates.isEmpty()) {
            return List.of();
        }
        List<Long> candidateIds = candidates.stream()
                .map(Candidate::sourceId)
                .distinct()
                .toList();
        Map<SourceKey, Entry> snapshotEntries = snapshot(candidateIds);
        return candidates.stream()
                .map(item -> decision(item, snapshotEntries))
                .toList();
    }

    private Decision decision(Candidate item, Map<SourceKey, Entry> entries) {
        Entry sourceEntry = entries.get(new SourceKey(item.sourceType(), item.sourceId()));
        Access citationAccess = sourceEntry == null ? null : sourceEntry.access();
        Long currentChangeSeq = sourceEntry == null ? null : sourceEntry.seq();
        Long readyChangeSeq = sourceEntry == null ? null : sourceEntry.readySeq();
        boolean authorized = canCite(item, sourceEntry, citationAccess);
        return new Decision(item.sourceType(), item.sourceId(), item.changeSeq(), authorized, currentChangeSeq,
                readyChangeSeq, authorized ? citationAccess.title() : null,
                authorized && citationAccess.visibilityLevel() == DocumentVisibilityLevel.L1 ? citationAccess.slug() : null,
                citationAccess == null ? null : citationAccess.visibilityLevel().code());
    }

    private static boolean canCite(Candidate item, Entry sourceEntry, Access citationAccess) {
        // 常规修订期间队列序号已前进而新向量尚未入库，此时旧生效版本继续可引用；
        // 既不等于当前序号也不等于生效序号的僵尸代际仍被拒绝。
        return citationAccess != null && citationAccess.permitted()
                && (longEquals(sourceEntry.seq(), item.changeSeq()) || longEquals(sourceEntry.readySeq(), item.changeSeq()));
    }

    private Map<SourceKey, Entry> snapshot(List<Long> candidateIds) {
        while (true) {
            long observed = revision.get();
            Map<SourceKey, Entry> entries = transaction.execute(status -> load(candidateIds));
            // 同一实例发现读取期间有来源变更提交时，使用新事务重读。
            if (observed == revision.get()) {
                return entries;
            }
        }
    }

    private static boolean requiresFormalContent(KnowledgeSyncQueueDO row, DocumentKnowledgeSource.Access documentAccess) {
        return row.getSourceType() == DOCUMENT.code() && row.getAction() == KnowledgeSyncAction.BUILD.code()
                && documentAccess != null && documentAccess.indexable();
    }

    private Map<SourceKey, Entry> load(List<Long> candidateIds) {
        // 1. 在同一只读事务中只批量读取本次候选的队列和授权状态。
        List<KnowledgeSyncQueueDO> queueRows = knowledgeQueueMapper.selectList(
                Wrappers.<KnowledgeSyncQueueDO>lambdaQuery()
                        .eq(KnowledgeSyncQueueDO::getSourceType, DOCUMENT.code())
                        .in(KnowledgeSyncQueueDO::getSourceId, candidateIds));

        Map<Long, DocumentKnowledgeSource.Access> documentKnowledgeAccessMap = documentKnowledgeSource
                .accessSnapshot(candidateIds)
                .stream()
                .collect(Collectors.toMap(DocumentKnowledgeSource.Access::id, Function.identity()));

        Map<Long, BlogKnowledgeSource.Metadata> blogKnowledgeMetadataMap = blogKnowledgeSource
                .metadataSnapshot(candidateIds)
                .stream()
                .collect(Collectors.toMap(BlogKnowledgeSource.Metadata::documentId, Function.identity()));
        // 2. 仅加载有构建目标且仍符合索引资格的文档正式正文。
        List<Long> formalDocumentIds = queueRows.stream()
                .filter(row -> requiresFormalContent(row, documentKnowledgeAccessMap.get(row.getSourceId())))
                .map(KnowledgeSyncQueueDO::getSourceId)
                .toList();

        Map<Long, DocumentKnowledgeSource.Formal> formalMap = documentKnowledgeSource.formalSnapshot(formalDocumentIds)
                .stream()
                .collect(Collectors.toMap(DocumentKnowledgeSource.Formal::id, Function.identity()));

        // 3. 核对当前投影与登记指纹，再生成本批的权限和引用元数据。
        Map<SourceKey, Entry> entries = new HashMap<>();
        for (KnowledgeSyncQueueDO queueRow : queueRows) {
            SourceKey sourceKey = new SourceKey(queueRow.getSourceType(), queueRow.getSourceId());
            Access citationAccess = null;
            DocumentKnowledgeSource.Access documentAccess = documentKnowledgeAccessMap.get(queueRow.getSourceId());
            DocumentKnowledgeSource.Formal formalContent = formalMap.get(queueRow.getSourceId());
            BlogKnowledgeSource.Metadata blogMetadata = blogKnowledgeMetadataMap.get(queueRow.getSourceId());
            if (documentAccess != null) {
                KnowledgeProjections.Projection documentProjection = KnowledgeProjections.document(formalContent, blogMetadata);
                boolean permitted = matches(queueRow, documentProjection);
                citationAccess = new Access(permitted, permitted ? formalContent.title() : null,
                        permitted && blogMetadata != null ? blogMetadata.slug() : null,
                        DocumentVisibilityLevel.fromCode(documentAccess.visibilityLevel()));
            }
            entries.put(sourceKey, new Entry(citationAccess, queueRow.getChangeSeq(), queueRow.getReadyChangeSeq()));
        }
        return entries;
    }

    private static boolean longEquals(Long value, long expected) {
        return value != null && value == expected;
    }

    private boolean matches(KnowledgeSyncQueueDO row, KnowledgeProjections.Projection projection) {
        return row.getAction() == KnowledgeSyncAction.BUILD.code()
                && projection != null && Arrays.equals(row.getProjectionHash(), projection.hash());
    }

    /**
     * 来源变更提交后标记本实例正在读取的旧快照，使其重新复核。
     *
     * @param event 当前进程收到的知识源变更事件
     */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void invalidate(KnowledgeSourceChanged event) {
        revision.incrementAndGet();
    }
}
