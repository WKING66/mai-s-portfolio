package dev.amai.portfolio.knowledge.component;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import dev.amai.portfolio.blog.api.BlogKnowledgeSource;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceChanged;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;

class CachedDocumentAuthSnapshotTest {
    @Test
    void aLateSnapshotCannotRestoreRevokedAuthorization() throws Exception {
        DocumentKnowledgeSource documentKnowledgeSource = mock(DocumentKnowledgeSource.class);
        BlogKnowledgeSource blogKnowledgeSource = mock(BlogKnowledgeSource.class);
        KnowledgeQueueMapper knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        PlatformTransactionManager transactionManager = mock(PlatformTransactionManager.class);
        when(transactionManager.getTransaction(any())).thenAnswer(call -> new SimpleTransactionStatus());
        DocumentKnowledgeSource.Formal formalContent = new DocumentKnowledgeSource.Formal(42, "Formal", null, "# Formal", List.of());
        when(documentKnowledgeSource.formalSnapshot(List.of(42L))).thenReturn(List.of(formalContent));
        when(documentKnowledgeSource.accessSnapshot()).thenReturn(List.of(new DocumentKnowledgeSource.Access(42, 1, 1, true)),
                List.of(new DocumentKnowledgeSource.Access(42, 2, 1, true)));
        KnowledgeSyncQueueDO initialQueueRow = new KnowledgeSyncQueueDO();
        initialQueueRow.setSourceType(1);
        initialQueueRow.setSourceId(42L);
        initialQueueRow.setChangeSeq(1L);
        initialQueueRow.setAction(1);
        initialQueueRow.setProjectionHash(KnowledgeProjections.document(formalContent, null).hash());
        KnowledgeSyncQueueDO revokedQueueRow = new KnowledgeSyncQueueDO();
        revokedQueueRow.setSourceType(1);
        revokedQueueRow.setSourceId(42L);
        revokedQueueRow.setChangeSeq(2L);
        revokedQueueRow.setAction(2);
        CountDownLatch snapshotLoadStarted = new CountDownLatch(1);
        CountDownLatch resumeSnapshotLoad = new CountDownLatch(1);
        when(blogKnowledgeSource.metadataSnapshot()).thenAnswer(call -> {
            snapshotLoadStarted.countDown();
            assertThat(resumeSnapshotLoad.await(10, TimeUnit.SECONDS)).isTrue();
            return List.of();
        }).thenReturn(List.of());
        when(knowledgeQueueMapper.selectList(null)).thenReturn(List.of(initialQueueRow)).thenReturn(List.of(revokedQueueRow));
        CachedDocumentAuthSnapshot authSnapshot = new CachedDocumentAuthSnapshot(knowledgeQueueMapper, documentKnowledgeSource, blogKnowledgeSource, transactionManager, Duration.ofHours(12));
        List<CachedDocumentAuthSnapshot.Candidate> candidates = List.of(new CachedDocumentAuthSnapshot.Candidate(1, 42, 1));
        try (ExecutorService snapshotExecutor = Executors.newSingleThreadExecutor()) {
            Future<CachedDocumentAuthSnapshot.Decision> firstDecision = snapshotExecutor.submit(() -> authSnapshot.validate(candidates).getFirst());
            try {
                assertThat(snapshotLoadStarted.await(10, TimeUnit.SECONDS)).isTrue();
                authSnapshot.invalidate(new KnowledgeSourceChanged(KnowledgeSourceType.DOCUMENT, 42));
                assertThat(authSnapshot.validate(candidates).getFirst().authorized()).isFalse();
            } finally {
                resumeSnapshotLoad.countDown();
            }
            assertThat(firstDecision.get(10, TimeUnit.SECONDS).authorized()).isFalse();
            assertThat(authSnapshot.validate(candidates).getFirst().currentChangeSeq()).isEqualTo(2);
        }
    }
}
