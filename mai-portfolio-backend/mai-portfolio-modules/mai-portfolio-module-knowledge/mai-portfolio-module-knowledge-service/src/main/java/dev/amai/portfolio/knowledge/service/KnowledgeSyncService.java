package dev.amai.portfolio.knowledge.service;

import static dev.amai.portfolio.knowledge.api.KnowledgeSyncAction.*;
import static dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus.*;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceChanged;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncAction;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncError;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncRegistrar;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus;
import dev.amai.portfolio.knowledge.component.KnowledgeProjections;
import dev.amai.portfolio.knowledge.component.KnowledgeSchedule;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.entity.model.KnowledgeQueueTarget;
import dev.amai.portfolio.knowledge.exception.InvalidChunkCountException;
import dev.amai.portfolio.knowledge.exception.LeaseExpiredException;
import dev.amai.portfolio.knowledge.exception.SourceNotQueuedException;
import dev.amai.portfolio.knowledge.exception.SourceNotTerminalException;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

// 编排知识源登记、任务领取、租约处理和队列修复。
// 登记和修复先取得来源行锁；执行方领取、续租及回报时在短事务中持有队列行锁。
@Service
public class KnowledgeSyncService implements KnowledgeSyncRegistrar {
    private static final int LEASE_SECONDS = 120;

    private static final String UUID_MAPPING = "jdbcType=OTHER,typeHandler=org.apache.ibatis.type.ObjectTypeHandler";

    @Schema(description = "单个已领取任务，包含执行方处理目标所需的租约及投影")
    public record Claim(
            @Schema(description = "队列行 ID")
            long queueId,

            @Schema(description = "知识源类型编码", allowableValues = "1")
            int sourceType,

            @Schema(description = "源记录 ID")
            long sourceId,

            @Schema(description = "本次领取对应的队列变更序号")
            long changeSeq,

            @Schema(description = "同步动作编码")
            int action,

            @Schema(description = "构建投影的十六进制指纹，清理任务为空")
            String projectionHash,

            @Schema(description = "租约令牌")
            String leaseToken,

            @Schema(description = "租约到期时间")
            Instant leaseUntil,

            @Schema(description = "含本次领取的累计尝试次数")
            int attemptCount,

            @Schema(description = "构建所需字段，清理任务为空")
            Map<String, Object> projection) {}

    @Schema(description = "一次领取的批次结果")
    public record Claims(
            @Schema(description = "本批取得租约的任务")
            List<Claim> claims,

            @Schema(description = "指定来源类型下一次可推进任务的时间，无候选任务时为空")
            Instant nextDueAt) {}

    @Schema(description = "指定租约对应的知识源投影")
    public record ProjectionResponse(
            @Schema(description = "知识源类型编码", allowableValues = "1")
            int sourceType,

            @Schema(description = "源记录 ID")
            long sourceId,

            @Schema(description = "租约对应的队列变更序号")
            long changeSeq,

            @Schema(description = "构建投影的十六进制指纹，清理任务为空")
            String projectionHash,

            @Schema(description = "构建所需字段，撤回和清除任务为空")
            Map<String, Object> projection) {}

    /**
     * 执行方续租或回报结果时提交的租约身份凭证。
     * 服务端写入前会核对 changeSeq 与 leaseToken，防止过期执行方覆盖新任务状态。
     */
    public record Lease(
            // 知识源类型编码
            int sourceType,

            // 源记录 ID
            long sourceId,

            // 领取时的队列变更序号
            long changeSeq,

            // 领取时发放的租约令牌
            UUID leaseToken) {}

    @Schema(description = "执行失败后的状态和重试安排")
    public record Failure(
            @Schema(description = "终止或已安排重试")
            String status,

            @Schema(description = "含本次执行的累计尝试次数")
            int attemptCount,

            @Schema(description = "下次重试时间，终止时为空")
            Instant dueAt) {}

    @Schema(description = "手动重试后等待领取的目标")
    public record Retry(
            @Schema(description = "重试对应的队列变更序号")
            long changeSeq,

            @Schema(description = "待处理状态编码")
            int status,

            @Schema(description = "任务最早领取时间")
            Instant dueAt) {}

    @Schema(description = "补录扫描结果")
    public record Backfill(
            @Schema(description = "扫描来源数")
            int scanned,

            @Schema(description = "已入队数，预演时为可入队数")
            int enqueued,

            @Schema(description = "已有任务、来源已消失或不可索引而跳过的来源数")
            int skipped) {}

