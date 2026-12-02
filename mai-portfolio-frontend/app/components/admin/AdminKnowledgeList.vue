<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type {
  KnowledgeDocumentIndex,
  KnowledgeDocumentPage,
  KnowledgeVisibilityLevel,
} from '../../api/knowledgeAdmin'
import type {
  KnowledgeBlogAction,
  KnowledgeIndexStatusFilter,
  KnowledgePublishStatusFilter,
  KnowledgeVisibilityFilter,
} from '../../composables/useAdminKnowledge'
import { ADMIN_KEYWORD_MAX_LENGTH, ADMIN_PATHS } from '../../constants/admin'
import {
  formatKnowledgeTimestamp,
  KNOWLEDGE_DOCUMENT_STATUS_META,
  KNOWLEDGE_FAILURE_REASON_LABELS,
  KNOWLEDGE_INDEX_STATUS_FILTERS,
  KNOWLEDGE_INDEX_STATUS_META,
  KNOWLEDGE_PUBLISH_STATUS_FILTERS,
  KNOWLEDGE_VISIBILITY_FILTERS,
  KNOWLEDGE_VISIBILITY_OPTIONS,
} from '../../utils/knowledge/presentation'

/**
 * 文档索引管理列表区：
 * 保留「文档 | 可见等级 | 索引状态 | 操作」四列，整合博客新建、导入、发布、恢复上架、下架与删除，
 * 并避免内层嵌套滚动容器，统一由外层页面单层平滑滚动。
 */
const props = defineProps<{
  result: KnowledgeDocumentPage | null
  pending: boolean
  error: string
  pageSize: number
  keyword: string
  publishStatusFilter: KnowledgePublishStatusFilter
  visibilityFilter: KnowledgeVisibilityFilter
  indexStatusFilter: KnowledgeIndexStatusFilter
  updatingVisibilityIds: number[]
  retryingDocumentIds: number[]
  mutatingBlogIds: number[]
  transitionBlog: (doc: KnowledgeDocumentIndex, action: KnowledgeBlogAction) => Promise<boolean>
  removeBlog: (doc: KnowledgeDocumentIndex) => Promise<boolean>
}>()

const emit = defineEmits<{
  'update:keyword': [value: string]
  'update:publishStatusFilter': [value: KnowledgePublishStatusFilter]
  'update:visibilityFilter': [value: KnowledgeVisibilityFilter]
  'update:indexStatusFilter': [value: KnowledgeIndexStatusFilter]
  search: []
  clear: []
  refresh: []
  page: [value: number]
  size: [value: number]
  updateVisibility: [doc: KnowledgeDocumentIndex, nextLevel: KnowledgeVisibilityLevel]
  retry: [doc: KnowledgeDocumentIndex]
  openProperties: [blogId: number]
  openImport: []
  backToOverview: []
}>()

const publishStatusFilterItems = KNOWLEDGE_PUBLISH_STATUS_FILTERS.map((item) => ({ ...item }))
const visibilityFilterItems = KNOWLEDGE_VISIBILITY_FILTERS.map((item) => ({ ...item }))
const statusFilterItems = KNOWLEDGE_INDEX_STATUS_FILTERS.map((item) => ({ ...item }))
const inlineVisibilityItems = KNOWLEDGE_VISIBILITY_OPTIONS.map((item) => ({
  label: item.shortLabel,
  value: item.level,
}))

const columns: TableColumn<KnowledgeDocumentIndex>[] = [
  {
    accessorKey: 'title',
    header: '文档',
    meta: { class: { th: 'min-w-52', td: 'min-w-52' } },
  },
  {
    accessorKey: 'visibilityLevel',
    header: '可见等级',
    meta: { class: { th: 'w-40 whitespace-nowrap', td: 'w-40' } },
  },
  {
    accessorKey: 'indexStatus',
    header: '索引状态',
    meta: { class: { th: 'w-40 whitespace-nowrap', td: 'w-40' } },
  },
  {
    id: 'actions',
    header: '操作',
    meta: { class: { th: 'min-w-64 text-right whitespace-nowrap', td: 'min-w-64 text-right' } },
  },
]

