<script setup lang="ts">
import type { AgentModel, AgentModelType, AgentProvider } from '../../api/agentSettings'
import { useAdminFormLeave } from '../../composables/useAdminFormLeave'
import {
  useAgentConfigCenter,
  type TabDirtyHandler,
  type TabSwitchDecision,
} from '../../composables/useAgentConfigCenter'
import { AGENT_CONFIG_TABS, type AgentConfigTab } from '../../utils/agent/configCenter'
import AgentCatalogDeleteModal from './AgentCatalogDeleteModal.vue'
import AgentExecutionChain from './AgentExecutionChain.vue'
import AgentModelEditor from './AgentModelEditor.vue'
import AgentPromptEditor from './AgentPromptEditor.vue'
import AgentProviderEditor from './AgentProviderEditor.vue'
import AgentProvidersWorkspace from './AgentProvidersWorkspace.vue'
import AgentSiteProtectionPanel from './AgentSiteProtectionPanel.vue'
import AgentUnsavedSwitchModal from './AgentUnsavedSwitchModal.vue'
import AgentWallets from './AgentWallets.vue'

const center = useAgentConfigCenter()

const providerForm = useTemplateRef('providerForm')
const modelForm = useTemplateRef('modelForm')
const executionChain = useTemplateRef('executionChain')
const promptEditor = useTemplateRef('promptEditor')
const siteProtectionPanel = useTemplateRef('siteProtectionPanel')

const forms = computed(() => [
  providerForm.value,
  modelForm.value,
  executionChain.value,
  promptEditor.value,
  siteProtectionPanel.value,
])
const dirty = computed(() => forms.value.some((form) => form?.dirty))
const saving = computed(() =>
  Boolean(
    center.deletePending.value ||
    center.tabSwitchSaving.value ||
    forms.value.some((form) => form?.pending),
  ),
)
const { leaveOpen, decideLeave } = useAdminFormLeave(dirty, saving)

const providerOpen = ref(false)
const providerToEdit = shallowRef<AgentProvider>()
const modelToEdit = shallowRef<{ provider: AgentProvider; model?: AgentModel }>()
const modelOpen = computed({
  get: () => Boolean(modelToEdit.value),
  set: (open: boolean) => {
    if (!open) {
      modelToEdit.value = undefined
    }
  },
})

const showCatalogStatus = computed(
  () => center.activeTab.value === 'providers' || center.activeTab.value === 'routes',
)

const tabButtonRefs = ref<HTMLButtonElement[]>([])

function tabDirtyState(tab: AgentConfigTab): boolean {
  if (tab === 'routes') {
    return Boolean(executionChain.value?.dirty)
  }
  if (tab === 'prompts') {
    return Boolean(promptEditor.value?.dirty)
  }
  if (tab === 'site-protection') {
    return Boolean(siteProtectionPanel.value?.dirty)
  }
  return false
}

function activeTabHandler(): TabDirtyHandler {
  const current = center.activeTab.value
  if (current === 'routes') {
    return {
      isDirty: () => Boolean(executionChain.value?.dirty),
      isPending: () => Boolean(executionChain.value?.pending),
      discard: () => executionChain.value?.discardChanges(),
      save: () => executionChain.value?.saveChanges() ?? Promise.resolve(true),
    }
  }
  if (current === 'prompts') {
    return {
      isDirty: () => Boolean(promptEditor.value?.dirty),
      isPending: () => Boolean(promptEditor.value?.pending),
      discard: () => promptEditor.value?.discardChanges(),
      save: () => promptEditor.value?.saveChanges() ?? Promise.resolve(true),
    }
  }
  if (current === 'site-protection') {
    return {
      isDirty: () => Boolean(siteProtectionPanel.value?.dirty),
      isPending: () => Boolean(siteProtectionPanel.value?.pending),
      discard: () => siteProtectionPanel.value?.discardChanges(),
      save: siteProtectionPanel.value?.canSave
        ? () => siteProtectionPanel.value?.saveChanges() ?? Promise.resolve(true)
        : undefined,
    }
  }
  return {
    isDirty: () => false,
    isPending: () => false,
  }
}

const pendingTabLabel = computed(
  () => AGENT_CONFIG_TABS.find((item) => item.value === center.pendingTab.value)?.label ?? '',
)

const canSaveOnTabSwitch = computed(() => Boolean(activeTabHandler().save))

