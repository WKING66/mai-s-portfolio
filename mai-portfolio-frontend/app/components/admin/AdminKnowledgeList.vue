<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type {
  KnowledgeDocumentIndex,
  KnowledgeDocumentPage,
  KnowledgeVisibilityLevel,
} from '../../api/knowledgeAdmin'
import type {
  KnowledgeIndexStatusFilter,
  KnowledgeVisibilityFilter,
} from '../../composables/useAdminKnowledge'
import { ADMIN_KEYWORD_MAX_LENGTH, ADMIN_PATHS } from '../../constants/admin'
import {
  formatKnowledgeTimestamp,
  KNOWLEDGE_DOCUMENT_STATUS_META,
  KNOWLEDGE_FAILURE_REASON_LABELS,
  KNOWLEDGE_INDEX_STATUS_FILTERS,
  KNOWLEDGE_INDEX_STATUS_META,
  KNOWLEDGE_VISIBILITY_FILTERS,
  KNOWLEDGE_VISIBILITY_OPTIONS,
} from '../../utils/knowledge/presentation'

/**
 * 文档索引管理列表屏（第二屏）：
 * 严格保留「文档 | 可见等级 | 索引状态 | 操作」四列，AI 开关与更新时机统一在「属性」弹窗内调整。
 */
const props = defineProps<{
  result: KnowledgeDocumentPage | null
  pending: boolean
  error: string
  pageSize: number
  keyword: string
  visibilityFilter: KnowledgeVisibilityFilter
  indexStatusFilter: KnowledgeIndexStatusFilter
  updatingVisibilityIds: number[]
  retryingDocumentIds: number[]
}>()

const emit = defineEmits<{
  'update:keyword': [value: string]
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
  backToOverview: []
}>()

const visibilityFilterItems = KNOWLEDGE_VISIBILITY_FILTERS.map((item) => ({ ...item }))
const statusFilterItems = KNOWLEDGE_INDEX_STATUS_FILTERS.map((item) => ({ ...item }))
const inlineVisibilityItems = KNOWLEDGE_VISIBILITY_OPTIONS.map((item) => ({
  label: item.shortLabel,
  value: item.level,
}))

const columns: TableColumn<KnowledgeDocumentIndex>[] = [
  { accessorKey: 'title', header: '文档' },
  {
    accessorKey: 'visibilityLevel',
    header: '可见等级',
    meta: { class: { th: 'w-44 whitespace-nowrap', td: 'w-44' } },
  },
  {
    accessorKey: 'indexStatus',
    header: '索引状态',
    meta: { class: { th: 'w-48 whitespace-nowrap', td: 'w-48' } },
  },
  {
    id: 'actions',
    header: '操作',
    meta: { class: { th: 'min-w-44 text-right whitespace-nowrap', td: 'min-w-44 text-right' } },
  },
]

function isUpdatingVisibility(id: number): boolean {
  return props.updatingVisibilityIds.includes(id)
}

function isRetrying(id: number): boolean {
  return props.retryingDocumentIds.includes(id)
}

