<script setup lang="ts">
import { onMounted, ref, useTemplateRef } from 'vue'
import {
  useAdminKnowledge,
  type KnowledgeWorkspaceSection,
} from '../../composables/useAdminKnowledge'

/**
 * 知识与索引工作台：将「知识索引总览」与「文档索引管理列表」分为上下两段独立视口区，
 * 使用内置滚动与平滑吸顶，避免外层页面产生臃肿滚动。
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
  dismissSyncResult,
} = useAdminKnowledge()

const scroller = useTemplateRef<HTMLElement>('scroller')
const overviewSection = useTemplateRef<HTMLElement>('overviewSection')
const listSection = useTemplateRef<HTMLElement>('listSection')
const activeSection = ref<KnowledgeWorkspaceSection>('overview')
const propertiesBlogId = ref<number | null>(null)

function setSection(section: KnowledgeWorkspaceSection) {
  if (activeSection.value !== section) {
    activeSection.value = section
    emit('sectionChange', section)
  }
}

function handleScroll() {
  const container = scroller.value
  const listEl = listSection.value
  if (!container || !listEl) {
    return
  }
  const threshold = listEl.offsetTop - container.clientHeight * 0.35
  setSection(container.scrollTop >= threshold ? 'list' : 'overview')
}

function scrollToSection(section: KnowledgeWorkspaceSection) {
  const target = section === 'list' ? listSection.value : overviewSection.value
  if (!target) {
    return
  }
  setSection(section)
  target.scrollIntoView({ behavior: 'smooth', block: 'start' })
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
  void refreshAll()
})
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div
      ref="scroller"
      class="knowledge-snap-scroller min-h-0 flex-1 overflow-y-auto"
      @scroll.passive="handleScroll"
    >
      <div ref="overviewSection" class="knowledge-snap-screen">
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

      <div ref="listSection" class="knowledge-snap-screen">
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
          @back-to-overview="scrollToSection('overview')"
        />
      </div>
    </div>

    <BlogPropertiesDialog
      v-if="propertiesBlogId !== null"
      :article-id="propertiesBlogId"
      @close="propertiesBlogId = null"
      @saved="handlePropertiesSaved"
    />
  </div>
</template>

<style scoped>
.knowledge-snap-scroller {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
  scroll-behavior: smooth;
}

.knowledge-snap-screen {
  flex: 0 0 auto;
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

@media (min-width: 1024px) {
  .knowledge-snap-scroller {
    gap: 0;
    scroll-snap-type: y mandatory;
  }

  .knowledge-snap-screen {
    flex: 0 0 100%;
    height: 100%;
    scroll-snap-align: start;
    scroll-snap-stop: always;
    overflow: hidden;
  }
}
</style>
