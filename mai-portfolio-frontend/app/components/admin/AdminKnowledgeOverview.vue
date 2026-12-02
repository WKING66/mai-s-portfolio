<script setup lang="ts">
import { computed } from 'vue'
import type {
  KnowledgeDashboard,
  KnowledgeFailedCleanup,
  KnowledgeFailedCleanupPage,
  KnowledgeSpaceConfiguration,
  KnowledgeStoredSpace,
} from '../../api/knowledgeAdmin'
import type {
  KnowledgeSyncActionKind,
  KnowledgeSyncActionSummary,
} from '../../composables/useAdminKnowledge'
import {
  areVectorSpacesAligned,
  formatKnowledgeTimestamp,
  KNOWLEDGE_CLEANUP_ACTION_META,
  KNOWLEDGE_FAILURE_REASON_LABELS,
  KNOWLEDGE_QUEUE_STATUS_ORDER,
  resolveVectorStatusPresentation,
  shortVectorFingerprint,
} from '../../utils/knowledge/presentation'

/**
 * 知识索引总览屏（第一屏）：展示文档计数、真实同步队列、已终止清理任务重试与只读向量空间状态。
 * 向量空间严格按只读契约渲染，不伪造未开放的重建进度条或切换按钮。
 */
const props = defineProps<{
  dashboard: KnowledgeDashboard | null
  pending: boolean
  error: string
  vectorRefreshing: boolean
  vectorError: string
  failedCleanupsPage: KnowledgeFailedCleanupPage | null
  failedCleanupsPending: boolean
  failedCleanupsError: string
  retryingCleanupIds: number[]
  syncPending: KnowledgeSyncActionKind | null
  lastSyncResult: KnowledgeSyncActionSummary | null
  runReconcile: (dryRun: boolean) => Promise<boolean>
  runBackfill: (dryRun: boolean) => Promise<boolean>
}>()

const emit = defineEmits<{
  retryOverview: []
  refreshVectorSpace: []
  refreshFailedCleanups: []
  failedCleanupsPageChange: [page: number]
  retryFailedCleanup: [item: KnowledgeFailedCleanup]
  dismissSyncResult: []
  jumpToList: []
}>()

const vectors = computed(() => props.dashboard?.vectors ?? null)

const spacesAligned = computed(() => areVectorSpacesAligned(vectors.value))

const vectorStatusMeta = computed(() => resolveVectorStatusPresentation(vectors.value))

const configuredBadge = computed(() => {
  const current = vectors.value
  if (!current || !current.configuredSpace) {
    return { label: '未配置', color: 'neutral' as const }
  }
  if (spacesAligned.value) {
    return { label: '与活动空间一致', color: 'success' as const }
  }
  if (current.status === 'CONFIGURATION_CHANGED') {
    return { label: '配置已变更', color: 'warning' as const }
  }
  if (current.status === 'AVAILABLE') {
    return { label: '备用空间承接中', color: 'info' as const }
  }
  return { label: '当前首选', color: 'info' as const }
})

const showFailedCleanupsPanel = computed(() => {
  if (props.failedCleanupsError) {
    return true
  }
  if ((props.failedCleanupsPage?.total ?? 0) > 0) {
    return true
  }
  return props.failedCleanupsPending && (props.dashboard?.queueCounts.TERMINAL ?? 0) > 0
})

const failedCleanupsTotalPages = computed(() => {
  const current = props.failedCleanupsPage
  if (!current || current.size <= 0) {
    return 1
  }
  return Math.max(1, Math.ceil(current.total / current.size))
})

function isRetryingCleanup(sourceId: number): boolean {
  return props.retryingCleanupIds.includes(sourceId)
}

function spaceMetaRows(
  space: KnowledgeSpaceConfiguration,
): { label: string; value: string; title?: string }[] {
  return [
    { label: '向量模型', value: space.modelKey },
    { label: '向量维度', value: `${space.dimensions} 维` },
    { label: '切分版本', value: space.preprocessVersion },
    {
      label: '空间标识',
      value: shortVectorFingerprint(space.fingerprint),
      title: space.fingerprint,
    },
  ]
}

function storedSpaceTags(space: KnowledgeStoredSpace): string[] {
  const tags: string[] = []
  if (vectors.value?.activeSpace?.fingerprint === space.fingerprint) {
    tags.push('当前活动')
  }
  if (vectors.value?.configuredSpace?.fingerprint === space.fingerprint) {
    tags.push('首选配置')
  }
  return tags
}