function isUpdatingVisibility(id: number): boolean {
  return props.updatingVisibilityIds.includes(id)
}

function isRetrying(id: number): boolean {
  return props.retryingDocumentIds.includes(id)
}

function isMutatingBlog(id: number): boolean {
  return props.mutatingBlogIds.includes(id)
}

function handleVisibilityChange(doc: KnowledgeDocumentIndex, value: unknown) {
  if (value === 'L1' || value === 'L2' || value === 'L3') {
    emit('updateVisibility', doc, value)
  }
}

function handlePublishStatusFilterChange(value: unknown) {
  if (value === 'ALL' || value === 'UNPUBLISHED' || value === 'PUBLISHED' || value === 'OFFLINE') {
    emit('update:publishStatusFilter', value)
  }
}

function handleVisibilityFilterChange(value: unknown) {
  if (value === 'ALL' || value === 'L1' || value === 'L2' || value === 'L3') {
    emit('update:visibilityFilter', value)
  }
}

function handleIndexStatusFilterChange(value: unknown) {
  if (
    value === 'ALL' ||
    value === 'DISABLED' ||
    value === 'NOT_QUEUED' ||
    value === 'PENDING' ||
    value === 'DEFERRED' ||
    value === 'SYNCING' ||
    value === 'RETRYING' ||
    value === 'SYNCED' ||
    value === 'FAILED'
  ) {
    emit('update:indexStatusFilter', value)
  }
}
</script>