    @Schema(description = "对账扫描结果")
    public record Reconcile(
            @Schema(description = "检查的来源数")
            int checked,

            @Schema(description = "已发现且写回队列的目标差异数")
            int mismatched,

            @Schema(description = "已成功写回的目标数")
            int repaired) {}

    private final KnowledgeQueueMapper knowledgeQueueMapper;

    private final KnowledgeProjections projections;

    private final KnowledgeSchedule schedule;

    private final ApplicationEventPublisher events;

    private final DocumentKnowledgeSource knowledgeSource;

    // 补录和对账按来源分别开启事务。
    private final TransactionTemplate transaction;

    public KnowledgeSyncService(KnowledgeQueueMapper knowledgeQueueMapper, KnowledgeProjections projections,
            KnowledgeSchedule schedule, ApplicationEventPublisher events, DocumentKnowledgeSource knowledgeSource,
            PlatformTransactionManager transactionManager) {
        this.knowledgeQueueMapper = knowledgeQueueMapper;
        this.projections = projections;
        this.schedule = schedule;
        this.events = events;
        this.knowledgeSource = knowledgeSource;
        this.transaction = new TransactionTemplate(transactionManager);
    }

    /**
     * {@inheritDoc}
     * 成功写入队列后在当前事务内发布变更事件，供提交后的授权快照失效处理。
     */
    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public boolean register(KnowledgeSourceType source, long id, boolean purge, boolean changed) {
        // 1. 读取当前队列记录并确定目标。源不可索引时，保留物理删除或彻底清除要求（PURGE），
        // 避免后续普通下架或失去索引资格时将彻底清除降级为撤回（WITHDRAW）。
        KnowledgeSyncQueueDO currentQueueRow = knowledgeQueueMapper.lockSource(source.code(), id);
        KnowledgeQueueTarget queueTarget = target(source, id, purge || isPurge(currentQueueRow));
        if (skipRegistration(currentQueueRow, queueTarget, purge, changed)) {
            return false;
        }
        // 3. 同类撤回或清除动作复用现有任务，避免递增 change_seq 导致重复清理向量。
        if (currentQueueRow != null && currentQueueRow.getAction() != BUILD.code()
                && queueTarget.action() == currentQueueRow.getAction()) {
            return reuseRemoval(source, id, currentQueueRow, purge, changed);
        }
        // 4. 源记录或同步目标有变更时，在同一事务中写入队列并发布变更事件。
        return (changed || differs(currentQueueRow, queueTarget)) && persist(source, queueTarget, false);
    }

    private static boolean skipRegistration(KnowledgeSyncQueueDO currentQueueRow, KnowledgeQueueTarget queueTarget,
            boolean purge, boolean changed) {
        if (purge && !changed && queueTarget.action() == BUILD.code()) {
            return true;
        }
        // 2. 从未入队且当前不可索引的源（如未授权文档或草稿）没有索引可撤回或清理。
        return currentQueueRow == null && queueTarget.action() != BUILD.code();
    }

    private boolean reuseRemoval(KnowledgeSourceType source, long id, KnowledgeSyncQueueDO currentQueueRow,
            boolean purge, boolean changed) {
        // 文档可能在清除任务完成之后才永久删除，此时可移除已完成的队列行。
        if (purge && isCompletedPurge(currentQueueRow) && knowledgeSource.access(id) == null) {
            removePurgedQueueRow(source, currentQueueRow);
            return true;
        }
        // 源记录有变更时仍发布事件，让本实例重新复核正在读取的授权快照。
        if (changed) {
            events.publishEvent(new KnowledgeSourceChanged(source, id));
        }
        return false;
    }

    /**
     * 未指定来源筛选时领取默认来源类型的任务。
     *
     * @param limit 本批领取上限
     * @return 领取结果与下一次调度时间
     */
    @Transactional
    public Claims claim(int limit) {
        return claim(limit, knowledgeSource.sourceType().code());
    }