function queueCountFor(key: (typeof KNOWLEDGE_QUEUE_STATUS_ORDER)[number]['key']): number {
  return props.dashboard?.queueCounts[key] ?? 0
}
</script>

<template>
  <section class="flex h-full min-h-0 flex-col gap-3" aria-label="知识索引总览">
    <div class="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
      <UAlert
        v-if="error"
        color="error"
        variant="subtle"
        title="知识索引总览读取失败"
        :description="error"
      >
        <template #actions>
          <UButton
            color="error"
            variant="outline"
            size="xs"
            icon="i-lucide-refresh-cw"
            @click="emit('retryOverview')"
          >
            重新读取
          </UButton>
        </template>
      </UAlert>

      <!-- 核心统计指标 -->
      <UCard :ui="{ body: 'p-4 sm:p-4' }">
        <div
          v-if="pending && !dashboard"
          class="grid grid-cols-2 gap-3 lg:grid-cols-4"
          role="status"
          aria-label="正在读取总览统计"
        >
          <USkeleton v-for="idx in 4" :key="idx" class="h-20 w-full rounded-lg" />
        </div>
        <div v-else class="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div class="rounded-lg border border-default bg-elevated/50 px-3.5 py-3">
            <p class="text-xs text-muted">站内文档总数</p>
            <p class="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-highlighted">
              {{ dashboard?.documents.totalDocuments ?? '—' }}
            </p>
            <p class="mt-0.5 text-xs text-muted">纳入统一文档管理</p>
          </div>

          <div class="rounded-lg border border-default bg-elevated/50 px-3.5 py-3">
            <p class="text-xs text-muted">已同步索引</p>
            <p class="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-highlighted">
              {{ dashboard?.documents.syncedDocuments ?? '—' }}
            </p>
            <p class="mt-0.5 text-xs text-muted">允许索引且已收到构建回执</p>
          </div>

          <div class="rounded-lg border border-default bg-elevated/50 px-3.5 py-3">
            <p class="text-xs text-muted">线上可检索篇数</p>
            <p class="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-highlighted">
              {{ vectors !== null ? vectors.retrievableDocuments : '暂不可用' }}
            </p>
            <p class="mt-0.5 text-xs text-muted">
              {{ vectors !== null ? '经当前版本与授权复核' : 'AI 向量服务当前未响应' }}
            </p>
          </div>

          <div class="rounded-lg border border-default bg-elevated/50 px-3.5 py-3">
            <p class="text-xs text-muted">禁止进入 AI</p>
            <p class="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-highlighted">
              {{ dashboard?.documents.prohibitedDocuments ?? '—' }}
            </p>
            <p class="mt-0.5 text-xs text-muted">L3 隔离或关闭检索开关</p>
          </div>
        </div>
      </UCard>

      <!-- 索引同步队列、失败清理重试与对账/补录 -->
      <UCard :ui="{ body: 'space-y-3 p-4 sm:p-4' }">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="space-y-2">
            <h2 class="text-sm font-semibold text-highlighted">索引同步队列</h2>
            <div class="flex flex-wrap items-center gap-2">
              <UBadge
                v-for="item in KNOWLEDGE_QUEUE_STATUS_ORDER"
                :key="item.key"
                :color="item.color"
                variant="subtle"
                class="tabular-nums"
              >
                {{ item.label }} {{ queueCountFor(item.key) }}
              </UBadge>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UButton
              color="neutral"
              variant="outline"
              size="sm"
              icon="i-lucide-clipboard-check"
              :loading="syncPending === 'reconcile-dry'"
              :disabled="syncPending !== null"
              @click="runReconcile(true)"
            >
              对账预演
            </UButton>
            <UiConfirmAction
              label="执行对账"
              title="执行一致性对账修复？"
              description="将扫描站内文档与同步队列目标的差异，并为不一致的条目登记修复任务。"
              :pending="syncPending !== null"
              :action="() => runReconcile(false)"
            />
            <UButton
              color="primary"
              variant="soft"
              size="sm"
              icon="i-lucide-play"
              :loading="syncPending === 'backfill-dry'"
              :disabled="syncPending !== null"
              @click="runBackfill(true)"
            >
              补录预演
            </UButton>
            <UiConfirmAction
              label="执行补录"
              title="执行缺漏文档补录？"
              description="将扫描尚未登记索引同步任务的文档，并为符合条件的文档自动入队。"
              :pending="syncPending !== null"
              :action="() => runBackfill(false)"
            />
          </div>
        </div>

        <div
          v-if="lastSyncResult"
          role="status"
          aria-live="polite"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-primary/40 bg-primary/5 px-3.5 py-2.5 text-xs"
        >
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <UBadge
                :color="lastSyncResult.dryRun ? 'info' : 'success'"
                variant="subtle"
                size="sm"
              >
                {{ lastSyncResult.dryRun ? '预演结果（未写入队列）' : '已执行' }}
              </UBadge>
              <span class="font-medium text-highlighted">
                {{ lastSyncResult.kind === 'reconcile' ? '一致性对账统计' : '缺漏补录统计' }}
              </span>
              <span class="text-muted">
                完成于 {{ formatKnowledgeTimestamp(lastSyncResult.completedAt) }}
              </span>
            </div>
            <p v-if="lastSyncResult.kind === 'reconcile'" class="tabular-nums text-muted">
              已检查
              <strong class="text-highlighted">{{ lastSyncResult.result.checked }}</strong>
              篇 · 发现差异
              <strong class="text-highlighted">{{ lastSyncResult.result.mismatched }}</strong>
              篇 · 本次修复
              <strong class="text-highlighted">{{ lastSyncResult.result.repaired }}</strong>
              篇
            </p>
            <p v-else class="tabular-nums text-muted">
              已扫描
              <strong class="text-highlighted">{{ lastSyncResult.result.scanned }}</strong>
              篇 · {{ lastSyncResult.dryRun ? '预计可补录' : '已入队' }}
              <strong class="text-highlighted">{{ lastSyncResult.result.enqueued }}</strong>
              篇 · 已跳过
              <strong class="text-highlighted">{{ lastSyncResult.result.skipped }}</strong>
              篇
            </p>
          </div>

          <div class="flex items-center gap-2">
            <UiConfirmAction
              v-if="
                lastSyncResult.dryRun &&
                lastSyncResult.kind === 'reconcile' &&
                lastSyncResult.result.mismatched > 0
              "
              label="立即执行修复"
              title="按预演范围执行对账修复？"
              description="本次将把差异文档写入同步队列以恢复一致。"
              :pending="syncPending !== null"
              :action="() => runReconcile(false)"
            />
            <UiConfirmAction
              v-if="
                lastSyncResult.dryRun &&
                lastSyncResult.kind === 'backfill' &&
                lastSyncResult.result.enqueued > 0
              "
              label="立即执行补录"
              title="按预演范围执行补录？"
              description="本次将为可补录的文档正式登记同步任务。"
              :pending="syncPending !== null"
              :action="() => runBackfill(false)"
            />
            <UButton
              color="neutral"
              variant="ghost"
              size="xs"
              icon="i-lucide-x"
              aria-label="收起操作结果"
              @click="emit('dismissSyncResult')"
            />
          </div>
        </div>

        <!-- 失败清理任务区（含文档已永久删除的残留清理任务） -->
        <div
          v-if="showFailedCleanupsPanel"
          class="space-y-2.5 rounded-lg border border-error/35 bg-error/5 p-3.5"
          aria-label="待处理失败清理任务"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-xs font-semibold text-highlighted">失败的清理任务</span>
              <UBadge color="error" variant="subtle" size="sm" class="tabular-nums">
                共 {{ failedCleanupsPage?.total ?? 0 }} 条
              </UBadge>
              <span class="text-xs text-muted">
                包含已永久删除文档的彻底清理任务，可在此直接重新排队
              </span>
            </div>
            <UButton
              color="neutral"
              variant="outline"
              size="xs"
              icon="i-lucide-refresh-cw"
              :loading="failedCleanupsPending"
              :disabled="failedCleanupsPending"
              @click="emit('refreshFailedCleanups')"
            >
              刷新清理项
            </UButton>
          </div>

          <UAlert
            v-if="failedCleanupsError"
            color="error"
            variant="subtle"
            title="失败清理任务读取失败"
            :description="failedCleanupsError"
          />

          <div
            v-else-if="failedCleanupsPending && !failedCleanupsPage"
            class="space-y-2"
            role="status"
            aria-label="正在读取失败清理任务"
          >
            <USkeleton v-for="idx in 2" :key="idx" class="h-12 w-full rounded-md" />
          </div>

          <ul v-else-if="failedCleanupsPage?.items.length" class="space-y-2">
            <li
              v-for="item in failedCleanupsPage.items"
              :key="item.sourceId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-default bg-default px-3 py-2 text-xs"
            >
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-semibold text-highlighted tabular-nums">
                    文档 #{{ item.sourceId }}
                  </span>
                  <UBadge
                    :color="KNOWLEDGE_CLEANUP_ACTION_META[item.action].color"
                    variant="subtle"
                    size="sm"
                  >
                    {{ KNOWLEDGE_CLEANUP_ACTION_META[item.action].label }}
                  </UBadge>
                  <UBadge
                    :color="item.sourceDeleted ? 'error' : 'neutral'"
                    variant="outline"
                    size="sm"
                  >
                    {{ item.sourceDeleted ? '源文档已永久删除' : '源文档仍在库' }}
                  </UBadge>
                </div>
                <p class="text-muted">
                  {{
                    item.failureReason
                      ? KNOWLEDGE_FAILURE_REASON_LABELS[item.failureReason]
                      : '清理任务已终止，可点击重试重新排队'
                  }}
                </p>
                <p class="text-[11px] text-muted tabular-nums">
                  累计尝试 {{ item.attemptCount }} 次 · 更新于
                  {{ formatKnowledgeTimestamp(item.updatedAt) }}
                </p>
              </div>
              <UButton
                color="warning"
                variant="soft"
                size="xs"
                icon="i-lucide-rotate-cw"
                :loading="isRetryingCleanup(item.sourceId)"
                :disabled="failedCleanupsPending || isRetryingCleanup(item.sourceId)"
                @click="emit('retryFailedCleanup', item)"
              >
                重试清理
              </UButton>
            </li>
          </ul>

          <div
            v-if="
              failedCleanupsPage && (failedCleanupsTotalPages > 1 || failedCleanupsPage.page > 1)
            "
            class="flex items-center justify-end gap-2 text-xs text-muted tabular-nums"
          >
            <UButton
              color="neutral"
              variant="outline"
              size="xs"
              :disabled="failedCleanupsPending || failedCleanupsPage.page <= 1"
              @click="emit('failedCleanupsPageChange', failedCleanupsPage.page - 1)"
            >
              上一页
            </UButton>
            <span>{{ failedCleanupsPage.page }} / {{ failedCleanupsTotalPages }}</span>
            <UButton
              color="neutral"
              variant="outline"
              size="xs"
              :disabled="
                failedCleanupsPending || failedCleanupsPage.page >= failedCleanupsTotalPages
              "
              @click="emit('failedCleanupsPageChange', failedCleanupsPage.page + 1)"
            >
              下一页
            </UButton>
          </div>
        </div>
      </UCard>

      <!-- 向量空间只读状态 -->
      <UCard :ui="{ body: 'space-y-3 p-4 sm:p-4' }">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-sm font-semibold text-highlighted">向量空间状态</h2>
              <UBadge :color="vectorStatusMeta.color" variant="subtle">
                {{ vectorStatusMeta.label }}
              </UBadge>
              <UBadge v-if="vectors !== null" color="neutral" variant="outline">
                {{ vectors.ragEnabled ? '站内检索已开启' : '站内检索已关闭' }}
              </UBadge>
            </div>
            <p class="mt-1 text-xs text-muted">{{ vectorStatusMeta.description }}</p>
          </div>
          <UButton
            color="neutral"
            variant="outline"
            size="xs"
            icon="i-lucide-refresh-cw"
            :loading="vectorRefreshing"
            :disabled="vectorRefreshing"
            @click="emit('refreshVectorSpace')"
          >
            刷新向量状态
          </UButton>
        </div>

        <UAlert
          v-if="vectors === null"
          color="warning"
          variant="subtle"
          title="暂时无法读取向量空间状态"
          :description="
            vectorError ||
            'AI 服务当前不可用或未就绪。上方文档与同步队列计数仍正常展示，可稍后点击刷新重试。'
          "
        />

        <template v-else>
          <div class="grid gap-3 md:grid-cols-2">
            <div class="rounded-lg border border-default bg-elevated/50 p-3.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-semibold text-highlighted">当前线上活动空间</span>
                <UBadge
                  :color="vectors.activeSpace ? 'success' : 'neutral'"
                  variant="subtle"
                  size="sm"
                >
                  {{
                    vectors.activeSpace
                      ? `当前可用 · ${vectors.retrievableDocuments} 篇可检索`
                      : '暂无活动空间'
                  }}
                </UBadge>
              </div>
              <dl
                v-if="vectors.activeSpace"
                class="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs"
              >
                <div
                  v-for="row in spaceMetaRows(vectors.activeSpace)"
                  :key="row.label"
                  class="min-w-0"
                >
                  <dt class="text-muted">{{ row.label }}</dt>
                  <dd class="truncate font-medium text-highlighted" :title="row.title || row.value">
                    {{ row.value }}
                  </dd>
                </div>
              </dl>
              <p v-else class="mt-2.5 text-xs text-muted">
                当前尚无满足检索条件且已有入库数据的线上向量空间。
              </p>
            </div>

            <div
              class="rounded-lg border p-3.5"
              :class="
                vectors.status === 'CONFIGURATION_CHANGED'
                  ? 'border-warning/60 bg-warning/5'
                  : 'border-default bg-elevated/50'
              "
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-semibold text-highlighted">当前首选配置空间</span>
                <UBadge :color="configuredBadge.color" variant="subtle" size="sm">
                  {{ configuredBadge.label }}
                </UBadge>
              </div>
              <dl
                v-if="vectors.configuredSpace"
                class="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs"
              >
                <div
                  v-for="row in spaceMetaRows(vectors.configuredSpace)"
                  :key="row.label"
                  class="min-w-0"
                >
                  <dt class="text-muted">{{ row.label }}</dt>
                  <dd class="truncate font-medium text-highlighted" :title="row.title || row.value">
                    {{ row.value }}
                  </dd>
                </div>
              </dl>
              <p v-else class="mt-2.5 text-xs text-muted">
                当前尚未配置首选向量模型，请先在「数字人配置」中设置向量模型执行链。
              </p>
            </div>
          </div>

          <div class="rounded-lg border border-default bg-elevated/35 px-3.5 py-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-medium text-highlighted">本地已入库空间</span>
              <span class="text-xs text-muted"> 按活跃记录统计，可能包含待撤回或旧版本水位 </span>
            </div>
            <div v-if="vectors.storedSpaces.length" class="mt-2 flex flex-wrap gap-2">
              <div
                v-for="space in vectors.storedSpaces"
                :key="space.fingerprint"
                :title="space.fingerprint"
                class="inline-flex items-center gap-2 rounded-md border border-default bg-default px-2.5 py-1.5 text-xs"
              >
                <span class="font-medium text-highlighted">
                  空间 {{ shortVectorFingerprint(space.fingerprint) }}
                </span>
                <span class="tabular-nums text-muted">{{ space.documents }} 篇</span>
                <UBadge
                  v-for="tag in storedSpaceTags(space)"
                  :key="tag"
                  :color="tag === '当前活动' ? 'success' : 'info'"
                  variant="subtle"
                  size="sm"
                >
                  {{ tag }}
                </UBadge>
              </div>
            </div>
            <p v-else class="mt-2 text-xs text-muted">本地尚未记录已入库的向量空间。</p>
          </div>

          <UAlert
            v-if="vectors.status === 'CONFIGURATION_CHANGED'"
            color="warning"
            variant="subtle"
            icon="i-lucide-info"
            title="首选向量配置已变更（当前为只读状态提示）"
            description="新配置目标尚无对应向量索引。当前版本仅提供只读空间观测，不直接发起在线重建或切换；在后续开放重建流程前，线上问答将优先继续使用仍在候选链中的已有空间。"
          />
        </template>
      </UCard>
    </div>

    <button
      type="button"
      class="flex shrink-0 items-center justify-center gap-2 rounded-xl border border-dashed border-default bg-default px-4 py-2.5 text-xs font-medium text-muted transition-colors hover:border-primary hover:bg-elevated/60 hover:text-highlighted"
      @click="emit('jumpToList')"
    >
      <span>向下滚动查看文档索引管理列表</span>
      <UIcon name="i-lucide-arrow-down" class="size-3.5" />
    </button>
  </section>
</template>