function selectTab(target: AgentConfigTab) {
  center.requestTabSwitch(target, activeTabHandler())
}

function handleTabKeydown(event: KeyboardEvent, index: number) {
  const total = AGENT_CONFIG_TABS.length
  let nextIndex = -1
  if (event.key === 'ArrowRight') {
    nextIndex = (index + 1) % total
  } else if (event.key === 'ArrowLeft') {
    nextIndex = (index - 1 + total) % total
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = total - 1
  }
  if (nextIndex < 0) {
    return
  }
  event.preventDefault()
  const targetTab = AGENT_CONFIG_TABS[nextIndex]!
  tabButtonRefs.value[nextIndex]?.focus()
  selectTab(targetTab.value)
}

async function handleTabSwitchDecision(decision: TabSwitchDecision) {
  await center.decideTabSwitch(decision, activeTabHandler())
}

function editProvider(provider?: AgentProvider) {
  providerToEdit.value = provider
  providerOpen.value = true
}

function openCreateModel(provider: AgentProvider) {
  modelToEdit.value = { provider }
}

function openEditModel(payload: { provider: AgentProvider; model: AgentModel }) {
  modelToEdit.value = payload
}

async function providerSaved(saved: AgentProvider) {
  providerOpen.value = false
  await center.readCatalog()
  center.selectProvider(saved.id)
}

async function modelSaved() {
  modelToEdit.value = undefined
  await center.readCatalog()
}

function handleJumpToRoute(payload: { model: AgentModel; type: AgentModelType }) {
  center.jumpToRouteForModel(payload.model, payload.type, activeTabHandler())
}

onMounted(() => {
  void center.readCatalog()
})