    /**
     * 领取指定来源类型的到期任务，并先回收该来源类型已过期的租约。
     * 在短事务内锁定队列行、读取已提交投影并发出租约。执行方在事务外处理任务。
     *
     * @param limit 本批领取上限
     * @param sourceType 允许领取的来源类型编码
     * @return 领取结果与指定来源类型的下一次调度时间
     */
    @Transactional
    public Claims claim(int limit, int sourceType) {
        // 1. 先回收已过期租约，保留失败次数并安排重试或终止。
        // 对齐 PostgreSQL timestamptz 微秒精度，避免 pgJDBC 亚微秒进位导致重排后重复命中。
        Instant now = Instant.now().truncatedTo(ChronoUnit.MICROS);
        for (KnowledgeSyncQueueDO expiredQueueRow : knowledgeQueueMapper.expired(now, sourceType)) {
            fail(expiredQueueRow, now, KnowledgeSyncError.LEASE_TIMEOUT.code(), false, false);
        }
        // 2. 锁定到期目标，校验正式正文指纹后再发出租约。
        List<Claim> result = new ArrayList<>();
        Set<Long> seen = new HashSet<>();
        outer:
        while (result.size() < limit) {
            List<KnowledgeSyncQueueDO> dueQueueRows = knowledgeQueueMapper.due(now, sourceType, limit - result.size());
            if (dueQueueRows.isEmpty()) {
                break;
            }
            for (KnowledgeSyncQueueDO dueQueueRow : dueQueueRows) {
                // 同一行再次出现在本批候选中时结束领取，避免无法推进的循环。
                if (!seen.add(dueQueueRow.getId())) {
                    break outer;
                }
                KnowledgeProjections.Projection sourceProjection = readMatching(dueQueueRow);
                if (dueQueueRow.getAction() == BUILD.code() && sourceProjection == null) {
                    fail(dueQueueRow, now, KnowledgeSyncError.PROJECTION.code(), true, false);
                    continue;
                }
                result.add(leaseClaim(dueQueueRow, sourceProjection, now));
            }
        }
        // 3. 返回本次领取结果和下一次可能推进任务的时间。
        return new Claims(List.copyOf(result), nextDue(sourceType));
    }

    private Claim leaseClaim(KnowledgeSyncQueueDO dueQueueRow, KnowledgeProjections.Projection sourceProjection,
            Instant now) {
        Instant leaseUntil = now.plusSeconds(LEASE_SECONDS);
        UUID leaseToken = UUID.randomUUID();
        int attempts = dueQueueRow.getAttemptCount() + 1;
        update(dueQueueRow.getId(), LEASED.code(), dueQueueRow.getDueAt(), leaseToken, leaseUntil,
                attempts, dueQueueRow.getLastError());
        return new Claim(dueQueueRow.getId(), dueQueueRow.getSourceType(), dueQueueRow.getSourceId(),
                dueQueueRow.getChangeSeq(), dueQueueRow.getAction(),
                sourceProjection == null ? null : sourceProjection.hex(), leaseToken.toString(), leaseUntil,
                attempts, sourceProjection == null ? null : sourceProjection.fields());
    }

    /**
     * 锁定队列行并读取与当前租约匹配的投影。
     * 构建来源已消失、失去资格或指纹变化时按旧租约处理。
     *
     * @param id 队列行 ID
     * @param seq 领取时的队列变更序号
     * @param token 领取时获得的租约令牌
     * @return 对应投影，撤回或清除时投影字段为空
     * @throws LeaseExpiredException 租约已过期、已被替换或投影不再匹配
     */
    @Transactional
    public ProjectionResponse projection(long id, long seq, UUID token) {
        // 1. 获取队列行锁并核对租约身份。
        KnowledgeSyncQueueDO leasedQueueRow = requireLease(id, seq, token);
        // 2. 构建必须读取与领取时指纹一致的正式投影，匹配失败时使本次读取失败。
        KnowledgeProjections.Projection sourceProjection = readMatching(leasedQueueRow);
        if (leasedQueueRow.getAction() == BUILD.code() && sourceProjection == null) {
            throw new LeaseExpiredException();
        }
        return new ProjectionResponse(leasedQueueRow.getSourceType(), leasedQueueRow.getSourceId(),
                leasedQueueRow.getChangeSeq(),
                sourceProjection == null ? null : sourceProjection.hex(), sourceProjection == null ? null : sourceProjection.fields());
    }

    /**
     * 在同一事务内锁定并校验队列行，为执行方延长租约。
     *
     * @param id 队列行 ID
     * @param lease 当前执行方持有的租约身份
     * @return 新的租约到期时间
     * @throws LeaseExpiredException 租约已过期或已被替换
     */
    @Transactional
    public Instant renew(long id, Lease lease) {
        KnowledgeSyncQueueDO leasedQueueRow = requireLease(id, lease);
        Instant renewedUntil = Instant.now().plusSeconds(LEASE_SECONDS);
        updateLeased(leasedQueueRow, LEASED, leasedQueueRow.getDueAt(), leasedQueueRow.getLeaseToken(),
                renewedUntil, leasedQueueRow.getLastError());
        return renewedUntil;
    }

