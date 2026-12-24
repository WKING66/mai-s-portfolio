<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { useRoute } from '#app'
import { useAdminKnowledge } from '../../composables/useAdminKnowledge'
import {
  claimKnowledgeListInitialLoadHandled,
  shouldAlignKnowledgeListOnHashChange,
  shouldAlignKnowledgeListOnMount,
} from '../../utils/knowledge/listHashAlignment'
import { SCROLL_SNAPSHOT_KEY } from '../../utils/site/scrollPosition'

const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 4
const PROGRAMMATIC_SCROLL_WINDOW_MS = 120
const SCROLL_INTENT_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
])

/**
 * 知识与索引工作台：采用页面级单层自然滚动，
 * 将知识索引总览、博客导入/属性编辑和文档生命周期列表统一在同一工作流内，
 * 并保留从编辑器返回 `#knowledge-list` 时的键盘标题聚焦与异步高度重对齐。
 */
const route = useRoute()

const {
  dashboard,
  overviewPending,
  overviewError,
  vectorRefreshing,
  vectorError,
  failedCleanupsPage,
  failedCleanupsPending,
  failedCleanupsError,
  retryingCleanupIds,
  documentsPage,
  listPending,
  listError,
  pageSize,
  keyword,
  publishStatusFilter,
  visibilityFilter,
  indexStatusFilter,
  updatingVisibilityIds,
  retryingDocumentIds,
  mutatingBlogIds,
  syncPending,
  lastSyncResult,
  loadOverview,
  refreshVectorSpace,
  loadFailedCleanups,
  loadDocuments,
  refreshAll,
  search,
  clearFilters,
  changeSize,
  updateVisibility,
  retryDocument,
  retryFailedCleanup,
  runReconcile,
  runBackfill,
  transitionBlog,
  removeBlog,
  dismissSyncResult,
} = useAdminKnowledge()

const listSection = useTemplateRef<HTMLElement>('listSection')

const importOpen = ref(false)
const importing = ref(false)
const propertiesBlogId = ref<number | null>(null)

let pendingListRealignment = false
let expectedAlignedScrollY: number | null = null
let inProgrammaticScroll = false
let programmaticScrollTargetY: number | null = null
let programmaticScrollTimer: ReturnType<typeof setTimeout> | undefined
let listenersAttached = false
let disposed = false

function readNavigationType(): string | undefined {
  const entries = window.performance?.getEntriesByType?.('navigation')
  const firstEntry = entries?.[0] as PerformanceNavigationTiming | undefined
  return firstEntry?.type
}

function readSavedScrollSnapshot(): string | null {
  try {
    return window.sessionStorage.getItem(SCROLL_SNAPSHOT_KEY)
  } catch {
    return null
  }
}

function clearProgrammaticScroll() {
  programmaticScrollTargetY = null
  if (programmaticScrollTimer !== undefined) {
    clearTimeout(programmaticScrollTimer)
    programmaticScrollTimer = undefined
  }
}

function markProgrammaticScroll(targetY: number) {
  clearProgrammaticScroll()
  programmaticScrollTargetY = targetY
  programmaticScrollTimer = setTimeout(() => {
    clearProgrammaticScroll()
  }, PROGRAMMATIC_SCROLL_WINDOW_MS)
}

function isMatchingProgrammaticScroll(currentScrollY: number): boolean {
  if (inProgrammaticScroll) {
    return true
  }
  return (
    programmaticScrollTargetY !== null &&
    Math.abs(currentScrollY - programmaticScrollTargetY) <= PROGRAMMATIC_SCROLL_TOLERANCE_PX
  )
}

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false
  }
  const element = target as { tagName?: unknown; isContentEditable?: unknown }
  if (element.isContentEditable === true) {
    return true
  }
  const tagName = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : ''
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT'
}

