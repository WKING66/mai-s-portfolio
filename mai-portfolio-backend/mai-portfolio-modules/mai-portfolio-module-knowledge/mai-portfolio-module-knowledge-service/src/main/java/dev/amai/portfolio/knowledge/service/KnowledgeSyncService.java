package dev.amai.portfolio.knowledge.service;

import static dev.amai.portfolio.knowledge.api.KnowledgeSyncAction.*;
import static dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus.*;

import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.knowledge.api.KnowledgeBuildMode;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceChanged;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncError;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncRegistrar;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus;
import dev.amai.portfolio.knowledge.component.KnowledgeProjections;
import dev.amai.portfolio.knowledge.component.KnowledgeSchedule;
import dev.amai.portfolio.knowledge.entity.domain.KnowledgeSyncQueueDO;
import dev.amai.portfolio.knowledge.entity.model.KnowledgeQueueTarget;
import dev.amai.portfolio.knowledge.exception.KnowledgeEndpointException;
import dev.amai.portfolio.knowledge.mapper.KnowledgeQueueMapper;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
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
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * 编排知识源登记、任务领取、租约处理和队列修复。
 * 登记和修复先取得来源行锁；执行方领取、续租及回报时在短事务中持有队列行锁。
 */
@Service
public class KnowledgeSyncService implements KnowledgeSyncRegistrar {
    private static final int MAX_ATTEMPTS = 5;

    private static final int LEASE_SECONDS = 120;

    private static final String UUID_MAPPING = "jdbcType=OTHER,typeHandler=org.apache.ibatis.type.ObjectTypeHandler";

    /**
     * 单个已领取任务，包含执行方处理目标所需的租约及投影。
     *
     * @param queueId 队列行 ID
     * @param sourceType 知识源类型编码
     * @param sourceId 源记录 ID
     * @param changeSeq 本次领取对应的队列变更序号
     * @param action 同步动作编码
     * @param buildMode 调度模式编码
     * @param projectionHash 构建投影的十六进制指纹，清理任务为空
     * @param leaseToken 租约令牌
     * @param leaseUntil 租约到期时间
     * @param attemptCount 含本次领取的累计尝试次数
     * @param projection 构建所需字段，清理任务为空
     */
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

            @Schema(description = "调度模式编码")
            int buildMode,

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

    /**
     * 一次领取的批次结果。
     *
     * @param claims 本批取得租约的任务
     * @param nextDueAt 指定来源类型下一次可推进任务的时间，无候选任务时为空
     */
    @Schema(description = "一次领取的批次结果")
    public record Claims(
            @Schema(description = "本批取得租约的任务")
            List<Claim> claims,

            @Schema(description = "指定来源类型下一次可推进任务的时间，无候选任务时为空")
            Instant nextDueAt) {}

    /**
     * 指定租约对应的知识源投影。
     *
     * @param sourceType 知识源类型编码
     * @param sourceId 源记录 ID
     * @param changeSeq 租约对应的队列变更序号
     * @param projectionHash 构建投影的十六进制指纹，清理任务为空
     * @param projection 构建所需字段，撤回和清除任务为空
     */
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
     * 执行方续租或回报时提供的租约身份。
     *
     * @param sourceType 知识源类型编码
     * @param sourceId 源记录 ID
     * @param changeSeq 领取时的队列变更序号
     * @param leaseToken 领取时发放的令牌
     */
    public record Lease(
            int sourceType,

            long sourceId,

            long changeSeq,

            UUID leaseToken) {}

    /**
     * 执行失败后的状态和重试安排。
     *
     * @param status 终止或已安排重试
     * @param attemptCount 含本次执行的累计尝试次数
     * @param dueAt 下次重试时间，终止时为空
     */
    @Schema(description = "执行失败后的状态和重试安排")
    public record Failure(
            @Schema(description = "终止或已安排重试")
            String status,

            @Schema(description = "含本次执行的累计尝试次数")
            int attemptCount,

            @Schema(description = "下次重试时间，终止时为空")
            Instant dueAt) {}

    /**
     * 手动重试后等待领取的目标。
     *
     * @param changeSeq 重试对应的队列变更序号
     * @param status 待处理状态编码
     * @param dueAt 任务最早领取时间
     */
    @Schema(description = "手动重试后等待领取的目标")
    public record Retry(
            @Schema(description = "重试对应的队列变更序号")
            long changeSeq,

            @Schema(description = "待处理状态编码")
            int status,

            @Schema(description = "任务最早领取时间")
            Instant dueAt) {}

