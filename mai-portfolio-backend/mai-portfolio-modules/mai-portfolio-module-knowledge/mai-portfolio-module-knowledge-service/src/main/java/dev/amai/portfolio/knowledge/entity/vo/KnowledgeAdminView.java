package dev.amai.portfolio.knowledge.entity.vo;

import dev.amai.portfolio.document.enums.DocumentPublishStatus;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.api.KnowledgeBuildMode;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncAction;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncError;
import dev.amai.portfolio.knowledge.api.KnowledgeSyncStatus;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/** 管理端索引投影，仅包含筛选、展示和维护操作所需的字段。 */
public final class KnowledgeAdminView {
    private KnowledgeAdminView() {}

    /** 当前索引目标的展示状态，失败与调度状态均来自同步队列。 */
    public enum IndexStatus {
        DISABLED, NOT_QUEUED, PENDING, DEFERRED, SYNCING, RETRYING, SYNCED, FAILED
    }

    /**
     * 文档摘要与队列状态。内容阶段独立于发布状态，已下架的文档仍可保有正式正文。
     * 没有博客渠道、已登记任务或最近错误时，对应字段为空。
     *
     * @param hasDraft 是否存在工作草稿
     * @param hasPublished 是否存在正式正文
     */
    public record DocumentIndex(
            long id,

            Long blogId,

            String title,

            String summary,

            DocumentPublishStatus status,

            boolean hasDraft,

            boolean hasPublished,

            long revision,

            String slug,

            DocumentVisibilityLevel visibilityLevel,

            boolean aiIndexEnabled,

            KnowledgeBuildMode indexBuildMode,

            IndexStatus indexStatus,

            KnowledgeSyncError failureReason,

            Instant updatedAt) {}

    /** 某个真实任务状态下的队列行数，包含构建及清理动作。 */
    public record QueueCount(
            KnowledgeSyncStatus status,

            long count) {}

    /** 已终止的撤回或彻底清理任务。即使文档已永久删除，sourceId 仍可用于重试。 */
    public record FailedCleanup(
            long sourceId,

            KnowledgeSourceType sourceType,

            KnowledgeSyncAction action,

            boolean sourceDeleted,

            KnowledgeSyncError failureReason,

            int attemptCount,

            Instant updatedAt) {}

    /** Java 文档及队列快照。syncedDocuments 为当前资格有效且已收到构建回执的篇数。 */
    public record DocumentCounts(
            long totalDocuments,

            long syncedDocuments,

            long prohibitedDocuments) {}

    /** Java 与 AI Server 的管理视图，AI 服务不可用时 vectors 为空。 */
    public record Dashboard(
            DocumentCounts documents,

            Map<KnowledgeSyncStatus, Long> queueCounts,

            VectorOverview vectors) {}

    /** 向量状态反映当前路由与已入库空间是否匹配。 */
    public enum VectorStatus {
        DISABLED, NO_CONFIGURATION, INVALID_CONFIGURATION, MODEL_UNAVAILABLE, EMPTY, AVAILABLE, CONFIGURATION_CHANGED
    }

    /** AI Server 当前可用和配置目标的空间信息，篇数只统计真实入库或通过复核的文档。 */
    public record VectorOverview(
            boolean ragEnabled,

            VectorStatus status,

            SpaceConfiguration configuredSpace,

            SpaceConfiguration activeSpace,

            List<StoredSpace> storedSpaces,

            long retrievableDocuments) {}

    /** 可对比的向量空间配置摘要，fingerprint 是十六进制 SHA-256。 */
    public record SpaceConfiguration(
            String fingerprint,

            long modelId,

            long modelRevision,

            String modelKey,

            int dimensions,

            String preprocessVersion) {}

    /** 仍活跃的本地文档数，可能包含等待源站同步的旧水位。 */
    public record StoredSpace(
            String fingerprint,

            long documents) {}
}
