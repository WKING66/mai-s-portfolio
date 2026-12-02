<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue'
import {
  useAdminKnowledge,
  type KnowledgeWorkspaceSection,
} from '../../composables/useAdminKnowledge'

/**
 * 知识与索引工作台：采用页面级单层自然滚动，顶部吸顶分区栏实时同步当前视口分区，
 * 并将知识索引总览、博客导入/属性编辑和文档生命周期列表统一在同一工作流内。
 */
const emit = defineEmits<{
  sectionChange: [section: KnowledgeWorkspaceSection]
}>()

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

const stickyBar = useTemplateRef<HTMLElement>('stickyBar')
const overviewSection = useTemplateRef<HTMLElement>('overviewSection')
const listSection = useTemplateRef<HTMLElement>('listSection')
const overviewTab = useTemplateRef<HTMLButtonElement>('overviewTab')
const listTab = useTemplateRef<HTMLButtonElement>('listTab')

const activeSection = ref<KnowledgeWorkspaceSection>('overview')
const stickyBarHeight = ref(56)
const refreshing = ref(false)
const importOpen = ref(false)
const importing = ref(false)
const propertiesBlogId = ref<number | null>(null)

let lockedSection: KnowledgeWorkspaceSection | null = null
let lockTimer: ReturnType<typeof setTimeout> | undefined
let rafId: number | undefined
let stickyObserver: ResizeObserver | undefined
let sectionObserver: IntersectionObserver | undefined

function setSection(section: KnowledgeWorkspaceSection) {
  if (activeSection.value !== section) {
    activeSection.value = section
    emit('sectionChange', section)
  }
}

function clearScrollLock() {
  lockedSection = null
  if (lockTimer !== undefined) {
    clearTimeout(lockTimer)
    lockTimer = undefined
  }
}

function readStickyOffset(): number {
  const headerRaw = getComputedStyle(document.documentElement)
    .getPropertyValue('--site-header-height')
    .trim()
  const headerPx = Number.parseFloat(headerRaw)
  const safeHeaderPx = Number.isFinite(headerPx) ? headerPx : 73
  const barPx = stickyBar.value?.getBoundingClientRect().height || stickyBarHeight.value
  return safeHeaderPx + barPx
}

function computeActiveSection(): KnowledgeWorkspaceSection {
  const listEl = listSection.value
  if (!listEl) {
    return 'overview'
  }
  const listTop = listEl.getBoundingClientRect().top
  const stickyOffset = readStickyOffset()
  const activationLine = stickyOffset + Math.min(180, window.innerHeight * 0.22)
  if (listTop <= activationLine) {
    return 'list'
  }
  const nearBottom =
    window.scrollY > 0 &&
    window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 24
  if (nearBottom && listTop < window.innerHeight * 0.8) {
    return 'list'
  }
  return 'overview'
}

function syncActiveSection() {
  const next = computeActiveSection()
  if (lockedSection !== null) {
    if (next === lockedSection) {
      clearScrollLock()
    } else {
      return
    }
  }
  setSection(next)
}

function scheduleSync() {
  if (rafId !== undefined) {
    return
  }
  rafId = window.requestAnimationFrame(() => {
    rafId = undefined
    syncActiveSection()
  })
}

function handleScrollEnd() {
  clearScrollLock()
  scheduleSync()
}

function scrollToSection(section: KnowledgeWorkspaceSection) {
  const target = section === 'list' ? listSection.value : overviewSection.value
  if (!target) {
    return
  }
  setSection(section)
  const prefersReducedMotion =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (prefersReducedMotion) {
    clearScrollLock()
    target.scrollIntoView({ behavior: 'auto', block: 'start' })
    return
  }
  clearScrollLock()
  lockedSection = section
  lockTimer = setTimeout(() => {
    clearScrollLock()
    syncActiveSection()
  }, 700)
  target.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function handleTabKeydown(event: KeyboardEvent, current: KnowledgeWorkspaceSection) {
  let targetSection: KnowledgeWorkspaceSection | null = null
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    targetSection = current === 'overview' ? 'list' : 'overview'
  } else if (event.key === 'Home') {
    targetSection = 'overview'
  } else if (event.key === 'End') {
    targetSection = 'list'
  }
  if (!targetSection) {
    return
  }
  event.preventDefault()
  const nextTab = targetSection === 'overview' ? overviewTab.value : listTab.value
  nextTab?.focus()
}

async function handleRefreshAll() {
  if (refreshing.value) {
    return
  }
  refreshing.value = true
  try {
    await refreshAll()
  } finally {
    refreshing.value = false
  }
}

async function handlePropertiesSaved() {
  await refreshAll()
}

defineExpose({
  activeSection,
  refreshAll,
  scrollToSection,
})