    /**
     * 补录扫描结果。
     *
     * @param scanned 扫描来源数
     * @param enqueued 已入队数，预演时为可入队数
     * @param skipped 已有任务、来源已消失或不可索引而跳过的来源数
     */
    @Schema(description = "补录扫描结果")
    public record Backfill(
            @Schema(description = "扫描来源数")
            int scanned,

            @Schema(description = "已入队数，预演时为可入队数")
            int enqueued,

            @Schema(description = "已有任务、来源已消失或不可索引而跳过的来源数")
            int skipped) {}

    /**
     * 对账扫描结果。
     *
     * @param checked 检查的来源数
     * @param mismatched 已发现且写回队列的目标差异数
     * @param repaired 已成功写回的目标数
     */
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

    private final TransactionTemplate transaction;

    /**
     * 创建知识同步服务，并配置补录和对账使用的逐来源事务。
     *
     * @param knowledgeQueueMapper 知识同步队列读写组件
     * @param projections 当前知识源投影读取组件
     * @param schedule 离峰窗口及重试时间计算组件
     * @param events 事务内知识源变更事件发布器
     * @param knowledgeSource 当前知识源的身份、枚举及行锁契约
     * @param transactionManager 管理来源行锁和队列写入的事务管理器
     */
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
    public void register(KnowledgeSourceType source, long id, KnowledgeBuildMode mode, boolean purge, boolean changed) {
        // 1. 读取当前队列记录并确定目标。源不可索引时，保留物理删除或彻底清除要求（PURGE），
        // 避免后续普通下架或失去索引资格时将彻底清除降级为撤回（WITHDRAW）。
        var current = knowledgeQueueMapper.lockSource(source.code(), id);
        var target = target(source, id, mode.code(), purge || isPurge(current));
        // 2. 从未入队且当前不可索引的源（如未授权文档或草稿）没有索引可撤回或清理。
        if (current == null && target.action() != BUILD.code()) {
            return;
        }
        // 3. 同类撤回或清除动作复用现有任务，避免递增 change_seq 导致重复清理向量。
        if (current != null && current.getAction() != BUILD.code() && target.action() == current.getAction()) {
            // 文档可能在清除任务完成之后才永久删除，此时可移除已完成的队列行。
            if (purge && isCompletedPurge(current) && knowledgeSource.access(id) == null) {
                removePurgedQueueRow(source, current);
                return;
            }
            // 源记录有变更时仍发布 KnowledgeSourceChanged，提交后使授权快照缓存失效，供下次读取时刷新。
            if (changed) {
                events.publishEvent(new KnowledgeSourceChanged(source, id));
            }
            return;
        }
        // 4. 源记录或同步目标有变更时，在同一事务中写入队列并发布变更事件。
        if (changed || differs(current, target)) {
            persist(source, target, false);
        }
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
        var now = Instant.now().truncatedTo(ChronoUnit.MICROS);
        for (var row : knowledgeQueueMapper.expired(now, sourceType)) {
            fail(row, now, KnowledgeSyncError.LEASE_TIMEOUT.code(), false, false);
        }
        // 2. 锁定到期目标，校验调度窗口和正式正文指纹后再发出租约。
        List<Claim> result = new ArrayList<>();
        Set<Long> seen = new HashSet<>();
        outer:
        while (result.size() < limit) {
            var batch = knowledgeQueueMapper.due(now, sourceType, limit - result.size());
            if (batch.isEmpty()) {
                break;
            }
            for (var row : batch) {
                if (!seen.add(row.getId())) {
                    break outer;
                }
                // 已过离峰窗口的任务保留原目标和尝试次数，下次窗口再领取。
                var due = schedule.due(now, row.getBuildMode());
                if (due.isAfter(now)) {
                    update(row.getId(), row.getStatus(), due, null, null, row.getAttemptCount(), row.getLastError());
                    continue;
                }
                var projection = readMatching(row);
                if (row.getAction() == BUILD.code() && projection == null) {
                    fail(row, now, KnowledgeSyncError.PROJECTION.code(), true, false);
                    continue;
                }
                var until = now.plusSeconds(LEASE_SECONDS);
                var token = UUID.randomUUID();
                int attempts = row.getAttemptCount() + 1;
                update(row.getId(), LEASED.code(), row.getDueAt(), token, until, attempts, row.getLastError());
                result.add(new Claim(row.getId(), row.getSourceType(), row.getSourceId(), row.getChangeSeq(), row.getAction(),
                        row.getBuildMode(), projection == null ? null : projection.hex(), token.toString(), until,
                        attempts, projection == null ? null : projection.fields()));
            }
        }
        // 3. 返回本次领取结果和下一次可能推进任务的时间。
        return new Claims(List.copyOf(result), nextDue(sourceType));
    }