function detachRealignmentListeners() {
  if (!listenersAttached || typeof window === 'undefined') {
    return
  }
  listenersAttached = false
  window.removeEventListener('scroll', handlePendingScroll)
  window.removeEventListener('wheel', cancelPendingRealignment)
  window.removeEventListener('touchstart', cancelPendingRealignment)
  window.removeEventListener('touchmove', cancelPendingRealignment)
  window.removeEventListener('keydown', handlePendingKeyDown)
}

function cancelPendingRealignment() {
  pendingListRealignment = false
  expectedAlignedScrollY = null
  clearProgrammaticScroll()
  detachRealignmentListeners()
}

function handlePendingScroll() {
  if (pendingListRealignment && !isMatchingProgrammaticScroll(window.scrollY)) {
    cancelPendingRealignment()
  }
}

function handlePendingKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || isTextInputTarget(event.target)) {
    return
  }
  if (
    !isPageJump(event) &&
    (event.ctrlKey || event.metaKey || !SCROLL_INTENT_KEYS.has(event.key))
  ) {
    return
  }
  cancelPendingRealignment()
}

function isPageJump(event: KeyboardEvent) {
  if (event.ctrlKey === event.metaKey) {
    return false
  }
  return event.ctrlKey
    ? event.key === 'Home' || event.key === 'End'
    : event.key === 'ArrowUp' || event.key === 'ArrowDown'
}

function attachRealignmentListeners() {
  if (listenersAttached || typeof window === 'undefined') {
    return
  }
  listenersAttached = true
  window.addEventListener('scroll', handlePendingScroll, { passive: true })
  window.addEventListener('wheel', cancelPendingRealignment, { passive: true })
  window.addEventListener('touchstart', cancelPendingRealignment, { passive: true })
  window.addEventListener('touchmove', cancelPendingRealignment, { passive: true })
  window.addEventListener('keydown', handlePendingKeyDown, { passive: true })
}

function focusListHeading() {
  const heading = listSection.value?.querySelector<HTMLElement>('[data-section-heading="list"]')
  heading?.focus({ preventScroll: true })
}

function alignToList(options: { focusHeading?: boolean } = {}) {
  const target = listSection.value
  if (!target) {
    return
  }
  const previousScrollY = window.scrollY
  inProgrammaticScroll = true
  try {
    target.scrollIntoView({ behavior: 'auto', block: 'start' })
  } finally {
    inProgrammaticScroll = false
  }
  const settledScrollY = window.scrollY
  if (pendingListRealignment && settledScrollY !== previousScrollY) {
    markProgrammaticScroll(settledScrollY)
  } else {
    clearProgrammaticScroll()
  }
  if (options.focusHeading) {
    focusListHeading()
  }
}

async function handlePropertiesSaved() {
  await refreshAll()
}

watch(
  () => route.hash,
  (nextHash) => {
    if (typeof window === 'undefined') {
      return
    }
    if (!shouldAlignKnowledgeListOnHashChange(nextHash, window.history.state)) {
      return
    }
    cancelPendingRealignment()
    void nextTick(() => {
      if (!disposed) {
        alignToList({ focusHeading: true })
      }
    })
  },
)

defineExpose({
  refreshAll,
})

onMounted(() => {
  const currentHash = route.hash || window.location.hash
  const initialLoadHandled = claimKnowledgeListInitialLoadHandled(window)
  const shouldFollowInitialHash = shouldAlignKnowledgeListOnMount({
    hash: currentHash,
    currentPath: window.location.pathname + window.location.search + window.location.hash,
    historyState: window.history.state,
    navigationType: readNavigationType(),
    savedSnapshotRaw: readSavedScrollSnapshot(),
    initialLoadHandled,
  })

  if (shouldFollowInitialHash) {
    pendingListRealignment = true
    expectedAlignedScrollY = window.scrollY
    attachRealignmentListeners()
    void nextTick(() => {
      if (!disposed && pendingListRealignment) {
        if (
          expectedAlignedScrollY !== null &&
          Math.abs(window.scrollY - expectedAlignedScrollY) > PROGRAMMATIC_SCROLL_TOLERANCE_PX
        ) {
          cancelPendingRealignment()
          return
        }
        alignToList({ focusHeading: true })
        if (pendingListRealignment) {
          expectedAlignedScrollY = window.scrollY
        }
      }
    })
  }

  void refreshAll().then(async () => {
    await nextTick()
    if (disposed || !pendingListRealignment) {
      return
    }
    const drifted =
      expectedAlignedScrollY !== null &&
      Math.abs(window.scrollY - expectedAlignedScrollY) > PROGRAMMATIC_SCROLL_TOLERANCE_PX
    cancelPendingRealignment()
    if (!drifted) {
      alignToList({ focusHeading: false })
    }
  })
})

