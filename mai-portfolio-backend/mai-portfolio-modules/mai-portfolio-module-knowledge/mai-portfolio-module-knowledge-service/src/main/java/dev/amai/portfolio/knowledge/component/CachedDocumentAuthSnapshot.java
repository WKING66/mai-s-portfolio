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

/**
 * 按授权状态、当前投影指纹和队列序号判定检索候选能否引用。
 * 快照在独立的可重复读事务中加载。本实例在知识源变更事务提交后失效，
 * 其他实例上的旧快照最长保留一个 TTL（默认 60 秒）；调大 TTL 前须评估继续授权已下架或私有文档的风险。
 */
@Service
public class CachedDocumentAuthSnapshot {
    /**
     * 执行方提交的待授权引用。
     *
     * @param sourceType 知识源类型编码
     * @param sourceId 源记录 ID
     * @param changeSeq 索引候选记录中的变更序号
     */
    public record Candidate(
            int sourceType,

            long sourceId,

            long changeSeq) {}

    /**
     * 单条检索候选的当前授权结果。
     *
     * @param sourceType 知识源类型编码
     * @param sourceId 源记录 ID
     * @param changeSeq 候选索引的变更序号
     * @param authorized 是否允许引用
     * @param currentChangeSeq 当前队列序号，尚未入队时为空
     * @param title 授权成功时的引用标题
     * @param slug 授权成功的博客标识
     * @param visibilityLevel 当前来源可见性编码，无法取得时为空
     */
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

    /** 按知识源类型和来源 ID 定位快照条目。 */
    private record SourceKey(
            int sourceType,

            long sourceId) {}

    /** 从当前投影得到的授权资格与引用元数据。 */
    private record Access(
            boolean permitted,

            String title,

            String slug,

            DocumentVisibilityLevel visibilityLevel) {}

    /** 授权快照中单个来源的资格和队列序号。 */
    private record Entry(
            Access access,

            Long seq) {}

    /** 同一数据库快照下收集的授权条目及缓存到期时间。 */
    private record Snapshot(
            Map<SourceKey, Entry> entries,

            Instant expiresAt) {}

    private final KnowledgeQueueMapper knowledgeQueueMapper;

    private final DocumentKnowledgeSource documentKnowledgeSource;

    private final BlogKnowledgeSource blogKnowledgeSource;

    private final TransactionTemplate transaction;

    private final Duration ttl;

    private final Object lock = new Object();

    private volatile long revision;

    private volatile Snapshot cached;

    /**
     * 装配授权快照所需的读接口和独立只读事务。
     *
     * @param knowledgeQueueMapper 知识同步队列读写组件
     * @param documentKnowledgeSource 文档授权状态及正式正文来源
     * @param blogKnowledgeSource 博客引用元数据来源
     * @param manager 管理只读快照事务的事务管理器
     * @param ttl 快照缓存时长，零表示每次重新读取
     */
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
        var entries = snapshot().entries();
        return candidates.stream()
                .map(item -> decision(item, entries))
                .toList();
    }

    private Decision decision(Candidate item, Map<SourceKey, Entry> entries) {
        var entry = entries.get(new SourceKey(item.sourceType(), item.sourceId()));
        var access = entry == null ? null : entry.access();
        var seq = entry == null ? null : entry.seq();
        boolean authorized = access != null && access.permitted() && seq != null && seq == item.changeSeq();
        return new Decision(item.sourceType(), item.sourceId(), item.changeSeq(), authorized, seq,
                authorized ? access.title() : null, authorized ? access.slug() : null,
                access == null ? null : access.visibilityLevel().code());
    }

    private Snapshot snapshot() {
        while (true) {
            var local = cached;
            if (local != null && local.expiresAt().isAfter(Instant.now())) {
                return local;
            }
            long observed = revision;
            Instant started = Instant.now();
            var loaded = transaction.execute(status -> load(started));
            synchronized (lock) {
                // 旧查询可能在下架提交后才结束。只有同一代快照可以回填。
                if (observed == revision) {
                    if (!ttl.isZero()) {
                        cached = loaded;
                    }
                    return loaded;
                }
            }
        }
    }

    private Snapshot load(Instant started) {
        // 1. 在同一只读事务中读取队列、来源授权状态及引用元数据。
        var rows = knowledgeQueueMapper.selectList(null);
        var documentsById = documentKnowledgeSource.accessSnapshot().stream()
                .collect(Collectors.toMap(DocumentKnowledgeSource.Access::id, Function.identity()));
        var blogsById = blogKnowledgeSource.metadataSnapshot().stream()
                .collect(Collectors.toMap(BlogKnowledgeSource.Metadata::documentId, Function.identity()));
        // 2. 仅加载有构建目标且仍符合索引资格的文档正式正文。
        var formalIds = rows.stream()
                .filter(row -> {
                    var access = documentsById.get(row.getSourceId());
                    return row.getSourceType() == DOCUMENT.code() && row.getAction() == KnowledgeSyncAction.BUILD.code()
                            && access != null && access.indexable();
                })
                .map(KnowledgeSyncQueueDO::getSourceId)
                .toList();
        var formalById = documentKnowledgeSource.formalSnapshot(formalIds).stream()
                .collect(Collectors.toMap(DocumentKnowledgeSource.Formal::id, Function.identity()));

        // 3. 核对当前投影与登记指纹，只缓存权限和引用元数据。
        Map<SourceKey, Entry> entries = new HashMap<>();
        for (var row : rows) {
            var key = new SourceKey(row.getSourceType(), row.getSourceId());
            Access access = null;
            var document = documentsById.get(row.getSourceId());
            var formal = formalById.get(row.getSourceId());
            var blog = blogsById.get(row.getSourceId());
            if (document != null) {
                var projection = KnowledgeProjections.document(formal, blog);
                boolean permitted = matches(row, projection);
                access = new Access(permitted, permitted ? formal.title() : null,
                        permitted && blog != null ? blog.slug() : null,
                        DocumentVisibilityLevel.fromCode(document.visibilityLevel()));
            }
            entries.put(key, new Entry(access, row.getChangeSeq()));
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