    /**
     * 锁定队列行并读取与当前租约匹配的投影。
     * 构建来源已消失、失去资格或指纹变化时按旧租约处理。
     *
     * @param id 队列行 ID
     * @param seq 领取时的队列变更序号
     * @param token 领取时获得的租约令牌
     * @return 对应投影，撤回或清除时投影字段为空
     * @throws KnowledgeEndpointException 租约已过期、已被替换或投影不再匹配
     */
    @Transactional
    public ProjectionResponse projection(long id, long seq, UUID token) {
        // 1. 获取队列行锁并核对租约身份。
        var row = requireLease(id, seq, token);
        // 2. 构建必须读取与领取时指纹一致的正式投影，匹配失败时使本次读取失败。
        var projection = readMatching(row);
        if (row.getAction() == BUILD.code() && projection == null) {
            throw KnowledgeEndpointException.staleLease();
        }
        return new ProjectionResponse(row.getSourceType(), row.getSourceId(), row.getChangeSeq(),
                projection == null ? null : projection.hex(), projection == null ? null : projection.fields());
    }

    /**
     * 在同一事务内锁定并校验队列行，为执行方延长租约。
     *
     * @param id 队列行 ID
     * @param lease 当前执行方持有的租约身份
     * @return 新的租约到期时间
     * @throws KnowledgeEndpointException 租约已过期或已被替换
     */
    @Transactional
    public Instant renew(long id, Lease lease) {
        var row = requireLease(id, lease);
        var until = Instant.now().plusSeconds(LEASE_SECONDS);
        updateLeased(row, LEASED, row.getDueAt(), row.getLeaseToken(), until, row.getLastError());
        return until;
    }

