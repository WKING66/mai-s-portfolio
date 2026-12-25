<script setup lang="ts">
import type { TableColumn, TabsItem } from '@nuxt/ui'
import {
  PROTECTION_BLOCK_MODE,
  PROTECTION_LIMITS,
  type ProtectionBlockView,
  type ProtectionTemplateView,
} from '../../api/agentProtection'
import {
  useAgentProtectionAdmin,
  type ProtectionSection,
} from '../../composables/useAgentProtectionAdmin'
import {
  countCodePoints,
  getSystemTemplateMeta,
  hasEnabledAlias,
  PROTECTION_BLOCK_MODE_FILTER_OPTIONS,
  PROTECTION_BLOCK_MODE_META,
  PROTECTION_STATUS_FILTER_OPTIONS,
  type ProtectionBlockModeFilter,
  type ProtectionStatusFilter,
} from '../../utils/agent/protectionRules'
import AgentProtectionBlockModal from './AgentProtectionBlockModal.vue'
import AgentProtectionFaqModal from './AgentProtectionFaqModal.vue'
import AgentProtectionSystemModal from './AgentProtectionSystemModal.vue'

const admin = useAgentProtectionAdmin()

const systemModalRef = useTemplateRef('systemModalRef')
const blockModalRef = useTemplateRef('blockModalRef')
const faqModalRef = useTemplateRef('faqModalRef')

const editingSystem = shallowRef<ProtectionTemplateView | null>(null)
const systemModalOpen = computed({
  get: () => Boolean(editingSystem.value),
  set: (open: boolean) => {
    if (!open) {
      editingSystem.value = null
    }
  },
})

const blockModalOpen = ref(false)
const editingBlock = shallowRef<ProtectionBlockView | null>(null)

const faqModalOpen = ref(false)
const editingFaq = shallowRef<ProtectionTemplateView | null>(null)

type DeleteTarget =
  { kind: 'block'; item: ProtectionBlockView } | { kind: 'faq'; item: ProtectionTemplateView }

const deleteTarget = shallowRef<DeleteTarget | null>(null)
const deleteModalOpen = computed({
  get: () => Boolean(deleteTarget.value),
  set: (open: boolean) => {
    if (!open && !deletePending.value) {
      deleteTarget.value = null
    }
  },
})

const deletePending = computed(() => {
  const target = deleteTarget.value
  if (!target) {
    return false
  }
  const key = target.kind === 'block' ? `block-${target.item.id}` : `faq-${target.item.id}`
  return admin.deletingKeys.value.includes(key)
})

const dirty = computed(() =>
  Boolean(systemModalRef.value?.dirty || blockModalRef.value?.dirty || faqModalRef.value?.dirty),
)

defineExpose({ dirty, pending: admin.pending })

const sectionItems = computed<TabsItem[]>(() => [
  {
    label: '拦截词',
    value: 'blocks',
    icon: 'i-lucide-ban',
    badge: {
      // 规则总容量按后端口径统计（拦截词 + FAQ 触发词，含停用项，上限 512）。
      label: `${admin.totalRuleCount.value} / ${PROTECTION_LIMITS.MAX_RULES}`,
      color: 'neutral',
      variant: 'subtle',
      size: 'sm',
    },
  },
  {
    label: 'FAQ',
    value: 'faqs',
    icon: 'i-lucide-message-square-text',
    badge: {
      label: `${admin.faqs.value.length} / ${PROTECTION_LIMITS.MAX_FAQ}`,
      color: 'neutral',
      variant: 'subtle',
      size: 'sm',
    },
  },
])

const statusFilterItems = PROTECTION_STATUS_FILTER_OPTIONS.map((item) => ({ ...item }))
const modeFilterItems = PROTECTION_BLOCK_MODE_FILTER_OPTIONS.map((item) => ({ ...item }))

const blockColumns: TableColumn<ProtectionBlockView>[] = [
  {
    accessorKey: 'phrase',
    header: '短语',
    meta: { class: { th: 'min-w-48', td: 'min-w-48' } },
  },
  {
    accessorKey: 'mode',
    header: '模式',
    meta: { class: { th: 'w-28 whitespace-nowrap', td: 'w-28 whitespace-nowrap' } },
  },
  {
    accessorKey: 'priority',
    header: '优先级',
    meta: { class: { th: 'w-24 whitespace-nowrap', td: 'w-24 whitespace-nowrap' } },
  },
  {
    accessorKey: 'enabled',
    header: '启用',
    meta: { class: { th: 'w-20 whitespace-nowrap', td: 'w-20 whitespace-nowrap' } },
  },
  {
    id: 'actions',
    header: '操作',
    meta: { class: { th: 'w-28 text-right whitespace-nowrap', td: 'w-28 text-right' } },
  },
]

