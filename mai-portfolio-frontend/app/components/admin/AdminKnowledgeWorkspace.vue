<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useAdminKnowledge } from '../../composables/useAdminKnowledge'

/**
 * 知识与索引工作台：采用页面级单层自然滚动，
 * 将知识索引总览、博客导入/属性编辑和文档生命周期列表统一在同一工作流内。
 */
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

const importOpen = ref(false)
const importing = ref(false)
const propertiesBlogId = ref<number | null>(null)

async function handlePropertiesSaved() {
  await refreshAll()
}

defineExpose({
  refreshAll,
})

onMounted(() => {
  void refreshAll()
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

    <div id="knowledge-list" class="knowledge-section">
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