    /**
     * 确认执行成功，支持仍保存在队列中的同一目标重复确认。
     * 永久删除的文档在彻底清除后移出队列，可恢复文档保留变更序号。
     *
     * @param id 队列行 ID
     * @param lease 执行完成的租约身份
     * @param chunkCount 执行方在向量库中应用的可选分块数
     * @return 当前目标此前已经完成时返回 true，本次首次完成时返回 false
     * @throws LeaseExpiredException 目标已变化或未完成的租约失效
     * @throws InvalidChunkCountException 分块数与动作不符
     */
    @Transactional
    public boolean complete(long id, Lease lease, Integer chunkCount) {
        // 1. 锁住队列行。已完成的同一目标只需要核对来源身份和序号，租约已随首次确认清除。
        KnowledgeSyncQueueDO queueRow = knowledgeQueueMapper.lockLease(id);
        requireLeaseSource(queueRow, lease);
        boolean alreadyApplied = queueRow.getStatus() == COMPLETED.code() && queueRow.getChangeSeq() == lease.changeSeq();
        if (!alreadyApplied) {
            requireLease(queueRow, lease.changeSeq(), lease.leaseToken());
        }
        validateChunkCount(queueRow, chunkCount);
        if (alreadyApplied) {
            return true;
        }
        // 3. 完成状态与生效序号在同一次写入中切换；队列行锁内不反向锁定文档。
        updateLeased(queueRow, COMPLETED, queueRow.getDueAt(), null, null, null);
        if (isPurge(queueRow) && knowledgeSource.access(queueRow.getSourceId()) == null) {
            removePurgedQueueRow(knowledgeSource.sourceType(), queueRow);
        } else {
            events.publishEvent(new KnowledgeSourceChanged(knowledgeSource.sourceType(), queueRow.getSourceId()));
        }
        return false;
    }

    private static void validateChunkCount(KnowledgeSyncQueueDO queueRow, Integer chunkCount) {
        // 2. Java 不执行分块，按动作校验执行方回报：构建产生分块，撤回和彻底清除不产生分块。
        if (chunkCount != null && (queueRow.getAction() == BUILD.code() ? chunkCount <= 0 : chunkCount != 0)) {
            throw new InvalidChunkCountException();
        }
    }

    /**
     * 接收执行方失败回报，按失败原因和尝试次数安排重试或终止。
     * 事务内锁定队列行并在写入时再次校验租约有效期。
     *
     * @param id 队列行 ID
     * @param lease 本次失败对应的租约身份
     * @param error 失败原因编码
     * @param permanent 执行方是否判定为永久失败
     * @return 失败后的任务状态和重试安排
     * @throws LeaseExpiredException 租约已过期或已被替换
     */
    @Transactional
    public Failure fail(long id, Lease lease, int error, boolean permanent) {
        return fail(requireLease(id, lease), Instant.now(), error, permanent, true);
    }

    private Failure fail(KnowledgeSyncQueueDO row, Instant now, int error, boolean permanent, boolean workerReport) {
        // 只有执行方判定的永久失败和投影失效才终止；瞬时故障按退避持续重试，尝试次数用尽后转入长冷却。
        boolean terminal = permanent || error == KnowledgeSyncError.PROJECTION.code();
        Instant due = terminal ? row.getDueAt() : schedule.retry(now, row.getAttemptCount());
        KnowledgeSyncStatus failureStatus = terminal ? TERMINAL : RETRY;
        // 执行方回报要核对写入时的租约期限；回收流程处理的正是过期租约。
        if (workerReport) {
            updateLeased(row, failureStatus, due, null, null, error);
        } else {
            update(row.getId(), failureStatus.code(), due, null, null, row.getAttemptCount(), error);
        }
        return new Failure(terminal ? "terminal" : "retryScheduled", row.getAttemptCount(), terminal ? null : due);
    }