const faqColumns: TableColumn<ProtectionTemplateView>[] = [
  {
    accessorKey: 'templateKey',
    header: '标识',
    meta: { class: { th: 'w-40 whitespace-nowrap', td: 'w-40 whitespace-nowrap' } },
  },
  {
    id: 'aliases',
    header: '触发词',
    meta: { class: { th: 'min-w-48', td: 'min-w-48' } },
  },
  {
    accessorKey: 'answer',
    header: '回复',
    meta: { class: { th: 'min-w-48', td: 'min-w-48' } },
  },
  {
    accessorKey: 'enabled',
    header: '启用',
    meta: { class: { th: 'w-20 whitespace-nowrap', td: 'w-20 whitespace-nowrap' } },
  },
  {
    id: 'actions',
    header: '操作',
    meta: { class: { th: 'w-28 text-right whitespace-nowrap', td: 'w-28 text-right' } },
  },
]

function isTogglingBlock(id: number): boolean {
  return admin.togglingBlockIds.value.includes(id)
}

function isTogglingFaq(id: number): boolean {
  return admin.togglingFaqIds.value.includes(id)
}

function handleSectionChange(value: string | number) {
  if (value === 'blocks' || value === 'faqs') {
    admin.activeSection.value = value as ProtectionSection
  }
}

function handleStatusFilterChange(value: unknown) {
  if (value === 'ALL' || value === 'ENABLED' || value === 'DISABLED') {
    admin.statusFilter.value = value as ProtectionStatusFilter
  }
}

function handleModeFilterChange(value: unknown) {
  if (
    value === 'ALL' ||
    value === PROTECTION_BLOCK_MODE.CONTAINS ||
    value === PROTECTION_BLOCK_MODE.WORD
  ) {
    admin.blockModeFilter.value = value as ProtectionBlockModeFilter
  }
}

function openCreateModal() {
  if (admin.activeSection.value === 'blocks') {
    editingBlock.value = null
    blockModalOpen.value = true
  } else {
    editingFaq.value = null
    faqModalOpen.value = true
  }
}

function openEditBlock(block: ProtectionBlockView) {
  if (admin.isBlockBusy(block.id)) {
    return
  }
  editingBlock.value = block
  blockModalOpen.value = true
}

function openEditFaq(faq: ProtectionTemplateView) {
  if (admin.isFaqBusy(faq.id)) {
    return
  }
  editingFaq.value = faq
  faqModalOpen.value = true
}

function requestDeleteBlock(block: ProtectionBlockView) {
  if (admin.isBlockBusy(block.id)) {
    return
  }
  deleteTarget.value = { kind: 'block', item: block }
}

function requestDeleteFaq(faq: ProtectionTemplateView) {
  if (admin.isFaqBusy(faq.id)) {
    return
  }
  deleteTarget.value = { kind: 'faq', item: faq }
}

function iconTileClass(tone: 'primary' | 'warning' | 'neutral'): string {
  if (tone === 'warning') {
    return 'bg-warning/15 text-warning'
  }
  if (tone === 'primary') {
    return 'bg-primary/10 text-primary'
  }
  return 'bg-elevated text-muted'
}

async function confirmDelete() {
  const target = deleteTarget.value
  if (!target) {
    return
  }
  const result =
    target.kind === 'block'
      ? await admin.removeBlock(target.item)
      : await admin.removeFaq(target.item)
  if (result.ok) {
    deleteTarget.value = null
  }
}

onMounted(() => {
  void admin.loadAll()
})

onBeforeUnmount(() => {
  admin.dispose()
})
</script>