<template>
  <section class="admin-list flex flex-col gap-4" aria-label="文档索引管理列表">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0">
        <h2
          id="knowledge-list-heading"
          data-section-heading="list"
          tabindex="-1"
          class="text-base font-semibold text-highlighted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        >
          文档索引列表
        </h2>
        <p class="mt-0.5 text-xs text-muted">
          统一管理博客文章的新建、导入、发布、上下架与删除，并快捷调整可见等级、重试失败索引或修改属性策略。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <UButton
          color="neutral"
          variant="ghost"
          size="sm"
          icon="i-lucide-arrow-up"
          @click="emit('backToOverview')"
        >
          返回总览
        </UButton>
        <UButton
          color="neutral"
          variant="outline"
          size="sm"
          icon="i-lucide-refresh-cw"
          :loading="pending"
          :disabled="pending"
          @click="emit('refresh')"
        >
          刷新
        </UButton>
        <UButton
          color="neutral"
          variant="outline"
          size="sm"
          icon="i-lucide-file-up"
          @click="emit('openImport')"
        >
          导入文章
        </UButton>
        <UButton :to="`${ADMIN_PATHS.blogs}/new`" size="sm" icon="i-lucide-plus">
          新建文章
        </UButton>
      </div>
    </div>

    <form
      class="flex flex-wrap items-center gap-2.5"
      role="search"
      aria-label="文档索引列表查询"
      @submit.prevent="emit('search')"
    >
      <UInput
        :model-value="keyword"
        :maxlength="ADMIN_KEYWORD_MAX_LENGTH"
        icon="i-lucide-search"
        placeholder="搜索文档标题或地址"
        aria-label="搜索文档标题或地址"
        :disabled="pending"
        class="w-full min-w-0 sm:w-64"
        @update:model-value="emit('update:keyword', $event)"
      />
      <USelect
        :model-value="publishStatusFilter"
        :items="publishStatusFilterItems"
        aria-label="按发布状态筛选"
        :disabled="pending"
        class="w-36"
        @update:model-value="handlePublishStatusFilterChange"
      />
      <USelect
        :model-value="visibilityFilter"
        :items="visibilityFilterItems"
        aria-label="按可见等级筛选"
        :disabled="pending"
        class="w-40"
        @update:model-value="handleVisibilityFilterChange"
      />
      <USelect
        :model-value="indexStatusFilter"
        :items="statusFilterItems"
        aria-label="按索引状态筛选"
        :disabled="pending"
        class="w-36"
        @update:model-value="handleIndexStatusFilterChange"
      />
      <UButton
        type="submit"
        icon="i-lucide-search"
        aria-label="查询"
        title="查询"
        :loading="pending"
        :disabled="pending"
      >
        查询
      </UButton>
      <UButton
        type="button"
        icon="i-lucide-rotate-ccw"
        aria-label="重置筛选"
        title="重置筛选"
        color="neutral"
        variant="ghost"
        :disabled="pending"
        @click="emit('clear')"
      >
        重置筛选
      </UButton>
    </form>

    <!-- 桌面语义化表格与窄屏卡片列表，均跟随页面主滚动，不制造内层嵌套滚动条 -->
    <div class="knowledge-list-stage relative" :aria-busy="pending">
      <div
        class="knowledge-table-region admin-desktop-list rounded-xl border border-default bg-default"
        role="region"
        aria-label="文档索引列表表格"
        tabindex="0"
      >
        <UTable
          class="w-full"
          :data="result?.items ?? []"
          :columns="columns"
          :get-row-id="(row) => String(row.id)"
          :ui="{
            root: 'min-w-full overflow-visible',
            th: 'px-4 py-3 text-xs text-muted',
            td: 'px-4 py-3 align-top',
            tr: 'border-b border-default last:border-b-0',
            thead: 'bg-elevated/50',
          }"
        >
          <template #empty>
            <AdminListState :loading="false" :error="error" @retry="emit('refresh')" />
          </template>

          <template #title-cell="{ row }">
            <div class="min-w-44 max-w-md space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <NuxtLink
                  v-if="row.original.blogId !== null"
                  :to="`${ADMIN_PATHS.blogs}/${row.original.blogId}`"
                  class="font-semibold text-highlighted hover:text-primary"
                >
                  {{ row.original.title || '未命名文档' }}
                </NuxtLink>
                <span v-else class="font-semibold text-highlighted">
                  {{ row.original.title || '未命名文档' }}
                </span>
                <UBadge
                  :color="KNOWLEDGE_DOCUMENT_STATUS_META[row.original.status].color"
                  variant="subtle"
                  size="sm"
                >
                  {{ KNOWLEDGE_DOCUMENT_STATUS_META[row.original.status].label }}
                </UBadge>
                <UBadge v-if="row.original.hasDraft" color="warning" variant="subtle" size="sm">
                  有待发布草稿
                </UBadge>
              </div>
              <p v-if="row.original.summary" class="line-clamp-1 text-xs text-muted">
                {{ row.original.summary }}
              </p>
              <p class="text-[11px] text-muted tabular-nums">
                {{ row.original.slug || '未设置地址' }} · v{{ row.original.revision }} ·
                {{ formatKnowledgeTimestamp(row.original.updatedAt) }}
              </p>
            </div>
          </template>

          <template #visibilityLevel-cell="{ row }">
            <USelect
              :model-value="row.original.visibilityLevel"
              :items="inlineVisibilityItems"
              size="sm"
              class="w-36"
              :aria-label="`调整「${row.original.title || '未命名文档'}」可见等级`"
              :disabled="
                pending || isUpdatingVisibility(row.original.id) || isMutatingBlog(row.original.id)
              "
              :loading="isUpdatingVisibility(row.original.id)"
              @update:model-value="handleVisibilityChange(row.original, $event)"
            />
          </template>

          <template #indexStatus-cell="{ row }">
            <div class="space-y-1">
              <UBadge
                :color="KNOWLEDGE_INDEX_STATUS_META[row.original.indexStatus].color"
                variant="subtle"
              >
                {{ KNOWLEDGE_INDEX_STATUS_META[row.original.indexStatus].label }}
              </UBadge>
              <p v-if="row.original.failureReason" class="text-xs leading-4 text-error">
                {{ KNOWLEDGE_FAILURE_REASON_LABELS[row.original.failureReason] }}
              </p>
            </div>
          </template>

          <template #actions-cell="{ row }">
            <AdminKnowledgeActions
              :doc="row.original"
              :pending="pending || isMutatingBlog(row.original.id)"
              :retrying="isRetrying(row.original.id)"
              :transition-blog="transitionBlog"
              :remove-blog="removeBlog"
              @retry="emit('retry', $event)"
              @open-properties="emit('openProperties', $event)"
            />
          </template>
        </UTable>
      </div>

      <!-- 窄屏卡片视图 -->
      <div class="admin-mobile-list">
        <AdminListState
          v-if="!result?.items.length"
          :loading="false"
          :error="error"
          @retry="emit('refresh')"
        />
        <UCard v-for="doc in result?.items ?? []" :key="doc.id" as="article">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <h3 class="font-semibold text-highlighted">
                <NuxtLink
                  v-if="doc.blogId !== null"
                  :to="`${ADMIN_PATHS.blogs}/${doc.blogId}`"
                  class="hover:text-primary"
                >
                  {{ doc.title || '未命名文档' }}
                </NuxtLink>
                <template v-else>{{ doc.title || '未命名文档' }}</template>
              </h3>
              <p class="mt-0.5 text-xs text-muted tabular-nums">
                {{ doc.slug || '未设置地址' }} · v{{ doc.revision }} ·
                {{ formatKnowledgeTimestamp(doc.updatedAt) }}
              </p>
            </div>
            <div class="flex shrink-0 flex-wrap justify-end gap-1">
              <UBadge
                :color="KNOWLEDGE_DOCUMENT_STATUS_META[doc.status].color"
                variant="subtle"
                size="sm"
              >
                {{ KNOWLEDGE_DOCUMENT_STATUS_META[doc.status].label }}
              </UBadge>
              <UBadge v-if="doc.hasDraft" color="warning" variant="subtle" size="sm">
                有待发布草稿
              </UBadge>
            </div>
          </div>
          <p v-if="doc.summary" class="mt-2 line-clamp-2 text-xs text-muted">{{ doc.summary }}</p>
          <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
            <USelect
              :model-value="doc.visibilityLevel"
              :items="inlineVisibilityItems"
              size="sm"
              class="w-36"
              :aria-label="`调整「${doc.title || '未命名文档'}」可见等级`"
              :disabled="pending || isUpdatingVisibility(doc.id) || isMutatingBlog(doc.id)"
              :loading="isUpdatingVisibility(doc.id)"
              @update:model-value="handleVisibilityChange(doc, $event)"
            />
            <UBadge :color="KNOWLEDGE_INDEX_STATUS_META[doc.indexStatus].color" variant="subtle">
              {{ KNOWLEDGE_INDEX_STATUS_META[doc.indexStatus].label }}
            </UBadge>
          </div>
          <p v-if="doc.failureReason" class="mt-2 text-xs text-error">
            {{ KNOWLEDGE_FAILURE_REASON_LABELS[doc.failureReason] }}
          </p>
          <AdminKnowledgeActions
            :doc="doc"
            :pending="pending || isMutatingBlog(doc.id)"
            :retrying="isRetrying(doc.id)"
            :transition-blog="transitionBlog"
            :remove-blog="removeBlog"
            @retry="emit('retry', $event)"
            @open-properties="emit('openProperties', $event)"
          />
        </UCard>
      </div>

      <div
        v-if="pending"
        class="absolute inset-0 z-10 grid place-items-center rounded-xl bg-default/75"
        role="status"
        aria-label="正在读取文档索引列表"
      >
        <span
          class="flex items-center gap-2 rounded-lg bg-default px-4 py-3 text-sm font-medium shadow-sm"
        >
          <UIcon name="i-lucide-loader-circle" class="size-5 animate-spin text-primary" />
          正在加载…
        </span>
      </div>
    </div>

    <AdminPagination
      :page="result?.page ?? 1"
      :size="pageSize"
      :total="result?.total ?? 0"
      :disabled="pending"
      @page="emit('page', $event)"
      @size="emit('size', $event)"
    />
  </section>
</template>

<style scoped>
.knowledge-list-stage {
  min-block-size: 10rem;
}

.knowledge-table-region {
  overflow-x: auto;
  overscroll-behavior-x: contain;
}
</style>