function handleVisibilityChange(doc: KnowledgeDocumentIndex, value: unknown) {
  if (value === 'L1' || value === 'L2' || value === 'L3') {
    emit('updateVisibility', doc, value)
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
  <section class="admin-list flex h-full min-h-0 flex-col gap-3" aria-label="文档索引管理列表">
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
      <div>
        <h2 class="text-base font-semibold text-highlighted">文档索引管理列表</h2>
        <p class="text-xs text-muted">
          快捷调整每篇文档的公开与 AI
          可见等级、重试失败项，或打开文章属性弹窗调整检索开关与构建时机。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <UButton
          color="neutral"
          variant="outline"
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
      </div>
    </div>

    <!-- 复用博客列表风格的检索与筛选栏 -->
    <form
      class="flex shrink-0 flex-wrap items-center gap-2.5"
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

    <!-- 粘性表头表格（桌面端）与卡片列表（窄屏） -->
    <div class="admin-table-viewport relative flex min-h-0 flex-1 flex-col" :aria-busy="pending">
      <UCard
        class="admin-desktop-list admin-list-card min-h-0 flex-1 flex-col"
        :ui="{ body: 'flex min-h-0 flex-1 flex-col p-0 sm:p-0' }"
      >
        <UTable
          sticky="header"
          class="min-h-0 flex-1"
          :data="result?.items ?? []"
          :columns="columns"
          :ui="{
            th: 'px-4 py-3 text-xs text-muted',
            td: 'px-4 py-3',
            tr: 'border-b border-default',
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
              :disabled="pending || isUpdatingVisibility(row.original.id)"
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
            <div class="admin-row-actions">
              <UButton
                v-if="row.original.indexStatus === 'FAILED'"
                color="warning"
                variant="soft"
                size="sm"
                icon="i-lucide-rotate-cw"
                :loading="isRetrying(row.original.id)"
                :disabled="pending || isRetrying(row.original.id)"
                @click="emit('retry', row.original)"
              >
                重试
              </UButton>
              <UButton
                v-if="row.original.blogId !== null"
                :to="`${ADMIN_PATHS.blogs}/${row.original.blogId}`"
                color="neutral"
                variant="outline"
                size="sm"
                :disabled="pending"
              >
                编辑正文
              </UButton>
              <UButton
                v-if="row.original.blogId !== null"
                color="neutral"
                variant="outline"
                size="sm"
                :disabled="pending"
                @click="emit('openProperties', row.original.blogId)"
              >
                属性
              </UButton>
              <span
                v-if="row.original.blogId === null && row.original.indexStatus !== 'FAILED'"
                class="text-xs text-muted"
              >
                非博客文档
              </span>
            </div>
          </template>
        </UTable>
      </UCard>

      <!-- 窄屏卡片视图 -->
      <div class="admin-mobile-list min-h-0 flex-1 overflow-y-auto">
        <AdminListState
          v-if="!result?.items.length"
          :loading="false"
          :error="error"
          @retry="emit('refresh')"
        />
        <UCard v-for="doc in result?.items ?? []" :key="doc.id" as="article">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <h3 class="font-semibold text-highlighted">{{ doc.title || '未命名文档' }}</h3>
              <p class="mt-0.5 text-xs text-muted tabular-nums">
                {{ doc.slug || '未设置地址' }} · v{{ doc.revision }} ·
                {{ formatKnowledgeTimestamp(doc.updatedAt) }}
              </p>
            </div>
            <UBadge :color="KNOWLEDGE_DOCUMENT_STATUS_META[doc.status].color" variant="subtle">
              {{ KNOWLEDGE_DOCUMENT_STATUS_META[doc.status].label }}
            </UBadge>
          </div>
          <p v-if="doc.summary" class="mt-2 line-clamp-2 text-xs text-muted">{{ doc.summary }}</p>
          <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
            <USelect
              :model-value="doc.visibilityLevel"
              :items="inlineVisibilityItems"
              size="sm"
              class="w-36"
              :aria-label="`调整「${doc.title || '未命名文档'}」可见等级`"
              :disabled="pending || isUpdatingVisibility(doc.id)"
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
          <div class="admin-row-actions">
            <UButton
              v-if="doc.indexStatus === 'FAILED'"
              color="warning"
              variant="soft"
              size="sm"
              icon="i-lucide-rotate-cw"
              :loading="isRetrying(doc.id)"
              :disabled="pending || isRetrying(doc.id)"
              @click="emit('retry', doc)"
            >
              重试
            </UButton>
            <UButton
              v-if="doc.blogId !== null"
              :to="`${ADMIN_PATHS.blogs}/${doc.blogId}`"
              color="neutral"
              variant="outline"
              size="sm"
              :disabled="pending"
            >
              编辑正文
            </UButton>
            <UButton
              v-if="doc.blogId !== null"
              color="neutral"
              variant="outline"
              size="sm"
              :disabled="pending"
              @click="emit('openProperties', doc.blogId)"
            >
              属性
            </UButton>
          </div>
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
