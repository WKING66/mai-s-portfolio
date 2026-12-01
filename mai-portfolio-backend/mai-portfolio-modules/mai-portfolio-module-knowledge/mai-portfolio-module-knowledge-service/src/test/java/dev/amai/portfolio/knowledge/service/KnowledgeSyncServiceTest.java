package dev.amai.portfolio.knowledge.service;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.knowledge.api.KnowledgeBuildMode;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncAction;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus;
import dev.amai.portfolio.knowledge.component.KnowledgeProjections;
import dev.amai.portfolio.knowledge.component.KnowledgeSchedule;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.exception.LeaseExpiredException;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.transaction.PlatformTransactionManager;

class KnowledgeSyncServiceTest {
    @Test
    void claimTruncatesTimestampToMicrosAndStopsIfSameRowReappears() {
        KnowledgeQueueMapper knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        KnowledgeProjections knowledgeProjections = mock(KnowledgeProjections.class);
        KnowledgeSchedule knowledgeSchedule = mock(KnowledgeSchedule.class);
        ApplicationEventPublisher eventPublisher = mock(ApplicationEventPublisher.class);
        DocumentKnowledgeSource documentKnowledgeSource = mock(DocumentKnowledgeSource.class);
        when(documentKnowledgeSource.sourceType()).thenReturn(KnowledgeSourceType.DOCUMENT);
        PlatformTransactionManager transactionManager = mock(PlatformTransactionManager.class);
        KnowledgeSyncService knowledgeSyncService = new KnowledgeSyncService(knowledgeQueueMapper, knowledgeProjections, knowledgeSchedule, eventPublisher, documentKnowledgeSource, transactionManager);

        TableInfoHelper.initTableInfo(new MapperBuilderAssistant(new MybatisConfiguration(), "test"),
                KnowledgeSyncQueueDO.class);
        KnowledgeSyncQueueDO expiredQueueRow = new KnowledgeSyncQueueDO();
        expiredQueueRow.setId(10L);
        expiredQueueRow.setSourceType(KnowledgeSourceType.DOCUMENT.code());
        expiredQueueRow.setSourceId(1L);
        expiredQueueRow.setChangeSeq(1L);
        expiredQueueRow.setProjectionHash(new byte[] {1});
        expiredQueueRow.setAction(KnowledgeSyncAction.BUILD.code());
        expiredQueueRow.setBuildMode(KnowledgeBuildMode.OFF_PEAK.code());
        expiredQueueRow.setStatus(KnowledgeSyncStatus.PENDING.code());
        expiredQueueRow.setDueAt(Instant.EPOCH);
        expiredQueueRow.setAttemptCount(0);
        when(knowledgeQueueMapper.expired(any(), anyInt())).thenReturn(List.of());
        when(knowledgeQueueMapper.due(any(), anyInt(), anyInt())).thenReturn(List.of(expiredQueueRow));
        when(knowledgeSchedule.due(any(), eq(KnowledgeBuildMode.OFF_PEAK.code())))
                .thenAnswer(inv -> inv.getArgument(0, Instant.class).plusSeconds(60));

        KnowledgeSyncService.Claims claimBatch = knowledgeSyncService.claim(1);

        assertThat(claimBatch.claims()).isEmpty();
        ArgumentCaptor<Instant> nowCaptor = ArgumentCaptor.forClass(Instant.class);
        verify(knowledgeQueueMapper).expired(nowCaptor.capture(), eq(1));
        assertThat(nowCaptor.getValue().getNano() % 1_000).isZero();
        verify(knowledgeQueueMapper, times(2)).due(eq(nowCaptor.getValue()), eq(1), eq(1));
        ArgumentCaptor<LambdaUpdateWrapper<KnowledgeSyncQueueDO>> updateCaptor = ArgumentCaptor.<LambdaUpdateWrapper<KnowledgeSyncQueueDO>>captor();
        verify(knowledgeQueueMapper).update(updateCaptor.capture());
        LambdaUpdateWrapper<KnowledgeSyncQueueDO> queueUpdate = updateCaptor.getValue();
        assertThat(queueUpdate.getSqlSet()).contains("due_at=");
        assertThat(queueUpdate.getSqlSegment()).contains("id =");
        assertThat(queueUpdate.getParamNameValuePairs().values())
                .contains(10L, nowCaptor.getValue().plusSeconds(60));
    }

    @Test
    void completeAcknowledgesMatchingCompletedTargetWithNoLiveLease() {
        KnowledgeQueueMapper knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        KnowledgeSyncService knowledgeSyncService = new KnowledgeSyncService(knowledgeQueueMapper, mock(KnowledgeProjections.class),
                mock(KnowledgeSchedule.class), mock(ApplicationEventPublisher.class), mock(DocumentKnowledgeSource.class),
                mock(PlatformTransactionManager.class));
        KnowledgeSyncQueueDO completedQueueRow = new KnowledgeSyncQueueDO();
        completedQueueRow.setSourceType(1);
        completedQueueRow.setSourceId(11L);
        completedQueueRow.setChangeSeq(3L);
        completedQueueRow.setAction(KnowledgeSyncAction.BUILD.code());
        completedQueueRow.setStatus(KnowledgeSyncStatus.COMPLETED.code());
        when(knowledgeQueueMapper.lockLease(10L)).thenReturn(completedQueueRow);
        KnowledgeSyncService.Lease lease = new KnowledgeSyncService.Lease(1, 11L, 3L, UUID.randomUUID());

        assertThat(knowledgeSyncService.complete(10L, lease, 1)).isTrue();

        assertThatThrownBy(() -> knowledgeSyncService.complete(10L,
                new KnowledgeSyncService.Lease(1, 11L, 2L, lease.leaseToken()), 1))
                .isInstanceOfSatisfying(LeaseExpiredException.class,
                        error -> assertThat(error.code()).isEqualTo(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED));
        verify(knowledgeQueueMapper, never()).update(any());
    }

    @Test
    void completeRejectsExpiredUnfinishedLease() {
        KnowledgeQueueMapper knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        KnowledgeSyncService knowledgeSyncService = new KnowledgeSyncService(knowledgeQueueMapper, mock(KnowledgeProjections.class),
                mock(KnowledgeSchedule.class), mock(ApplicationEventPublisher.class), mock(DocumentKnowledgeSource.class),
                mock(PlatformTransactionManager.class));
        KnowledgeSyncService.Lease lease = new KnowledgeSyncService.Lease(1, 11L, 3L, UUID.randomUUID());
        KnowledgeSyncQueueDO leasedQueueRow = new KnowledgeSyncQueueDO();
        leasedQueueRow.setSourceType(1);
        leasedQueueRow.setSourceId(11L);
        leasedQueueRow.setChangeSeq(3L);
        leasedQueueRow.setStatus(KnowledgeSyncStatus.LEASED.code());
        leasedQueueRow.setLeaseToken(lease.leaseToken());
        leasedQueueRow.setLeaseUntil(Instant.EPOCH);
        when(knowledgeQueueMapper.lockLease(10L)).thenReturn(leasedQueueRow);

        assertThatThrownBy(() -> knowledgeSyncService.complete(10L, lease, null))
                .isInstanceOfSatisfying(LeaseExpiredException.class,
                        error -> assertThat(error.code()).isEqualTo(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED));
        verify(knowledgeQueueMapper, never()).update(any());
    }
}