    private void updateLeased(KnowledgeSyncQueueDO row, KnowledgeSyncStatus status, Instant dueAt,
            UUID token, Instant until, Integer error) {
        // 拿锁到实际更新之间也可能过期，由 PostgreSQL 在写入时再校验租约期限。
        LambdaUpdateWrapper<KnowledgeSyncQueueDO> leasedUpdate =
                queueUpdate(row.getId(), status.code(), dueAt, token, until, error)
                .eq(KnowledgeSyncQueueDO::getSourceType, row.getSourceType())
                .eq(KnowledgeSyncQueueDO::getSourceId, row.getSourceId())
                .eq(KnowledgeSyncQueueDO::getChangeSeq, row.getChangeSeq())
                .eq(KnowledgeSyncQueueDO::getLeaseToken, row.getLeaseToken())
                .eq(KnowledgeSyncQueueDO::getStatus, LEASED.code())
                .apply("lease_until > clock_timestamp()");
        if (status == COMPLETED) {
            Long readyChangeSeq = row.getAction() == BUILD.code() ? row.getChangeSeq() : null;
            leasedUpdate.set(KnowledgeSyncQueueDO::getReadyChangeSeq, readyChangeSeq, "jdbcType=BIGINT");
        }
        if (knowledgeQueueMapper.update(leasedUpdate) != 1) {
            throw new LeaseExpiredException();
        }
    }

    /**
     * 按来源行、队列行的顺序在一个事务内取锁并安排手动重试。
     * 目标已变化时登记新序号；目标未变化时允许自动重试中或已终止的任务立即重排。
     * 文档永久删除后，仍可用原文档 ID 重试保留在队列中的彻底清理任务。
     *
     * @param id 源记录 ID
     * @return 重新进入待处理状态的序号及到期时间
     * @throws SourceNotQueuedException 来源尚未入队
     * @throws SourceNotTerminalException 目标未变且任务不处于重试或终止状态
     */
    @Transactional
    public Retry retry(long id) {
        // 1. 与来源写入采用相同的锁顺序，避免并发重试读到不一致的目标。
        KnowledgeSourceType sourceType = knowledgeSource.sourceType();
        // 文档行不存在时仍锁定队列行，失败的彻底清理仍由该行持有。
        knowledgeSource.lock(id);
        KnowledgeSyncQueueDO queueRow = knowledgeQueueMapper.lockSource(sourceType.code(), id);
        if (queueRow == null) {
            throw new SourceNotQueuedException();
        }
        // 2. 重新计算目标，来源已变化时用新序号替换旧任务。
        KnowledgeQueueTarget queueTarget = target(sourceType, id, isPurge(queueRow));
        if (differs(queueRow, queueTarget)) {
            persist(sourceType, queueTarget, false);
            return new Retry(queueRow.getChangeSeq() + 1, PENDING.code(), queueTarget.dueAt());
        }
        // 3. 重置尝试次数并保留序号，允许人工提前结束长冷却。
        if (queueRow.getStatus() != RETRY.code() && queueRow.getStatus() != TERMINAL.code()) {
            throw new SourceNotTerminalException();
        }
        update(queueRow.getId(), PENDING.code(), queueTarget.dueAt(), null, null, 0, null);
        return new Retry(queueRow.getChangeSeq(), PENDING.code(), queueTarget.dueAt());
    }

    /**
     * 扫描指定类型的来源，为仍可索引且未入队的来源补录构建任务。
     * 各来源分别在事务内加锁检查，预演执行同样的检查并统计可入队数。
     *
     * @param sourceTypes 允许扫描的来源类型编码，为空引用时使用默认来源类型
     * @param dryRun 是否仅统计可入队数
     * @return 扫描、入队和跳过的计数
     */
    public Backfill backfill(List<Integer> sourceTypes, boolean dryRun) {
        return backfill(sourceTypes, null, dryRun);
    }

    /**
     * 按指定文档或全部来源检查可补录任务。重复 ID 只检查一次，失效 ID 计为跳过。
     *
     * @param sourceTypes 来源类型筛选，空引用使用默认类型
     * @param requestedIds 指定文档 ID，空引用查找所有来源
     * @param dryRun 是否只返回可补录数量
     * @return 实际扫描、补录及跳过的文档数，例如一篇合法的缺失来源返回 (1, 1, 0)
     */
    public Backfill backfill(List<Integer> sourceTypes, List<Long> requestedIds, boolean dryRun) {
        // 1. 仅枚举所选类型的候选来源。
        KnowledgeSourceType sourceType = knowledgeSource.sourceType();
        if (sourceTypes != null && !sourceTypes.contains(sourceType.code())) {
            return new Backfill(0, 0, 0);
        }
        List<Long> sourceIds = requestedIds == null ? knowledgeSource.sourceIds()
                : List.copyOf(new TreeSet<>(requestedIds));
        int enqueued = 0;
        for (long id : sourceIds) {
            // 2. 逐条在来源锁内检查资格，正常补录仅插入缺失任务。
            if (Boolean.TRUE.equals(transaction.execute(status -> backfillSource(sourceType, id, dryRun)))) {
                enqueued++;
            }
        }
        return new Backfill(sourceIds.size(), enqueued, sourceIds.size() - enqueued);
    }

