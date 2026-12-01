package dev.amai.portfolio.knowledge.component;

import static dev.amai.portfolio.knowledge.api.KnowledgeSourceType.DOCUMENT;

import dev.amai.portfolio.blog.api.BlogKnowledgeSource;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceChanged;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncAction;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionTemplate;

// 按授权状态、当前投影指纹和队列序号判定检索候选能否引用。
// 快照在独立的可重复读事务中加载。本实例在知识源变更事务提交后失效，
// 其他实例上的旧快照最长保留一个 TTL（默认 60 秒）；调大 TTL 前须评估继续授权已下架或私有文档的风险。
@Service
public class CachedDocumentAuthSnapshot {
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

            @Schema(description = "授权成功时的引用标题")
            String title,

            @Schema(description = "授权成功的博客标识")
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

    //授权快照中单个来源的资格和队列序号。
    private record Entry(
            //引用权限和元数据
            Access access,

            //当前队列变更序号，尚未入队时为空
            Long seq) {}

    //同一数据库快照下收集的授权条目及缓存到期时间。
    private record Snapshot(
            //按来源定位的授权条目
            Map<SourceKey, Entry> entries,

            //缓存到期时间
            Instant expiresAt) {}

    private final KnowledgeQueueMapper knowledgeQueueMapper;

    private final DocumentKnowledgeSource documentKnowledgeSource;

    private final BlogKnowledgeSource blogKnowledgeSource;

    private final TransactionTemplate transaction;

    // 零时长关闭缓存，每次授权均重新读取数据库快照。
    private final Duration ttl;

    private final Object lock = new Object();

    private volatile long revision;

    private volatile Snapshot cached;

    public CachedDocumentAuthSnapshot(KnowledgeQueueMapper knowledgeQueueMapper, DocumentKnowledgeSource documentKnowledgeSource,
            BlogKnowledgeSource blogKnowledgeSource, PlatformTransactionManager manager,
            @Value("${knowledge.auth.cache-ttl:PT60S}") Duration ttl) {
        this.knowledgeQueueMapper = knowledgeQueueMapper;
        this.documentKnowledgeSource = documentKnowledgeSource;
        this.blogKnowledgeSource = blogKnowledgeSource;
        this.ttl = ttl;
        if (ttl.isNegative()) {
            throw new IllegalArgumentException("Knowledge authorization cache TTL must be nonnegative");
        }
        transaction = new TransactionTemplate(manager);
        transaction.setReadOnly(true);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        transaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    /**
     * 在同一快照下校验所有候选。只有当前投影仍符合索引资格，且投影指纹和候选序号与队列目标一致时才授予引用权限。
     *
     * @param candidates 待校验的候选及其索引序号
     * @return 按候选顺序返回的授权判定
     */
    public List<Decision> validate(List<Candidate> candidates) {
        Map<SourceKey, Entry> snapshotEntries = snapshot().entries();
        return candidates.stream()
                .map(item -> decision(item, snapshotEntries))
                .toList();
    }

    private Decision decision(Candidate item, Map<SourceKey, Entry> entries) {
        Entry sourceEntry = entries.get(new SourceKey(item.sourceType(), item.sourceId()));
        Access citationAccess = sourceEntry == null ? null : sourceEntry.access();
        Long currentChangeSeq = sourceEntry == null ? null : sourceEntry.seq();
        boolean authorized = citationAccess != null && citationAccess.permitted()
                && currentChangeSeq != null && currentChangeSeq == item.changeSeq();
        return new Decision(item.sourceType(), item.sourceId(), item.changeSeq(), authorized, currentChangeSeq,
                authorized ? citationAccess.title() : null, authorized ? citationAccess.slug() : null,
                citationAccess == null ? null : citationAccess.visibilityLevel().code());
    }

    private Snapshot snapshot() {
        while (true) {
            Snapshot cachedSnapshot = cached;
            if (cachedSnapshot != null && cachedSnapshot.expiresAt().isAfter(Instant.now())) {
                return cachedSnapshot;
            }
            long observed = revision;
            Instant started = Instant.now();
            Snapshot loadedSnapshot = transaction.execute(status -> load(started));
            synchronized (lock) {
                // 旧查询可能在下架提交后才结束。只有同一代快照可以回填。
                if (observed == revision) {
                    if (!ttl.isZero()) {
                        cached = loadedSnapshot;
                    }
                    return loadedSnapshot;
                }
            }
        }
    }

    private Snapshot load(Instant started) {
        // 1. 在同一只读事务中读取队列、来源授权状态及引用元数据。
        List<KnowledgeSyncQueueDO> queueRows = knowledgeQueueMapper.selectList(null);

        Map<Long, DocumentKnowledgeSource.Access> documentKnowledgeAccessMap = documentKnowledgeSource
                .accessSnapshot()
                .stream()
                .collect(Collectors.toMap(DocumentKnowledgeSource.Access::id, Function.identity()));

        Map<Long, BlogKnowledgeSource.Metadata> blogKnowledgeMetadataMap = blogKnowledgeSource
                .metadataSnapshot()
                .stream()
                .collect(Collectors.toMap(BlogKnowledgeSource.Metadata::documentId, Function.identity()));
        // 2. 仅加载有构建目标且仍符合索引资格的文档正式正文。
        List<Long> formalDocumentIds = queueRows.stream()
                .filter(row -> {
                    DocumentKnowledgeSource.Access documentAccess = documentKnowledgeAccessMap.get(row.getSourceId());
                    return row.getSourceType() == DOCUMENT.code() && row.getAction() == KnowledgeSyncAction.BUILD.code()
                            && documentAccess != null && documentAccess.indexable();
                })
                .map(KnowledgeSyncQueueDO::getSourceId)
                .toList();

        Map<Long, DocumentKnowledgeSource.Formal> formalMap = documentKnowledgeSource.formalSnapshot(formalDocumentIds)
                .stream()
                .collect(Collectors.toMap(DocumentKnowledgeSource.Formal::id, Function.identity()));

        // 3. 核对当前投影与登记指纹，只缓存权限和引用元数据。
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
            entries.put(sourceKey, new Entry(citationAccess, queueRow.getChangeSeq()));
        }
        return new Snapshot(Map.copyOf(entries), started.plus(ttl));
    }

    private boolean matches(KnowledgeSyncQueueDO row, KnowledgeProjections.Projection projection) {
        return row.getAction() == KnowledgeSyncAction.BUILD.code()
                && projection != null && Arrays.equals(row.getProjectionHash(), projection.hash());
    }

    /**
     * 来源变更提交后递增缓存代数并清除快照，使下一次授权读取已提交状态。
     *
     * @param event 当前进程收到的知识源变更事件
     */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void invalidate(KnowledgeSourceChanged event) {
        synchronized (lock) {
            revision++;
            cached = null;
        }
    }
}