    /**
     * 确认执行成功，支持仍保存在队列中的同一目标重复确认。
     * 永久删除的文档在彻底清除后移出队列，可恢复文档保留变更序号。
     *
     * @param id 队列行 ID
     * @param lease 执行完成的租约身份
     * @param chunkCount 执行方在向量库中应用的可选分块数
     * @return 当前目标此前已经完成时返回 true，本次首次完成时返回 false
     * @throws KnowledgeEndpointException 目标已变化、未完成的租约失效或分块数与动作不符
     */
    @Transactional
    public boolean complete(long id, Lease lease, Integer chunkCount) {
        // 1. 锁住队列行。已完成的同一目标只需要核对来源身份和序号，租约已随首次确认清除。
        var row = knowledgeQueueMapper.lockLease(id);
        requireLeaseSource(row, lease);
        boolean alreadyApplied = row.getStatus() == COMPLETED.code() && row.getChangeSeq() == lease.changeSeq();
        if (!alreadyApplied) {
            requireLease(row, lease.changeSeq(), lease.leaseToken());
        }
        // 2. Java 不执行分块，按动作校验执行方回报：构建产生分块，撤回和彻底清除不产生分块。
        if (chunkCount != null && (row.getAction() == BUILD.code() ? chunkCount <= 0 : chunkCount != 0)) {
            throw KnowledgeEndpointException.invalidChunkCount();
        }
        if (alreadyApplied) {
            return true;
        }
        // 3. 完成当前目标。队列行锁已取得，读取文档时不再反向请求文档行锁。
        updateLeased(row, COMPLETED, row.getDueAt(), null, null, null);
        if (isPurge(row) && knowledgeSource.access(row.getSourceId()) == null) {
            removePurgedQueueRow(knowledgeSource.sourceType(), row);
        }
        return false;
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
     * @throws KnowledgeEndpointException 租约已过期或已被替换
     */
    @Transactional
    public Failure fail(long id, Lease lease, int error, boolean permanent) {
        return fail(requireLease(id, lease), Instant.now(), error, permanent, true);
    }

    private Failure fail(KnowledgeSyncQueueDO row, Instant now, int error, boolean permanent, boolean workerReport) {
        // 永久失败、投影失效和尝试耗尽均需终止当前目标；其他失败按调度模式退避。
        boolean terminal = permanent || error == KnowledgeSyncError.PROJECTION.code()
                || row.getAttemptCount() >= MAX_ATTEMPTS;
        Instant due = terminal ? row.getDueAt() : schedule.retry(now, row.getAttemptCount(), row.getBuildMode());
        var status = terminal ? TERMINAL : RETRY;
        // 执行方回报要核对写入时的租约期限；回收流程处理的正是过期租约。
        if (workerReport) {
            updateLeased(row, status, due, null, null, error);
        } else {
            update(row.getId(), status.code(), due, null, null, row.getAttemptCount(), error);
        }
        return new Failure(terminal ? "terminal" : "retryScheduled", row.getAttemptCount(), terminal ? null : due);
    }

    private void updateLeased(KnowledgeSyncQueueDO row, KnowledgeSyncStatus status, Instant dueAt,
            UUID token, Instant until, Integer error) {
        // 拿锁到实际更新之间也可能过期，由 PostgreSQL 在写入时再校验租约期限。
        var update = queueUpdate(row.getId(), status.code(), dueAt, token, until, error)
                .eq(KnowledgeSyncQueueDO::getSourceType, row.getSourceType())
                .eq(KnowledgeSyncQueueDO::getSourceId, row.getSourceId())
                .eq(KnowledgeSyncQueueDO::getChangeSeq, row.getChangeSeq())
                .eq(KnowledgeSyncQueueDO::getLeaseToken, row.getLeaseToken())
                .eq(KnowledgeSyncQueueDO::getStatus, LEASED.code())
                .apply("lease_until > clock_timestamp()");
        if (knowledgeQueueMapper.update(update) != 1) {
            throw KnowledgeEndpointException.staleLease();
        }
    }

    /**
     * 按来源行、队列行的顺序在一个事务内取锁并安排手动重试。
     * 目标已变化时登记新序号；目标未变化时仅允许终止任务重排并重置尝试次数。
     *
     * @param id 源记录 ID
     * @return 重新进入待处理状态的序号及到期时间
     * @throws KnowledgeEndpointException 来源尚未入队，或目标未变且任务未终止
     */
    @Transactional
    public Retry retry(long id) {
        // 1. 与来源写入采用相同的锁顺序，避免并发重试读到不一致的目标。
        var type = knowledgeSource.sourceType();
        knowledgeSource.lock(id);
        var row = knowledgeQueueMapper.lockSource(type.code(), id);
        if (row == null) {
            throw KnowledgeEndpointException.sourceNotQueued();
        }
        // 2. 重新计算目标，来源已变化时用新序号替换旧任务。
        var target = target(type, id, row.getBuildMode(), isPurge(row));
        if (differs(row, target)) {
            persist(type, target, false);
            return new Retry(row.getChangeSeq() + 1, PENDING.code(), target.dueAt());
        }
        // 3. 同一目标只有终止后才可重试，重置尝试次数并保留序号。
        if (row.getStatus() != TERMINAL.code()) {
            throw KnowledgeEndpointException.sourceNotTerminal();
        }
        update(row.getId(), PENDING.code(), target.dueAt(), null, null, 0, null);
        return new Retry(row.getChangeSeq(), PENDING.code(), target.dueAt());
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
        // 1. 仅枚举所选类型的候选来源。
        var type = knowledgeSource.sourceType();
        if (sourceTypes != null && !sourceTypes.contains(type.code())) {
            return new Backfill(0, 0, 0);
        }
        var ids = knowledgeSource.sourceIds();
        int enqueued = 0;
        for (long id : ids) {
            // 2. 逐条在来源锁内检查资格，正常补录仅插入缺失任务。
            if (Boolean.TRUE.equals(transaction.execute(status -> {
                if (!knowledgeSource.lock(id) || bySource(type.code(), id) != null) {
                    return false;
                }
                var target = target(type, id, KnowledgeBuildMode.IMMEDIATE.code(), false);
                return target.action() == BUILD.code() && (dryRun || persist(type, target, true));
            }))) {
                enqueued++;
            }
        }
        return new Backfill(ids.size(), enqueued, ids.size() - enqueued);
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
        // 1. 只核对所选类型。全量对账包含队列中的旧来源，以发现已删除的记录。
        var type = knowledgeSource.sourceType();
        if (sourceTypes != null && !sourceTypes.contains(type.code())) {
            return new Reconcile(0, 0, 0);
        }
        var ids = new TreeSet<Long>();
        if (requestedIds == null) {
            ids.addAll(knowledgeSource.sourceIds());
            knowledgeQueueMapper.selectList(Wrappers.<KnowledgeSyncQueueDO>lambdaQuery()
                    .select(KnowledgeSyncQueueDO::getSourceId)
                    .eq(KnowledgeSyncQueueDO::getSourceType, type.code()))
                    .stream()
                    .map(KnowledgeSyncQueueDO::getSourceId)
                    .forEach(ids::add);
        } else {
            ids.addAll(requestedIds);
        }

        int repaired = 0;
        for (long id : ids) {
            // 2. 按来源行、队列行取锁后计算目标，仅在目标不一致时写入。
            if (Boolean.TRUE.equals(transaction.execute(status -> {
                boolean exists = knowledgeSource.lock(id);
                var row = knowledgeQueueMapper.lockSource(type.code(), id);
                if (!exists && isCompletedPurge(row)) {
                    removePurgedQueueRow(type, row);
                    return true;
                }
                int mode = row == null ? KnowledgeBuildMode.IMMEDIATE.code() : row.getBuildMode();
                var target = target(type, id, mode, isPurge(row) || !exists);
                return differs(row, target) && persist(type, target, false);
            }))) {
                repaired++;
            }
        }
        return new Reconcile(ids.size(), repaired, repaired);
    }

    private KnowledgeSyncQueueDO bySource(int type, long id) {
        return knowledgeQueueMapper.selectOne(Wrappers.<KnowledgeSyncQueueDO>lambdaQuery()
                .eq(KnowledgeSyncQueueDO::getSourceType, type)
                .eq(KnowledgeSyncQueueDO::getSourceId, id));
    }

    private Instant nextDue(int sourceType) {
        // 同一查询同时考虑待领任务和未回收租约，两个候选时间使用同一个语句快照。
        var query = Wrappers.<KnowledgeSyncQueueDO>query()
                .select("MIN(CASE WHEN status = " + LEASED.code() + " THEN lease_until ELSE due_at END) AS due_at")
                .lambda()
                .in(KnowledgeSyncQueueDO::getStatus, PENDING.code(), LEASED.code(), RETRY.code())
                .eq(KnowledgeSyncQueueDO::getSourceType, sourceType);
        var row = knowledgeQueueMapper.selectOne(query);
        return row == null ? null : row.getDueAt();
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

    private KnowledgeQueueTarget target(KnowledgeSourceType type, long id, int mode, boolean purge) {
        var projection = projections.read(id);
        var action = projection != null ? BUILD : purge ? PURGE : WITHDRAW;
        int buildMode = action == BUILD ? mode : KnowledgeBuildMode.IMMEDIATE.code();
        return new KnowledgeQueueTarget(type.code(), id, projection == null ? null : projection.hash(),
                action.code(), buildMode, schedule.due(Instant.now(), buildMode));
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
        var row = requireLease(id, lease.changeSeq(), lease.leaseToken());
        requireLeaseSource(row, lease);
        return row;
    }

    private void requireLeaseSource(KnowledgeSyncQueueDO row, Lease lease) {
        if (row == null || row.getSourceId() != lease.sourceId() || row.getSourceType() != lease.sourceType()) {
            throw KnowledgeEndpointException.staleLease();
        }
    }

    private KnowledgeSyncQueueDO requireLease(long id, long seq, UUID token) {
        return requireLease(knowledgeQueueMapper.lockLease(id), seq, token);
    }

    private KnowledgeSyncQueueDO requireLease(KnowledgeSyncQueueDO row, long seq, UUID token) {
        // 时间在获取行锁之后读取，避免等待期间过期的租约仍被接受。
        if (row == null || row.getStatus() != LEASED.code() || row.getChangeSeq() != seq
                || !Objects.equals(row.getLeaseToken(), token) || !row.getLeaseUntil().isAfter(Instant.now())) {
            throw KnowledgeEndpointException.staleLease();
        }
        return row;
    }

    private KnowledgeProjections.Projection readMatching(KnowledgeSyncQueueDO row) {
        if (row.getAction() != BUILD.code()) {
            return null;
        }
        var projection = projections.read(row.getSourceId());
        return projection != null && Arrays.equals(projection.hash(), row.getProjectionHash()) ? projection : null;
    }
}