    private boolean backfillSource(KnowledgeSourceType sourceType, long id, boolean dryRun) {
        if (!knowledgeSource.lock(id) || bySource(sourceType.code(), id) != null) {
            return false;
        }
        KnowledgeQueueTarget queueTarget = target(sourceType, id, false);
        return queueTarget.action() == BUILD.code() && (dryRun || persist(sourceType, queueTarget, true));
    }

    /**
     * 核对当前来源投影与队列目标，修复动作或指纹不一致的记录。
     * 各来源分别使用事务，按来源行、队列行的顺序取锁。曾入队但已删除的来源应彻底清除。
     *
     * @param sourceTypes 允许对账的来源类型编码，为空引用时使用默认来源类型
     * @param requestedIds 所选类型内的来源 ID，为空引用时扫描该类型的实际来源和已入队来源
     * @return 已检查和已修复的数量
     */
    public Reconcile reconcile(List<Integer> sourceTypes, List<Long> requestedIds) {
        return reconcile(sourceTypes, requestedIds, false);
    }

    /**
     * 检测投影及队列目标差异。预演沿用写入时的锁与判断，但不登记任务或发布事件。
     *
     * @param sourceTypes 来源类型筛选，空引用使用默认类型
     * @param requestedIds 指定文档 ID，空引用扫描现有及已入队的来源
     * @param dryRun 是否禁止修复写入
     * @return 实际检查和差异数量，预演的 repaired 固定为 0
     */
    public Reconcile reconcile(List<Integer> sourceTypes, List<Long> requestedIds, boolean dryRun) {
        // 1. 只核对所选类型。全量对账包含队列中的旧来源，以发现已删除的记录。
        KnowledgeSourceType sourceType = knowledgeSource.sourceType();
        if (sourceTypes != null && !sourceTypes.contains(sourceType.code())) {
            return new Reconcile(0, 0, 0);
        }
        TreeSet<Long> reconciliationIds = new TreeSet<Long>();
        if (requestedIds == null) {
            reconciliationIds.addAll(knowledgeSource.sourceIds());
            knowledgeQueueMapper.selectList(Wrappers.<KnowledgeSyncQueueDO>lambdaQuery()
                    .select(KnowledgeSyncQueueDO::getSourceId)
                    .eq(KnowledgeSyncQueueDO::getSourceType, sourceType.code()))
                    .stream()
                    .map(KnowledgeSyncQueueDO::getSourceId)
                    .forEach(reconciliationIds::add);
        } else {
            reconciliationIds.addAll(requestedIds);
        }

        int mismatched = 0;
        for (long id : reconciliationIds) {
            // 2. 按来源行、队列行取锁后计算目标，仅在目标不一致时写入。
            if (Boolean.TRUE.equals(transaction.execute(status -> reconcileSource(sourceType, id, dryRun)))) {
                mismatched++;
            }
        }
        return new Reconcile(reconciliationIds.size(), mismatched, dryRun ? 0 : mismatched);
    }

    private boolean reconcileSource(KnowledgeSourceType sourceType, long id, boolean dryRun) {
        boolean exists = knowledgeSource.lock(id);
        KnowledgeSyncQueueDO queueRow = knowledgeQueueMapper.lockSource(sourceType.code(), id);
        if (!exists && isCompletedPurge(queueRow)) {
            if (!dryRun) {
                removePurgedQueueRow(sourceType, queueRow);
            }
            return true;
        }
        KnowledgeQueueTarget queueTarget = target(sourceType, id, isPurge(queueRow) || !exists);
        return differs(queueRow, queueTarget) && (dryRun || persist(sourceType, queueTarget, false));
    }

    /** 一个当前可索引的文档及其 Java 来源序号，供离线空间覆盖校验。 */
    public record RebuildVersion(
            int sourceType,

            long sourceId,

            long changeSeq) {}

    /** 指定版本的正式正文与供 AI 服务验证的投影摘要。 */
    public record RebuildProjection(
            String projectionHash,

            Map<String, Object> projection) {}

