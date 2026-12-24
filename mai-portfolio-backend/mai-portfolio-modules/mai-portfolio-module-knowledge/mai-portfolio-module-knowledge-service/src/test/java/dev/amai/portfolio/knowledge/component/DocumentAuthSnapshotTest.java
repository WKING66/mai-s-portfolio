package dev.amai.portfolio.knowledge.component;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import dev.amai.portfolio.blog.api.BlogKnowledgeSource;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceChanged;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;

class DocumentAuthSnapshotTest {
    @Test
    void aLateSnapshotCannotRestoreRevokedAuthorization() throws Exception {
        TableInfoHelper.initTableInfo(new MapperBuilderAssistant(new MybatisConfiguration(), "authorization-test"),
                KnowledgeSyncQueueDO.class);
        DocumentKnowledgeSource documentKnowledgeSource = mock(DocumentKnowledgeSource.class);
        BlogKnowledgeSource blogKnowledgeSource = mock(BlogKnowledgeSource.class);
        KnowledgeQueueMapper knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        PlatformTransactionManager transactionManager = mock(PlatformTransactionManager.class);
        when(transactionManager.getTransaction(any())).thenAnswer(call -> new SimpleTransactionStatus());
        DocumentKnowledgeSource.Formal formalContent = new DocumentKnowledgeSource.Formal(42, "Formal", null, "# Formal", List.of());
        when(documentKnowledgeSource.formalSnapshot(List.of(42L))).thenReturn(List.of(formalContent));
        when(documentKnowledgeSource.accessSnapshot(List.of(42L))).thenReturn(List.of(new DocumentKnowledgeSource.Access(42, 1, 1, true)),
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
        when(blogKnowledgeSource.metadataSnapshot(List.of(42L))).thenAnswer(call -> {
            snapshotLoadStarted.countDown();
            assertThat(resumeSnapshotLoad.await(10, TimeUnit.SECONDS)).isTrue();
            return List.of();
        }).thenReturn(List.of());
        when(knowledgeQueueMapper.selectList(any())).thenReturn(List.of(initialQueueRow)).thenReturn(List.of(revokedQueueRow));
        DocumentAuthSnapshot authSnapshot = new DocumentAuthSnapshot(
                knowledgeQueueMapper, documentKnowledgeSource, blogKnowledgeSource, transactionManager);
        List<DocumentAuthSnapshot.Candidate> candidates = List.of(new DocumentAuthSnapshot.Candidate(1, 42, 1));
        try (ExecutorService snapshotExecutor = Executors.newSingleThreadExecutor()) {
            Future<DocumentAuthSnapshot.Decision> firstDecision =
                    snapshotExecutor.submit(() -> authSnapshot.validate(candidates).getFirst());
            try {
                if (!snapshotLoadStarted.await(10, TimeUnit.SECONDS)) {
                    throw new AssertionError("授权线程未读取博客元数据，已取得的结果为 "
                            + firstDecision.get(1, TimeUnit.SECONDS));
                }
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
