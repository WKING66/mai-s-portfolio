<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { useRoute } from '#app'
import {
  useAdminKnowledge,
  type KnowledgeWorkspaceSection,
} from '../../composables/useAdminKnowledge'
import {
  claimWorkspaceInitialLoadHandled,
  computeWorkspaceActiveSection,
  isListScrollTargetClamped,
  KNOWLEDGE_WORKSPACE_SECTIONS,
  resolveWorkspaceHashSection,
  shouldScrollWorkspaceHashOnChange,
  shouldScrollWorkspaceHashOnMount,
} from '../../utils/knowledge/workspaceNavigation'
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
 * 知识与索引工作台：采用页面级单层自然滚动，顶部吸顶页内导航实时同步当前视口分区，
 * 并将知识索引总览、博客导入/属性编辑和文档生命周期列表统一在同一工作流内。
 */
const emit = defineEmits<{
  sectionChange: [section: KnowledgeWorkspaceSection]
}>()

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

const stickyBar = useTemplateRef<HTMLElement>('stickyBar')
const overviewSection = useTemplateRef<HTMLElement>('overviewSection')
const listSection = useTemplateRef<HTMLElement>('listSection')

const activeSection = ref<KnowledgeWorkspaceSection>('overview')
const stickyBarHeight = ref(56)
const refreshing = ref(false)
const importOpen = ref(false)
const importing = ref(false)
const propertiesBlogId = ref<number | null>(null)

let lockedSection: KnowledgeWorkspaceSection | null = null
let clampedSection: KnowledgeWorkspaceSection | null = null
let pendingInitialHashSection: KnowledgeWorkspaceSection | null = null
let pendingInitialHashExpectedScrollY: number | null = null
let inProgrammaticScroll = false
let programmaticScrollTargetY: number | null = null
let programmaticScrollTimer: ReturnType<typeof setTimeout> | undefined
let lockTimer: ReturnType<typeof setTimeout> | undefined
let rafId: number | undefined
let stickyObserver: ResizeObserver | undefined
let sectionObserver: IntersectionObserver | undefined
let disposed = false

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

function readListScrollMarginTop(): number {
  const listEl = listSection.value
  if (listEl) {
    const marginPx = Number.parseFloat(getComputedStyle(listEl).scrollMarginTop)
    if (Number.isFinite(marginPx) && marginPx > 0) {
      return marginPx
    }
  }
  return readStickyOffset() + 16
}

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

function focusSectionHeading(section: KnowledgeWorkspaceSection) {
  const container = section === 'list' ? listSection.value : overviewSection.value
  const heading = container?.querySelector<HTMLElement>('[data-section-heading]')
  heading?.focus({ preventScroll: true })
}

