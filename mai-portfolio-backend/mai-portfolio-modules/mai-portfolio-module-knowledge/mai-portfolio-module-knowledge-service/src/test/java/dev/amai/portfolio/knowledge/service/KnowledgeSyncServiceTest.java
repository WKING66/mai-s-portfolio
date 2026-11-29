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
import dev.amai.portfolio.knowledge.exception.KnowledgeEndpointException;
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
        var mapper = mock(KnowledgeQueueMapper.class);
        var projections = mock(KnowledgeProjections.class);
        var schedule = mock(KnowledgeSchedule.class);
        var events = mock(ApplicationEventPublisher.class);
        var docs = mock(DocumentKnowledgeSource.class);
        when(docs.sourceType()).thenReturn(KnowledgeSourceType.DOCUMENT);
        var txManager = mock(PlatformTransactionManager.class);
        var service = new KnowledgeSyncService(mapper, projections, schedule, events, docs, txManager);

        TableInfoHelper.initTableInfo(new MapperBuilderAssistant(new MybatisConfiguration(), "test"),
                KnowledgeSyncQueueDO.class);
        var row = new KnowledgeSyncQueueDO();
        row.setId(10L);
        row.setSourceType(KnowledgeSourceType.DOCUMENT.code());
        row.setSourceId(1L);
        row.setChangeSeq(1L);
        row.setProjectionHash(new byte[] {1});
        row.setAction(KnowledgeSyncAction.BUILD.code());
        row.setBuildMode(KnowledgeBuildMode.OFF_PEAK.code());
        row.setStatus(KnowledgeSyncStatus.PENDING.code());
        row.setDueAt(Instant.EPOCH);
        row.setAttemptCount(0);
        when(mapper.expired(any(), anyInt())).thenReturn(List.of());
        when(mapper.due(any(), anyInt(), anyInt())).thenReturn(List.of(row));
        when(schedule.due(any(), eq(KnowledgeBuildMode.OFF_PEAK.code())))
                .thenAnswer(inv -> inv.getArgument(0, Instant.class).plusSeconds(60));

        var claims = service.claim(1);

        assertThat(claims.claims()).isEmpty();
        var nowCaptor = ArgumentCaptor.forClass(Instant.class);
        verify(mapper).expired(nowCaptor.capture(), eq(1));
        assertThat(nowCaptor.getValue().getNano() % 1_000).isZero();
        verify(mapper, times(2)).due(eq(nowCaptor.getValue()), eq(1), eq(1));
        var updateCaptor = ArgumentCaptor.<LambdaUpdateWrapper<KnowledgeSyncQueueDO>>captor();
        verify(mapper).update(updateCaptor.capture());
        var update = updateCaptor.getValue();
        assertThat(update.getSqlSet()).contains("due_at=");
        assertThat(update.getSqlSegment()).contains("id =");
        assertThat(update.getParamNameValuePairs().values())
                .contains(10L, nowCaptor.getValue().plusSeconds(60));
    }

    @Test
    void completeAcknowledgesMatchingCompletedTargetWithNoLiveLease() {
        var knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        var service = new KnowledgeSyncService(knowledgeQueueMapper, mock(KnowledgeProjections.class),
                mock(KnowledgeSchedule.class), mock(ApplicationEventPublisher.class), mock(DocumentKnowledgeSource.class),
                mock(PlatformTransactionManager.class));
        var row = new KnowledgeSyncQueueDO();
        row.setSourceType(1);
        row.setSourceId(11L);
        row.setChangeSeq(3L);
        row.setAction(KnowledgeSyncAction.BUILD.code());
        row.setStatus(KnowledgeSyncStatus.COMPLETED.code());
        when(knowledgeQueueMapper.lockLease(10L)).thenReturn(row);
        var lease = new KnowledgeSyncService.Lease(1, 11L, 3L, UUID.randomUUID());

        assertThat(service.complete(10L, lease, 1)).isTrue();

        assertThatThrownBy(() -> service.complete(10L,
                new KnowledgeSyncService.Lease(1, 11L, 2L, lease.leaseToken()), 1))
                .isInstanceOfSatisfying(KnowledgeEndpointException.class,
                        error -> assertThat(error.code()).isEqualTo(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED));
        verify(knowledgeQueueMapper, never()).update(any());
    }

    @Test
    void completeRejectsExpiredUnfinishedLease() {
        var knowledgeQueueMapper = mock(KnowledgeQueueMapper.class);
        var service = new KnowledgeSyncService(knowledgeQueueMapper, mock(KnowledgeProjections.class),
                mock(KnowledgeSchedule.class), mock(ApplicationEventPublisher.class), mock(DocumentKnowledgeSource.class),
                mock(PlatformTransactionManager.class));
        var lease = new KnowledgeSyncService.Lease(1, 11L, 3L, UUID.randomUUID());
        var row = new KnowledgeSyncQueueDO();
        row.setSourceType(1);
        row.setSourceId(11L);
        row.setChangeSeq(3L);
        row.setStatus(KnowledgeSyncStatus.LEASED.code());
        row.setLeaseToken(lease.leaseToken());
        row.setLeaseUntil(Instant.EPOCH);
        when(knowledgeQueueMapper.lockLease(10L)).thenReturn(row);

        assertThatThrownBy(() -> service.complete(10L, lease, null))
                .isInstanceOfSatisfying(KnowledgeEndpointException.class,
                        error -> assertThat(error.code()).isEqualTo(ApiErrorCode.LEASE_EXPIRED_OR_SUPERSEDED));
        verify(knowledgeQueueMapper, never()).update(any());
    }
}