    /**
     * 在同一只读快照中读取可索引文档及其登记版本。不领取任务或推进完成水位。
     * 如果旧文档尚未登记索引版本，调用方须先通过正常补录流程为其登记真实序号。
     *
     * @return 以来源 ID 排序的版本列表，例如文档 42 的当前序号 3
     * @throws SourceNotQueuedException 存在尚未登记索引版本的文档
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public List<RebuildVersion> rebuildVersions() {
        // 1. 同一只读快照内筛出当前具备索引资格的文档 ID 并按升序稳定排列。
        List<Long> documentIds = knowledgeSource.sourceIds();
        if (documentIds.isEmpty()) {
            return List.of();
        }
        List<Long> indexableIds = knowledgeSource.accessSnapshot(documentIds).stream()
                .filter(DocumentKnowledgeSource.Access::indexable)
                .map(DocumentKnowledgeSource.Access::id)
                .sorted()
                .toList();
        if (indexableIds.isEmpty()) {
            return List.of();
        }
        // 2. 批量查询这些文档在同步队列中的最新 BUILD 变更序号。
        int sourceType = knowledgeSource.sourceType().code();
        List<KnowledgeSyncQueueDO> queueRows = knowledgeQueueMapper.selectList(
                Wrappers.<KnowledgeSyncQueueDO>lambdaQuery()
                        .select(KnowledgeSyncQueueDO::getSourceId, KnowledgeSyncQueueDO::getChangeSeq)
                        .eq(KnowledgeSyncQueueDO::getSourceType, sourceType)
                        .eq(KnowledgeSyncQueueDO::getAction, BUILD.code())
                        .in(KnowledgeSyncQueueDO::getSourceId, indexableIds));
        Map<Long, Long> changeSeqById = new HashMap<>();
        for (KnowledgeSyncQueueDO queueRow : queueRows) {
            changeSeqById.put(queueRow.getSourceId(), queueRow.getChangeSeq());
        }
        // 3. 逐项装配重建清单；若任一可索引文档尚未入队则直接拒绝，防止离线重建遗漏历史文档。
        List<RebuildVersion> versions = new ArrayList<>(indexableIds.size());
        for (long sourceId : indexableIds) {
            Long changeSeq = changeSeqById.get(sourceId);
            if (changeSeq == null) {
                throw new SourceNotQueuedException();
            }
            versions.add(new RebuildVersion(sourceType, sourceId, changeSeq));
        }
        return versions;
    }

    /**
     * 读取一个离线重建版本的正式投影。投影读取同时复核队列序号、索引资格与正文指纹。
     *
     * @param sourceId 当前可索引文档 ID，例如 42
     * @param changeSeq 重建列表给出的序号，例如 3
     * @return 当前序号对应的投影及摘要
     * @throws LeaseExpiredException 文档已变更或撤回，调用方应重新读取重建列表
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public RebuildProjection rebuildProjection(long sourceId, long changeSeq) {
        KnowledgeSyncQueueDO queueRow = bySource(knowledgeSource.sourceType().code(), sourceId);
        if (queueRow == null || queueRow.getChangeSeq() != changeSeq) {
            throw new LeaseExpiredException();
        }
        KnowledgeProjections.Projection sourceProjection = readMatching(queueRow);
        if (sourceProjection == null) {
            throw new LeaseExpiredException();
        }
        return new RebuildProjection(sourceProjection.hex(), sourceProjection.fields());
    }

    private KnowledgeSyncQueueDO bySource(int type, long id) {
        return knowledgeQueueMapper.selectOne(Wrappers.<KnowledgeSyncQueueDO>lambdaQuery()
                .eq(KnowledgeSyncQueueDO::getSourceType, type)
                .eq(KnowledgeSyncQueueDO::getSourceId, id));
    }

    private Instant nextDue(int sourceType) {
        // 同一查询同时考虑待领任务和未回收租约，两个候选时间使用同一个语句快照。
        LambdaQueryWrapper<KnowledgeSyncQueueDO> nextDueQuery = Wrappers.<KnowledgeSyncQueueDO>query()
                .select("MIN(CASE WHEN status = " + LEASED.code() + " THEN lease_until ELSE due_at END) AS due_at")
                .lambda()
                .in(KnowledgeSyncQueueDO::getStatus, PENDING.code(), LEASED.code(), RETRY.code())
                .eq(KnowledgeSyncQueueDO::getSourceType, sourceType);
        KnowledgeSyncQueueDO nextDueRow = knowledgeQueueMapper.selectOne(nextDueQuery);
        return nextDueRow == null ? null : nextDueRow.getDueAt();
    }

    private void update(long id, int status, Instant dueAt, UUID token, Instant until, int attempts, Integer error) {
        knowledgeQueueMapper.update(queueUpdate(id, status, dueAt, token, until, error)
                .set(KnowledgeSyncQueueDO::getAttemptCount, attempts));
    }

    private LambdaUpdateWrapper<KnowledgeSyncQueueDO> queueUpdate(
            long id, int status, Instant dueAt, UUID token, Instant until, Integer error) {
        // 用 Wrapper 显式写入空值，解除租约时同时清除令牌和到期时间。
        return Wrappers.<KnowledgeSyncQueueDO>lambdaUpdate()
                .set(KnowledgeSyncQueueDO::getStatus, status)
                .set(KnowledgeSyncQueueDO::getDueAt, dueAt)
                .set(KnowledgeSyncQueueDO::getLeaseToken, token, UUID_MAPPING)
                .set(KnowledgeSyncQueueDO::getLeaseUntil, until, "jdbcType=TIMESTAMP")
                .set(KnowledgeSyncQueueDO::getLastError, error, "jdbcType=SMALLINT")
                .setSql("updated_at = now()")
                .eq(KnowledgeSyncQueueDO::getId, id);
    }

    private KnowledgeQueueTarget target(KnowledgeSourceType type, long id, boolean purge) {
        KnowledgeProjections.Projection sourceProjection = projections.read(id);
        KnowledgeSyncAction syncAction = sourceProjection != null ? BUILD : purge ? PURGE : WITHDRAW;
        return new KnowledgeQueueTarget(type.code(), id, sourceProjection == null ? null : sourceProjection.hash(),
                syncAction.code(), Instant.now());
    }

    private boolean persist(KnowledgeSourceType type, KnowledgeQueueTarget target, boolean insertOnly) {
        if (knowledgeQueueMapper.register(target, insertOnly) == 0) {
            return false;
        }
        events.publishEvent(new KnowledgeSourceChanged(type, target.sourceId()));
        return true;
    }

    private boolean differs(KnowledgeSyncQueueDO row, KnowledgeQueueTarget target) {
        return row == null ? target.action() == BUILD.code()
                : row.getAction() != target.action() || !Arrays.equals(row.getProjectionHash(), target.projectionHash());
    }

    private boolean isPurge(KnowledgeSyncQueueDO row) {
        return row != null && row.getAction() == PURGE.code();
    }

    private boolean isCompletedPurge(KnowledgeSyncQueueDO row) {
        return isPurge(row) && row.getStatus() == COMPLETED.code();
    }

    private void removePurgedQueueRow(KnowledgeSourceType source, KnowledgeSyncQueueDO row) {
        knowledgeQueueMapper.deleteById(row.getId());
        events.publishEvent(new KnowledgeSourceChanged(source, row.getSourceId()));
    }

    private KnowledgeSyncQueueDO requireLease(long id, Lease lease) {
        KnowledgeSyncQueueDO leasedQueueRow = requireLease(id, lease.changeSeq(), lease.leaseToken());
        requireLeaseSource(leasedQueueRow, lease);
        return leasedQueueRow;
    }

    private void requireLeaseSource(KnowledgeSyncQueueDO row, Lease lease) {
        if (row == null || row.getSourceId() != lease.sourceId() || row.getSourceType() != lease.sourceType()) {
            throw new LeaseExpiredException();
        }
    }

    private KnowledgeSyncQueueDO requireLease(long id, long seq, UUID token) {
        return requireLease(knowledgeQueueMapper.lockLease(id), seq, token);
    }

    private KnowledgeSyncQueueDO requireLease(KnowledgeSyncQueueDO row, long seq, UUID token) {
        // 时间在获取行锁之后读取，避免等待期间过期的租约仍被接受。
        if (row == null || row.getStatus() != LEASED.code() || row.getChangeSeq() != seq
                || !Objects.equals(row.getLeaseToken(), token) || !row.getLeaseUntil().isAfter(Instant.now())) {
            throw new LeaseExpiredException();
        }
        return row;
    }

    private KnowledgeProjections.Projection readMatching(KnowledgeSyncQueueDO row) {
        if (row.getAction() != BUILD.code()) {
            return null;
        }
        KnowledgeProjections.Projection sourceProjection = projections.read(row.getSourceId());
        return sourceProjection != null && Arrays.equals(sourceProjection.hash(), row.getProjectionHash()) ? sourceProjection : null;
    }
}