<template>
  <section class="space-y-4" aria-label="数字人保护规则">
    <UAlert
      v-if="admin.loadError.value"
      color="error"
      variant="subtle"
      title="读取保护规则失败"
      :description="admin.loadError.value"
      :actions="[{ label: '重试', onClick: () => void admin.loadAll() }]"
    />

    <div
      v-if="admin.loading.value && !admin.loadedOnce.value"
      class="space-y-4"
      role="status"
      aria-label="正在读取保护规则"
    >
      <div class="grid gap-3 md:grid-cols-2">
        <USkeleton v-for="index in 2" :key="index" class="h-24 rounded-xl" />
      </div>
      <USkeleton class="h-72 rounded-xl" />
    </div>

    <template v-else-if="admin.loadedOnce.value">
      <!-- 内置系统模板：2 列紧凑卡片 -->
      <div v-if="admin.systemTemplates.value.length" class="grid gap-3 md:grid-cols-2">
        <UCard
          v-for="template in admin.systemTemplates.value"
          :key="template.id"
          :ui="{ body: 'p-3.5 sm:p-4' }"
        >
          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2">
                <span
                  class="inline-flex size-7 shrink-0 items-center justify-center rounded-lg"
                  :class="iconTileClass(getSystemTemplateMeta(template.templateKey).tone)"
                >
                  <UIcon :name="getSystemTemplateMeta(template.templateKey).icon" class="size-4" />
                </span>
                <span class="truncate text-sm font-semibold text-highlighted">
                  {{ getSystemTemplateMeta(template.templateKey).label }}
                </span>
                <UBadge
                  color="neutral"
                  variant="subtle"
                  size="sm"
                  icon="i-lucide-lock"
                  class="hidden font-mono sm:inline-flex"
                >
                  {{ template.templateKey }}
                </UBadge>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <span class="font-mono text-xs text-muted tabular-nums">
                  {{ countCodePoints(template.answer) }}/{{
                    PROTECTION_LIMITS.MAX_SYSTEM_ANSWER_LENGTH
                  }}
                </span>
                <UButton
                  icon="i-lucide-pencil"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :disabled="admin.isFaqBusy(template.id)"
                  :aria-label="`编辑${getSystemTemplateMeta(template.templateKey).label}`"
                  @click="editingSystem = template"
                />
              </div>
            </div>
            <p class="line-clamp-2 min-h-10 text-sm text-toned">
              {{ template.answer }}
            </p>
          </div>
        </UCard>
      </div>

      <!-- 统一规则工作区：分段切换 拦截词 / FAQ + 单行筛选工具栏 + UTable -->
      <UCard :ui="{ header: 'px-3.5 py-3 sm:px-4', body: 'p-0 sm:p-0' }">
        <template #header>
          <div class="flex flex-wrap items-center justify-between gap-2.5">
            <UTabs
              :model-value="admin.activeSection.value"
              :items="sectionItems"
              variant="pill"
              size="sm"
              :content="false"
              @update:model-value="handleSectionChange"
            />

            <div class="flex flex-wrap items-center gap-2">
              <UInput
                v-model="admin.keyword.value"
                icon="i-lucide-search"
                size="sm"
                placeholder="筛选规则…"
                aria-label="筛选规则"
                class="w-40 sm:w-48"
              />
              <USelect
                v-if="admin.activeSection.value === 'blocks'"
                :model-value="admin.blockModeFilter.value"
                :items="modeFilterItems"
                size="sm"
                aria-label="按匹配模式筛选"
                class="w-28"
                @update:model-value="handleModeFilterChange"
              />
              <USelect
                :model-value="admin.statusFilter.value"
                :items="statusFilterItems"
                size="sm"
                aria-label="按启用状态筛选"
                class="w-28"
                @update:model-value="handleStatusFilterChange"
              />
              <UButton
                icon="i-lucide-refresh-cw"
                color="neutral"
                variant="outline"
                size="sm"
                :loading="admin.loading.value"
                aria-label="刷新保护规则"
                @click="void admin.loadAll()"
              />
              <UButton icon="i-lucide-plus" size="sm" @click="openCreateModal">
                {{ admin.activeSection.value === 'blocks' ? '新建拦截词' : '新建 FAQ' }}
              </UButton>
            </div>
          </div>
        </template>

        <!-- 拦截词列表 -->
        <div
          v-if="admin.activeSection.value === 'blocks'"
          class="max-h-[28rem] overflow-auto"
          role="region"
          tabindex="0"
          aria-label="拦截词列表"
        >
          <UTable
            sticky="header"
            class="w-full"
            :data="admin.filteredBlocks.value"
            :columns="blockColumns"
            :get-row-id="(row) => String(row.id)"
            :ui="{
              root: 'min-w-full overflow-visible',
              thead: 'bg-elevated/90 backdrop-blur-sm',
              th: 'px-4 py-3 text-xs font-medium text-muted',
              td: 'px-4 py-3 align-middle',
              tr: 'border-b border-default last:border-b-0',
            }"
          >
            <template #empty>
              <div class="flex flex-col items-center gap-2 py-8 text-sm text-muted">
                <span>{{ admin.hasActiveFilters.value ? '无匹配拦截词' : '暂无拦截词' }}</span>
                <UButton
                  v-if="admin.hasActiveFilters.value"
                  size="xs"
                  variant="ghost"
                  color="neutral"
                  @click="admin.resetFilters()"
                >
                  重置筛选
                </UButton>
              </div>
            </template>

            <template #phrase-cell="{ row }">
              <span
                class="font-mono text-xs sm:text-sm"
                :class="row.original.enabled ? 'text-highlighted' : 'text-muted opacity-55'"
              >
                {{ row.original.phrase }}
              </span>
            </template>

            <template #mode-cell="{ row }">
              <UBadge
                :color="PROTECTION_BLOCK_MODE_META[row.original.mode].badgeColor"
                variant="subtle"
                size="sm"
                :class="row.original.enabled ? '' : 'opacity-55'"
              >
                {{ PROTECTION_BLOCK_MODE_META[row.original.mode].label }}
              </UBadge>
            </template>

            <template #priority-cell="{ row }">
              <UBadge
                color="neutral"
                variant="subtle"
                size="sm"
                class="font-mono tabular-nums"
                :class="row.original.enabled ? '' : 'opacity-55'"
              >
                {{ row.original.priority }}
              </UBadge>
            </template>

            <template #enabled-cell="{ row }">
              <USwitch
                :model-value="row.original.enabled"
                :loading="isTogglingBlock(row.original.id)"
                :disabled="admin.isBlockBusy(row.original.id)"
                :aria-label="`切换拦截词 ${row.original.phrase} 启用状态`"
                @update:model-value="void admin.toggleBlock(row.original, $event)"
              />
            </template>

            <template #actions-cell="{ row }">
              <div class="flex items-center justify-end gap-1">
                <UButton
                  icon="i-lucide-pencil"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :disabled="admin.isBlockBusy(row.original.id)"
                  :aria-label="`编辑拦截词 ${row.original.phrase}`"
                  @click="openEditBlock(row.original)"
                />
                <UButton
                  icon="i-lucide-trash-2"
                  color="error"
                  variant="ghost"
                  size="xs"
                  :disabled="admin.isBlockBusy(row.original.id)"
                  :aria-label="`删除拦截词 ${row.original.phrase}`"
                  @click="requestDeleteBlock(row.original)"
                />
              </div>
            </template>
          </UTable>
        </div>

        <!-- FAQ 列表 -->
        <div
          v-else
          class="max-h-[28rem] overflow-auto"
          role="region"
          tabindex="0"
          aria-label="FAQ 列表"
        >
          <UTable
            sticky="header"
            class="w-full"
            :data="admin.filteredFaqs.value"
            :columns="faqColumns"
            :get-row-id="(row) => String(row.id)"
            :ui="{
              root: 'min-w-full overflow-visible',
              thead: 'bg-elevated/90 backdrop-blur-sm',
              th: 'px-4 py-3 text-xs font-medium text-muted',
              td: 'px-4 py-3 align-middle',
              tr: 'border-b border-default last:border-b-0',
            }"
          >
            <template #empty>
              <div class="flex flex-col items-center gap-2 py-8 text-sm text-muted">
                <span>{{ admin.hasActiveFilters.value ? '无匹配 FAQ' : '暂无 FAQ' }}</span>
                <UButton
                  v-if="admin.hasActiveFilters.value"
                  size="xs"
                  variant="ghost"
                  color="neutral"
                  @click="admin.resetFilters()"
                >
                  重置筛选
                </UButton>
              </div>
            </template>

            <template #templateKey-cell="{ row }">
              <UBadge
                color="neutral"
                variant="subtle"
                size="sm"
                class="font-mono"
                :class="row.original.enabled ? '' : 'opacity-55'"
              >
                {{ row.original.templateKey }}
              </UBadge>
            </template>

            <template #aliases-cell="{ row }">
              <div
                class="flex flex-wrap items-center gap-1"
                :class="row.original.enabled ? '' : 'opacity-55'"
              >
                <UBadge
                  v-for="alias in row.original.aliases.slice(0, 2)"
                  :key="alias.phrase"
                  :color="alias.enabled ? 'primary' : 'neutral'"
                  variant="subtle"
                  size="sm"
                  :class="alias.enabled ? '' : 'line-through'"
                >
                  {{ alias.phrase }}
                </UBadge>
                <UBadge
                  v-if="row.original.aliases.length > 2"
                  color="neutral"
                  variant="subtle"
                  size="sm"
                >
                  +{{ row.original.aliases.length - 2 }}
                </UBadge>
                <span v-if="!row.original.aliases.length" class="text-xs text-muted">—</span>
              </div>
            </template>

            <template #answer-cell="{ row }">
              <p
                class="max-w-xs truncate text-xs sm:text-sm"
                :class="row.original.enabled ? 'text-muted' : 'text-muted opacity-55'"
              >
                {{ row.original.answer }}
              </p>
            </template>

            <template #enabled-cell="{ row }">
              <USwitch
                :model-value="row.original.enabled"
                :loading="isTogglingFaq(row.original.id)"
                :disabled="
                  admin.isFaqBusy(row.original.id) ||
                  (!row.original.enabled && !hasEnabledAlias(row.original))
                "
                :title="
                  !row.original.enabled && !hasEnabledAlias(row.original)
                    ? '启用 FAQ 至少需要 1 条启用的触发词'
                    : undefined
                "
                :aria-label="`切换 FAQ ${row.original.templateKey} 启用状态`"
                @update:model-value="void admin.toggleFaq(row.original, $event)"
              />
            </template>

            <template #actions-cell="{ row }">
              <div class="flex items-center justify-end gap-1">
                <UButton
                  icon="i-lucide-pencil"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :disabled="admin.isFaqBusy(row.original.id)"
                  :aria-label="`编辑 FAQ ${row.original.templateKey}`"
                  @click="openEditFaq(row.original)"
                />
                <UButton
                  icon="i-lucide-trash-2"
                  color="error"
                  variant="ghost"
                  size="xs"
                  :disabled="admin.isFaqBusy(row.original.id)"
                  :aria-label="`删除 FAQ ${row.original.templateKey}`"
                  @click="requestDeleteFaq(row.original)"
                />
              </div>
            </template>
          </UTable>
        </div>
      </UCard>
    </template>

    <!-- 系统模板编辑弹窗 -->
    <AgentProtectionSystemModal
      ref="systemModalRef"
      v-model:open="systemModalOpen"
      :template="editingSystem"
      :saving="admin.saving.value"
      :on-submit="admin.saveSystemTemplate"
    />

    <!-- 拦截词新增 / 编辑弹窗 -->
    <AgentProtectionBlockModal
      ref="blockModalRef"
      v-model:open="blockModalOpen"
      :block="editingBlock"
      :saving="admin.saving.value"
      :on-submit="admin.saveBlock"
    />

    <!-- FAQ 新增 / 编辑弹窗 -->
    <AgentProtectionFaqModal
      ref="faqModalRef"
      v-model:open="faqModalOpen"
      :faq="editingFaq"
      :saving="admin.saving.value"
      :on-submit="admin.saveFaq"
    />

    <!-- 轻量删除确认弹窗 -->
    <UModal
      v-model:open="deleteModalOpen"
      :title="deleteTarget?.kind === 'block' ? '删除拦截词？' : '删除 FAQ？'"
      :dismissible="!deletePending"
    >
      <template #body>
        <div v-if="deleteTarget" class="flex flex-wrap items-center gap-2 text-sm text-toned">
          <span>确认删除</span>
          <UBadge color="neutral" variant="subtle" class="font-mono">
            {{
              deleteTarget.kind === 'block'
                ? deleteTarget.item.phrase
                : deleteTarget.item.templateKey
            }}
          </UBadge>
        </div>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="deletePending"
            @click="deleteTarget = null"
          >
            取消
          </UButton>
          <UButton color="error" :loading="deletePending" @click="confirmDelete"> 删除 </UButton>
        </div>
      </template>
    </UModal>
  </section>
</template>