onBeforeUnmount(() => {
  center.dispose()
})
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-default bg-default shadow-sm"
  >
    <!-- 顶部 5 Tab 导航与全局目录刷新栏 -->
    <header
      class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-default bg-default px-4 sm:px-6"
    >
      <div
        class="-mb-px flex max-w-full min-w-0 items-center gap-1 overflow-x-auto"
        role="tablist"
        aria-label="数字人配置中心标签页"
      >
        <button
          v-for="(item, index) in AGENT_CONFIG_TABS"
          :id="`agent-tab-${item.value}`"
          :key="item.value"
          ref="tabButtonRefs"
          type="button"
          role="tab"
          :aria-selected="center.activeTab.value === item.value"
          :tabindex="center.activeTab.value === item.value ? 0 : -1"
          class="relative inline-flex shrink-0 items-center gap-2 border-b-2 px-3.5 py-3.5 text-sm font-medium whitespace-nowrap transition-colors"
          :class="
            center.activeTab.value === item.value
              ? 'border-primary text-highlighted'
              : 'border-transparent text-muted hover:text-highlighted'
          "
          @click="selectTab(item.value)"
          @keydown="handleTabKeydown($event, index)"
        >
          <UIcon
            :name="item.icon"
            class="size-4 shrink-0"
            :class="center.activeTab.value === item.value ? 'text-primary' : 'text-muted'"
          />
          <span>{{ item.label }}</span>
          <span
            v-if="item.value === 'providers' && center.catalog.value"
            class="rounded-md bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-muted tabular-nums"
          >
            {{ center.catalog.value.models.length }}
          </span>
          <span
            v-if="tabDirtyState(item.value)"
            class="size-2 rounded-full bg-warning"
            aria-label="存在未保存修改"
          />
        </button>
      </div>

      <div v-if="showCatalogStatus" class="flex shrink-0 items-center gap-2 py-2">
        <UButton
          color="neutral"
          variant="outline"
          size="sm"
          icon="i-lucide-refresh-cw"
          :loading="center.loading.value"
          @click="void center.readCatalog()"
        >
          刷新目录
        </UButton>
      </div>
    </header>

    <!-- 工作台主视口体 -->
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        v-if="center.loadError.value && center.activeTab.value !== 'site-protection'"
        class="shrink-0 p-5 sm:px-6"
      >
        <UAlert
          color="error"
          variant="subtle"
          title="读取配置失败"
          :description="center.loadError.value"
          :actions="[{ label: '重试', onClick: () => void center.readCatalog() }]"
        />
      </div>

      <div
        v-if="
          !center.catalog.value &&
          center.loading.value &&
          center.activeTab.value !== 'site-protection' &&
          center.activeTab.value !== 'prompts'
        "
        class="grid flex-1 gap-5 p-6 lg:grid-cols-[310px_minmax(0,1fr)]"
        role="status"
        aria-label="正在读取模型目录"
      >
        <USkeleton class="h-full min-h-64 rounded-xl" />
        <USkeleton class="h-full min-h-64 rounded-xl" />
      </div>

      <template v-if="center.catalog.value">
        <AgentProvidersWorkspace
          v-show="center.activeTab.value === 'providers'"
          :providers="center.catalog.value.providers"
          :filtered-providers="center.filteredProviders.value"
          :selected-provider="center.selectedProvider.value"
          :selected-provider-models="center.selectedProviderModels.value"
          :selected-provider-total-models="center.selectedProviderAllModels.value.length"
          :routes="center.catalog.value.routes"
          :provider-query="center.providerQuery.value"
          :model-query="center.modelQuery.value"
          :model-type-filter="center.modelTypeFilter.value"
          :models-count-for="center.modelsCountFor"
          @update:provider-query="center.providerQuery.value = $event"
          @update:model-query="center.modelQuery.value = $event"
          @update:model-type-filter="center.modelTypeFilter.value = $event"
          @select-provider="center.selectProvider"
          @create-provider="editProvider()"
          @edit-provider="editProvider"
          @delete-provider="center.requestDeleteProvider"
          @create-model="openCreateModel"
          @edit-model="openEditModel"
          @delete-model="center.requestDeleteModel"
          @jump-to-route="handleJumpToRoute"
        />

        <AgentExecutionChain
          v-show="center.activeTab.value === 'routes'"
          ref="executionChain"
          :catalog="center.catalog.value"
          :focus="center.routeFocus.value"
          @saved="void center.readCatalog()"
        />

        <AgentWallets
          v-if="center.visitedTabs.value.wallets"
          v-show="center.activeTab.value === 'wallets'"
          :providers="center.catalog.value.providers"
        />
      </template>

      <AgentPromptEditor
        v-if="center.visitedTabs.value.prompts"
        v-show="center.activeTab.value === 'prompts'"
        ref="promptEditor"
      />

      <AgentSiteProtectionPanel
        v-if="center.visitedTabs.value['site-protection']"
        v-show="center.activeTab.value === 'site-protection'"
        ref="siteProtectionPanel"
      />
    </div>

    <!-- 供应商新增/编辑弹窗 -->
    <UModal
      v-model:open="providerOpen"
      :title="providerToEdit ? '编辑供应商' : '新增供应商'"
      :dismissible="false"
      :close="false"
      :ui="{ content: 'sm:max-w-xl' }"
    >
      <template #body>
        <AgentProviderEditor
          v-if="providerOpen"
          ref="providerForm"
          :provider="providerToEdit"
          @saved="providerSaved"
          @cancel="providerOpen = false"
        />
      </template>
    </UModal>

    <!-- 模型新增/编辑弹窗 -->
    <UModal
      v-model:open="modelOpen"
      :title="modelToEdit?.model ? '编辑模型' : '新增模型'"
      :dismissible="false"
      :close="false"
      :ui="{ content: 'sm:max-w-xl' }"
    >
      <template #body>
        <AgentModelEditor
          v-if="modelToEdit"
          ref="modelForm"
          :model="modelToEdit.model"
          :provider="modelToEdit.provider"
          @saved="modelSaved"
          @cancel="modelToEdit = undefined"
        />
      </template>
    </UModal>

    <!-- 受保护 DELETE 拦截与二次确认弹窗 -->
    <AgentCatalogDeleteModal
      :state="center.deleteModal.value"
      :pending="center.deletePending.value"
      :error="center.deleteError.value"
      :error-kind="center.deleteErrorKind.value"
      @close="center.closeDeleteModal"
      @confirm="void center.confirmDelete()"
      @jump-to-route="handleJumpToRoute"
    />

    <!-- 内部 Tab 未保存修改切换拦截弹窗 -->
    <AgentUnsavedSwitchModal
      :open="Boolean(center.pendingTab.value)"
      :saving="center.tabSwitchSaving.value"
      :can-save="canSaveOnTabSwitch"
      :target-label="pendingTabLabel"
      @decision="void handleTabSwitchDecision($event)"
    />

    <!-- 路由离开未保存提醒弹窗 -->
    <AdminDiscardChanges :open="leaveOpen" @decision="decideLeave" />
  </div>
</template>