function computeActiveSection(): KnowledgeWorkspaceSection {
  const listEl = listSection.value
  if (!listEl) {
    return 'overview'
  }
  const scrollHeight = document.documentElement.scrollHeight
  const maxScrollTop = Math.max(0, scrollHeight - window.innerHeight)
  if (clampedSection === 'list' && maxScrollTop > 0 && window.scrollY < maxScrollTop - 24) {
    clampedSection = null
  }
  return computeWorkspaceActiveSection({
    listTop: listEl.getBoundingClientRect().top,
    stickyOffset: readStickyOffset(),
    scrollY: window.scrollY,
    innerHeight: window.innerHeight,
    scrollHeight,
    clampedSection,
  })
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

function clearPendingInitialHash() {
  pendingInitialHashSection = null
  pendingInitialHashExpectedScrollY = null
}

function handleUserScrollIntent() {
  clearScrollLock()
  clearProgrammaticScroll()
  clearPendingInitialHash()
  const maxScrollTop = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
  if (clampedSection === 'list' && maxScrollTop > 0 && window.scrollY < maxScrollTop - 24) {
    clampedSection = null
  }
}

function handleKeyDownScrollIntent(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || isTextInputTarget(event.target)) {
    return
  }
  const isJumpTopOrBottomShortcut =
    (event.ctrlKey && !event.metaKey && (event.key === 'Home' || event.key === 'End')) ||
    (event.metaKey && !event.ctrlKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown'))
  if (
    !isJumpTopOrBottomShortcut &&
    (event.ctrlKey || event.metaKey || !SCROLL_INTENT_KEYS.has(event.key))
  ) {
    return
  }
  handleUserScrollIntent()
}

function handleScroll() {
  if (pendingInitialHashSection !== null && !isMatchingProgrammaticScroll(window.scrollY)) {
    clearScrollLock()
    clearProgrammaticScroll()
    clearPendingInitialHash()
  }
  scheduleSync()
}

function handleScrollEnd() {
  clearScrollLock()
  clearProgrammaticScroll()
  scheduleSync()
}

function scrollToSection(
  section: KnowledgeWorkspaceSection,
  options: { focusHeading?: boolean; instant?: boolean } = {},
) {
  const target = section === 'list' ? listSection.value : overviewSection.value
  if (!target) {
    return
  }
  setSection(section)
  if (section === 'list') {
    clampedSection = isListScrollTargetClamped(
      target.getBoundingClientRect().top,
      readListScrollMarginTop(),
      window.scrollY,
      window.innerHeight,
      document.documentElement.scrollHeight,
    )
      ? 'list'
      : null
  } else {
    clampedSection = null
  }
  const prefersReducedMotion =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (options.instant || prefersReducedMotion) {
    clearScrollLock()
    const previousScrollY = window.scrollY
    inProgrammaticScroll = true
    try {
      target.scrollIntoView({ behavior: 'auto', block: 'start' })
    } finally {
      inProgrammaticScroll = false
    }
    const settledScrollY = window.scrollY
    if (pendingInitialHashSection !== null && settledScrollY !== previousScrollY) {
      markProgrammaticScroll(settledScrollY)
    } else {
      clearProgrammaticScroll()
    }
  } else {
    clearScrollLock()
    clearProgrammaticScroll()
    lockedSection = section
    lockTimer = setTimeout(() => {
      clearScrollLock()
      syncActiveSection()
    }, 700)
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  if (options.focusHeading) {
    focusSectionHeading(section)
  }
}

function navigateToSection(section: KnowledgeWorkspaceSection) {
  clearPendingInitialHash()
  clearProgrammaticScroll()
  scrollToSection(section, { focusHeading: true })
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

watch(
  () => route.hash,
  (nextHash) => {
    if (typeof window === 'undefined') {
      return
    }
    const targetSection = resolveWorkspaceHashSection(nextHash)
    if (!targetSection || !shouldScrollWorkspaceHashOnChange(nextHash, window.history.state)) {
      scheduleSync()
      return
    }
    clearPendingInitialHash()
    clearProgrammaticScroll()
    void nextTick(() => {
      if (!disposed) {
        scrollToSection(targetSection, { focusHeading: true })
      }
    })
  },
)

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

  window.addEventListener('scroll', handleScroll, { passive: true })
  window.addEventListener('resize', scheduleSync, { passive: true })
  window.addEventListener('scrollend', handleScrollEnd, { passive: true })
  window.addEventListener('wheel', handleUserScrollIntent, { passive: true })
  window.addEventListener('touchstart', handleUserScrollIntent, { passive: true })
  window.addEventListener('touchmove', handleUserScrollIntent, { passive: true })
  window.addEventListener('keydown', handleKeyDownScrollIntent, { passive: true })

  const currentHash = route.hash || window.location.hash
  const initialHashSection = resolveWorkspaceHashSection(currentHash)
  const initialLoadHandled = claimWorkspaceInitialLoadHandled(window)

  const shouldFollowInitialHash =
    initialHashSection !== null &&
    shouldScrollWorkspaceHashOnMount({
      hash: currentHash,
      currentPath: window.location.pathname + window.location.search + window.location.hash,
      historyState: window.history.state,
      navigationType: readNavigationType(),
      savedSnapshotRaw: readSavedScrollSnapshot(),
      initialLoadHandled,
    })

  if (shouldFollowInitialHash && initialHashSection) {
    pendingInitialHashSection = initialHashSection
    pendingInitialHashExpectedScrollY = window.scrollY
    setSection(initialHashSection)
    void nextTick(() => {
      if (!disposed && pendingInitialHashSection === initialHashSection) {
        if (
          pendingInitialHashExpectedScrollY !== null &&
          Math.abs(window.scrollY - pendingInitialHashExpectedScrollY) >
            PROGRAMMATIC_SCROLL_TOLERANCE_PX
        ) {
          clearPendingInitialHash()
          clearProgrammaticScroll()
          scheduleSync()
          return
        }
        scrollToSection(initialHashSection, { instant: true, focusHeading: true })
        if (pendingInitialHashSection === initialHashSection) {
          pendingInitialHashExpectedScrollY = window.scrollY
        }
      }
    })
  } else {
    syncActiveSection()
  }

  void refreshAll().then(async () => {
    await nextTick()
    if (disposed) {
      return
    }
    if (pendingInitialHashSection !== null) {
      const drifted =
        pendingInitialHashExpectedScrollY !== null &&
        Math.abs(window.scrollY - pendingInitialHashExpectedScrollY) >
          PROGRAMMATIC_SCROLL_TOLERANCE_PX
      const targetSection = pendingInitialHashSection
      clearPendingInitialHash()
      if (drifted) {
        clearProgrammaticScroll()
        scheduleSync()
        return
      }
      scrollToSection(targetSection, { instant: true, focusHeading: false })
      return
    }
    scheduleSync()
  })
})

onBeforeUnmount(() => {
  disposed = true
  clearPendingInitialHash()
  clearScrollLock()
  clearProgrammaticScroll()
  if (rafId !== undefined) {
    window.cancelAnimationFrame(rafId)
    rafId = undefined
  }
  stickyObserver?.disconnect()
  sectionObserver?.disconnect()
  window.removeEventListener('scroll', handleScroll)
  window.removeEventListener('resize', scheduleSync)
  window.removeEventListener('scrollend', handleScrollEnd)
  window.removeEventListener('wheel', handleUserScrollIntent)
  window.removeEventListener('touchstart', handleUserScrollIntent)
  window.removeEventListener('touchmove', handleUserScrollIntent)
  window.removeEventListener('keydown', handleKeyDownScrollIntent)
})
</script>

<template>
  <div class="knowledge-workspace" :style="{ '--knowledge-sticky-height': `${stickyBarHeight}px` }">
    <div ref="stickyBar" class="knowledge-sticky-bar">
      <nav class="knowledge-section-nav" aria-label="知识与索引分区">
        <a
          v-for="section in KNOWLEDGE_WORKSPACE_SECTIONS"
          :key="section.id"
          :href="`#${section.anchorId}`"
          class="knowledge-section-link"
          :aria-current="activeSection === section.id ? 'location' : undefined"
          @click.prevent="navigateToSection(section.id)"
        >
          {{ section.label }}
        </a>
      </nav>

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
        @jump-to-list="navigateToSection('list')"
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
        @back-to-overview="navigateToSection('overview')"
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

.knowledge-section-nav {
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

.knowledge-section-link {
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  min-block-size: 2.125rem;
  padding-block: 0.375rem;
  padding-inline: 0.875rem;
  border-radius: 0.4375rem;
  background: transparent;
  color: var(--site-muted);
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.25;
  text-decoration: none;
  white-space: nowrap;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;
}

.knowledge-section-link:hover {
  color: var(--site-text);
  background: color-mix(in srgb, var(--site-accent) 8%, transparent);
}

.knowledge-section-link:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 2px;
}

.knowledge-section-link[aria-current='location'] {
  color: var(--site-accent);
  font-weight: 600;
  background: color-mix(in srgb, var(--site-accent) 12%, transparent);
}

.knowledge-section-link[aria-current='location']::after {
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