onMounted(() => {
  if (stickyBar.value && typeof ResizeObserver !== 'undefined') {
    stickyBarHeight.value = Math.ceil(stickyBar.value.getBoundingClientRect().height) || 56
    stickyObserver = new ResizeObserver((entries) => {
      const height = entries[0]?.borderBoxSize?.[0]?.blockSize
      if (height && height > 0) {
        stickyBarHeight.value = Math.ceil(height)
        scheduleSync()
      }
    })
    stickyObserver.observe(stickyBar.value)
  }

  if (listSection.value && typeof IntersectionObserver !== 'undefined') {
    sectionObserver = new IntersectionObserver(
      () => {
        scheduleSync()
      },
      { threshold: [0, 0.1, 0.25, 0.5] },
    )
    sectionObserver.observe(listSection.value)
  }

  window.addEventListener('scroll', scheduleSync, { passive: true })
  window.addEventListener('resize', scheduleSync, { passive: true })
  window.addEventListener('scrollend', handleScrollEnd, { passive: true })
  window.addEventListener('wheel', clearScrollLock, { passive: true })
  window.addEventListener('touchstart', clearScrollLock, { passive: true })

  syncActiveSection()
  void refreshAll()
})

onBeforeUnmount(() => {
  clearScrollLock()
  if (rafId !== undefined) {
    window.cancelAnimationFrame(rafId)
    rafId = undefined
  }
  stickyObserver?.disconnect()
  sectionObserver?.disconnect()
  window.removeEventListener('scroll', scheduleSync)
  window.removeEventListener('resize', scheduleSync)
  window.removeEventListener('scrollend', handleScrollEnd)
  window.removeEventListener('wheel', clearScrollLock)
  window.removeEventListener('touchstart', clearScrollLock)
})
</script>

<template>
  <div class="knowledge-workspace" :style="{ '--knowledge-sticky-height': `${stickyBarHeight}px` }">
    <div ref="stickyBar" class="knowledge-sticky-bar">
      <div class="knowledge-tablist" role="tablist" aria-label="页面分区切换">
        <button
          id="knowledge-tab-overview"
          ref="overviewTab"
          type="button"
          role="tab"
          class="knowledge-tab"
          :aria-selected="activeSection === 'overview'"
          :tabindex="activeSection === 'overview' ? 0 : -1"
          @click="scrollToSection('overview')"
          @keydown="handleTabKeydown($event, 'overview')"
        >
          索引总览
        </button>
        <button
          id="knowledge-tab-list"
          ref="listTab"
          type="button"
          role="tab"
          class="knowledge-tab"
          :aria-selected="activeSection === 'list'"
          :tabindex="activeSection === 'list' ? 0 : -1"
          @click="scrollToSection('list')"
          @keydown="handleTabKeydown($event, 'list')"
        >
          文档索引列表
        </button>
      </div>

      <UButton
        color="neutral"
        variant="outline"
        size="sm"
        icon="i-lucide-refresh-cw"
        :loading="refreshing"
        :disabled="refreshing"
        @click="handleRefreshAll"
      >
        刷新全部
      </UButton>
    </div>

    <div id="knowledge-overview" ref="overviewSection" class="knowledge-section">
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
        @jump-to-list="scrollToSection('list')"
      />
    </div>

    <div id="knowledge-list" ref="listSection" class="knowledge-section">
      <AdminKnowledgeList
        :result="documentsPage"
        :pending="listPending"
        :error="listError"
        :page-size="pageSize"
        :keyword="keyword"
        :visibility-filter="visibilityFilter"
        :index-status-filter="indexStatusFilter"
        :updating-visibility-ids="updatingVisibilityIds"
        :retrying-document-ids="retryingDocumentIds"
        :mutating-blog-ids="mutatingBlogIds"
        :transition-blog="transitionBlog"
        :remove-blog="removeBlog"
        @update:keyword="keyword = $event"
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
        @back-to-overview="scrollToSection('overview')"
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

.knowledge-sticky-bar {
  position: sticky;
  inset-block-start: var(--site-header-height);
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: safe center;
  justify-content: space-between;
  gap: 0.75rem;
  padding-block: 0.625rem;
  border-block-end: 1px solid var(--site-line);
  background: color-mix(in srgb, var(--site-bg) 94%, transparent);
  backdrop-filter: blur(8px);
}

.knowledge-tablist {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: safe center;
  gap: 0.25rem;
  max-inline-size: 100%;
  overflow-x: auto;
  padding: 0.25rem;
  border: 1px solid var(--site-line);
  border-radius: 0.625rem;
  background: var(--site-surface);
}

.knowledge-tab {
  position: relative;
  flex: none;
  min-block-size: 2.125rem;
  padding-block: 0.375rem;
  padding-inline: 0.875rem;
  border: 0;
  border-radius: 0.4375rem;
  background: transparent;
  color: var(--site-muted);
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.25;
  white-space: nowrap;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;
}

.knowledge-tab:hover {
  color: var(--site-text);
  background: color-mix(in srgb, var(--site-accent) 8%, transparent);
}

.knowledge-tab[aria-selected='true'] {
  color: var(--site-accent);
  background: color-mix(in srgb, var(--site-accent) 12%, transparent);
}

.knowledge-tab[aria-selected='true']::after {
  content: '';
  position: absolute;
  inset-inline: 0.625rem;
  inset-block-end: 0;
  border-block-end: 2px solid currentColor;
}

.knowledge-section {
  min-inline-size: 0;
  scroll-margin-block-start: calc(
    var(--site-header-height) + var(--knowledge-sticky-height, 3.5rem) + 1rem
  );
}
</style>