onBeforeUnmount(() => {
  disposed = true
  cancelPendingRealignment()
})
</script>

<template>
  <div class="knowledge-workspace">
    <div id="knowledge-overview" class="knowledge-section">
      <AdminKnowledgeOverview
        :dashboard="dashboard"
        :pending="overviewPending"
        :error="overviewError"
        :vector-refreshing="vectorRefreshing"
        :vector-error="vectorError"
        :failed-cleanups-page="failedCleanupsPage"
        :failed-cleanups-pending="failedCleanupsPending"
        :failed-cleanups-error="failedCleanupsError"
        :retrying-cleanup-ids="retryingCleanupIds"
        :sync-pending="syncPending"
        :last-sync-result="lastSyncResult"
        :run-reconcile="runReconcile"
        :run-backfill="runBackfill"
        @retry-overview="loadOverview"
        @refresh-vector-space="refreshVectorSpace"
        @refresh-failed-cleanups="loadFailedCleanups()"
        @failed-cleanups-page-change="loadFailedCleanups"
        @retry-failed-cleanup="retryFailedCleanup"
        @dismiss-sync-result="dismissSyncResult"
      />
    </div>

    <div id="knowledge-list" ref="listSection" class="knowledge-section">
      <AdminKnowledgeList
        :result="documentsPage"
        :pending="listPending"
        :error="listError"
        :page-size="pageSize"
        :keyword="keyword"
        :publish-status-filter="publishStatusFilter"
        :visibility-filter="visibilityFilter"
        :index-status-filter="indexStatusFilter"
        :updating-visibility-ids="updatingVisibilityIds"
        :retrying-document-ids="retryingDocumentIds"
        :mutating-blog-ids="mutatingBlogIds"
        :transition-blog="transitionBlog"
        :remove-blog="removeBlog"
        @update:keyword="keyword = $event"
        @update:publish-status-filter="publishStatusFilter = $event"
        @update:visibility-filter="visibilityFilter = $event"
        @update:index-status-filter="indexStatusFilter = $event"
        @search="search"
        @clear="clearFilters"
        @refresh="loadDocuments()"
        @page="loadDocuments"
        @size="changeSize"
        @update-visibility="updateVisibility"
        @retry="retryDocument"
        @open-properties="propertiesBlogId = $event"
        @open-import="importOpen = true"
      />
    </div>

    <UModal
      :open="importOpen"
      title="导入 Markdown"
      description="导入为草稿，检查后再发布。"
      :dismissible="!importing"
      :close="!importing"
      :ui="{ content: 'sm:max-w-2xl', body: 'p-0 sm:p-0' }"
      @update:open="importOpen = $event"
    >
      <template #body>
        <BlogImportPanel v-if="importOpen" @busy="importing = $event" />
      </template>
    </UModal>

    <BlogPropertiesDialog
      v-if="propertiesBlogId !== null"
      :article-id="propertiesBlogId"
      @close="propertiesBlogId = null"
      @saved="handlePropertiesSaved"
    />
  </div>
</template>

<style scoped>
.knowledge-workspace {
  display: flex;
  flex-direction: column;
  gap: 2rem;
  min-inline-size: 0;
}

.knowledge-section {
  min-inline-size: 0;
  scroll-margin-block-start: calc(var(--site-header-height) + 1rem);
}
</style>
