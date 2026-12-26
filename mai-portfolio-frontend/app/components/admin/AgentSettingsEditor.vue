<script setup lang="ts">
import { shouldRefreshCatalog, useAgentSettingsApi } from '../../api/agentSettings'
import type { AgentModel, AgentModelCatalog, AgentProvider } from '../../api/agentSettings'
import AgentProviderEditor from './AgentProviderEditor.vue'
import AgentModelEditor from './AgentModelEditor.vue'
import AgentExecutionChain from './AgentExecutionChain.vue'
import AgentModelTest from './AgentModelTest.vue'
import AgentPromptEditor from './AgentPromptEditor.vue'
import AgentWallets from './AgentWallets.vue'
import AgentSiteSettings from './AgentSiteSettings.vue'
import AgentProtectionEditor from './AgentProtectionEditor.vue'
import { useAdminFormLeave } from '../../composables/useAdminFormLeave'
defineProps<{ contained: boolean }>()
type EditorState = { dirty: boolean; pending: boolean }
const providerForm = useTemplateRef<EditorState>('providerForm')
const modelForm = useTemplateRef<EditorState>('modelForm')
const chatChain = useTemplateRef<EditorState & { count: number }>('chatChain')
const embeddingChain = useTemplateRef<EditorState & { count: number }>('embeddingChain')
const promptEditor = useTemplateRef<EditorState>('promptEditor')
const siteSettings = useTemplateRef<EditorState>('siteSettings')
const protectionEditor = useTemplateRef<EditorState & { ruleCount?: number }>('protectionEditor')
const forms = computed(() => [
  providerForm.value,
  modelForm.value,
  chatChain.value,
  embeddingChain.value,
  promptEditor.value,
  siteSettings.value,
  protectionEditor.value,
])
const dirty = computed(() => forms.value.some((form) => form?.dirty))
const deleting = ref(false)
const saving = computed(() => deleting.value || forms.value.some((form) => form?.pending))
const { leaveOpen, decideLeave } = useAdminFormLeave(dirty, saving)
const api = useAgentSettingsApi()
const catalog = shallowRef<AgentModelCatalog | null>(null)
const pending = ref(false)
const error = ref('')
let reloadRequested = false
let disposed = false
const scene = ref<1 | 2>(1)
const tab = ref('providers')
const nextTab = ref('')
function switchTab(value: string | number) {
  if (saving.value || value === tab.value) {
    return
  }
  if (dirty.value) {
    nextTab.value = String(value)
  } else {
    tab.value = String(value)
  }
}

// 只有确认放弃后才卸载当前面板，取消时原表单及版本基线不变。
function decideTab(discard: boolean) {
  if (discard && nextTab.value) {
    tab.value = nextTab.value
  }
  nextTab.value = ''
}

const tabs = [
  { label: '供应商与模型', value: 'providers', icon: 'i-lucide-boxes' },
  { label: '执行链', value: 'routes', icon: 'i-lucide-workflow' },
  { label: '钱包', value: 'wallets', icon: 'i-lucide-wallet' },
  { label: 'Prompt', value: 'prompts', icon: 'i-lucide-text-cursor-input' },
  { label: '站点与保护', value: 'site', icon: 'i-lucide-sliders-horizontal' },
]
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
const modelsFor = (id: number) =>
  catalog.value?.models.filter((model) => model.modelProviderId === id) ?? []
const selectedId = ref<number>()
const provider = computed(() => {
  const providers = catalog.value?.providers
  return providers?.find((item) => item.id === selectedId.value) ?? providers?.[0]
})
const activeChains = computed(
  () => catalog.value?.routes.filter((route) => route.modelIds.length).length,
)
const ruleCount = ref<number>()
watch(
  () => protectionEditor.value?.ruleCount,
  (count) => {
    if (count !== undefined) {
      ruleCount.value = count
    }
  },
)
async function read() {
  if (pending.value) {
    reloadRequested = true
    return
  }
  pending.value = true
  error.value = ''
  try {
    const result = await api.read()
    if (!result) {
      throw new Error('未能读取模型目录，请重试。')
    }
    if (canApplyCatalog()) {
      catalog.value = result
    }
  } catch (failure) {
    if (canApplyCatalog()) {
      error.value = failure instanceof Error ? failure.message : '配置中心暂不可用。'
    }
  } finally {
    pending.value = false
    flushReload()
  }
}

function canApplyCatalog() {
  return !reloadRequested && !disposed
}

function flushReload() {
  if (reloadRequested && !disposed) {
    reloadRequested = false
    void read()
  }
}

function editProvider(provider?: AgentProvider) {
  providerToEdit.value = provider
  providerOpen.value = true
}
async function providerSaved() {
  providerOpen.value = false
  await read()
}
async function modelSaved() {
  modelToEdit.value = undefined
  await read()
}
const toast = useToast()
const removal = shallowRef<{ kind: '供应商' | '模型'; id: number; name: string }>()
function deleteErrorMessage(failure: unknown) {
  return failure instanceof Error ? failure.message : '请稍后再试。'
}

async function confirmDelete() {
  const target = removal.value
  if (!target || deleting.value) {
    return
  }
  deleting.value = true
  try {
    const result =
      target.kind === '模型'
        ? await api.deleteModel(target.id)
        : await api.deleteProvider(target.id)
    if (!result?.deleted) {
      throw new Error('未能确认删除结果，请刷新目录。')
    }
    toast.add({ title: target.kind + '已删除', color: 'success' })
  } catch (failure) {
    // 后端消息包含引用链或剩余模型数，刷新目录时仍保留具体原因。
    toast.add({
      title: '删除未完成',
      description: deleteErrorMessage(failure),
      color: 'error',
    })
    if (!shouldRefreshCatalog(failure)) {
      return
    }
  } finally {
    deleting.value = false
    removal.value = undefined
  }
  await read()
}
onMounted(read)
onBeforeUnmount(() => {
  disposed = true
})
</script>
<template>
  <div
    class="workbench flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border bg-default shadow-sm"
    :class="{ contained }"
  >
    <div class="ribbon flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
      <div class="flex flex-wrap items-center gap-y-1 divide-x divide-default text-xs text-muted">
        <span class="pr-3"
          >供应商 <strong>{{ catalog?.providers.length ?? '—' }}</strong></span
        >
        <span class="px-3"
          >模型 <strong>{{ catalog?.models.length ?? '—' }}</strong></span
        >
        <span class="inline-flex items-center gap-1.5 pl-3">
          <span
            v-if="catalog"
            class="size-1.5 rounded-full"
            :class="activeChains === 2 ? 'bg-success' : 'bg-warning'"
          />
          已配置执行链 <strong>{{ activeChains ?? '—' }}/2</strong>
        </span>
      </div>
      <div v-if="tab === 'providers' || tab === 'routes'" class="flex gap-2">
        <UButton
          size="sm"
          color="neutral"
          variant="ghost"
          icon="i-lucide-refresh-cw"
          :loading="pending"
          @click="read"
          >刷新目录</UButton
        >
        <UButton v-if="tab === 'providers'" size="sm" icon="i-lucide-plus" @click="editProvider()"
          >添加供应商</UButton
        >
      </div>
    </div>
    <div class="shrink-0 overflow-x-auto overflow-y-hidden border-b border-default">
      <UTabs
        :model-value="tab"
        activation-mode="manual"
        :items="tabs"
        :content="false"
        variant="link"
        class="w-max px-3"
        :ui="{
          list: 'mb-0 gap-2 border-b-0',
          indicator: 'bottom-0 h-[2px]',
          trigger: 'grow-0 px-2 py-3',
        }"
        @update:model-value="switchTab"
      >
        <template #trailing="{ item }">
          <span v-if="item.value === 'providers' && catalog" class="count">{{
            catalog.models.length
          }}</span>
          <span v-if="item.value === 'site' && ruleCount !== undefined" class="count">{{
            ruleCount
          }}</span>
          <span v-if="item.value === tab && dirty" class="size-1.5 rounded-full bg-warning"
            ><span class="sr-only">未保存</span></span
          >
        </template>
      </UTabs>
    </div>
    <div
      class="min-h-0 flex-1 overflow-auto"
      :class="{ 'flex flex-col': contained && tab === 'providers' }"
    >
      <UAlert
        v-if="error && tab !== 'site'"
        class="m-4 w-auto shrink-0"
        color="error"
        variant="subtle"
        title="读取配置失败"
        :description="error"
        :actions="[{ label: '重试', onClick: read }]"
      />
      <div
        v-if="!catalog && pending && tab !== 'site'"
        class="grid shrink-0 gap-5 p-4 xl:grid-cols-2"
        role="status"
        aria-label="正在读取模型目录"
      >
        <USkeleton v-for="index in 2" :key="index" class="h-64 rounded-xl" />
      </div>
      <template v-if="catalog">
        <section v-if="tab === 'providers'" class="split">
          <div v-if="!provider" class="col-span-full self-center p-8 text-center">
            <UIcon name="i-lucide-boxes" class="size-9 text-primary" />
            <h2 class="mt-3 font-semibold">连接你的第一个供应商</h2>
            <p class="mt-2 text-sm text-muted">添加接入信息，配置模型，再加入执行链。</p>
            <UButton class="mt-5" icon="i-lucide-plus" @click="editProvider()">添加供应商</UButton>
          </div>
          <template v-else>
            <aside class="master">
              <h2 class="px-4 py-3 text-xs font-medium text-muted">
                供应商 · {{ catalog.providers.length }}
              </h2>
              <div
                v-for="item in catalog.providers"
                :key="item.id"
                class="mx-2 mb-1 flex items-center rounded-lg border px-2"
                :class="
                  provider.id === item.id
                    ? 'border-primary/25 bg-primary/8'
                    : 'border-transparent hover:bg-muted'
                "
              >
                <button
                  type="button"
                  class="min-w-0 flex-1 py-2.5 text-left"
                  :aria-pressed="provider.id === item.id"
                  @click="selectedId = item.id"
                >
                  <span class="flex items-center gap-2 text-sm font-medium">
                    <span
                      class="size-1.5 shrink-0 rounded-full"
                      :class="item.keyConfigured ? 'bg-success' : 'bg-warning'"
                      ><span class="sr-only">{{
                        item.keyConfigured ? '密钥已配置' : '待配置密钥'
                      }}</span></span
                    >
                    <span class="truncate" :title="item.title">{{ item.title }}</span>
                  </span>
                  <span class="mt-1 flex gap-2 pl-3.5 font-mono text-xs text-muted"
                    ><span class="truncate">{{ item.providerCode }}</span
                    ><span class="shrink-0">{{ modelsFor(item.id).length }} 模型</span></span
                  >
                </button>
                <UButton
                  size="xs"
                  icon="i-lucide-settings-2"
                  variant="ghost"
                  color="neutral"
                  :aria-label="`编辑 ${item.title} 接入信息`"
                  @click="editProvider(item)"
                />
                <UButton
                  size="xs"
                  icon="i-lucide-trash-2"
                  color="error"
                  variant="ghost"
                  :aria-label="'删除供应商 ' + item.title"
                  @click="removal = { kind: '供应商', id: item.id, name: item.title }"
                />
              </div>
            </aside>
            <article :key="provider.id" class="detail min-w-0">
              <header class="space-y-2 px-4 py-3">
                <div class="flex flex-wrap items-center gap-2">
                  <h2 class="truncate font-semibold">{{ provider.title }}</h2>
                  <UBadge color="neutral" variant="subtle" size="sm">OpenAI 兼容</UBadge>
                  <UBadge
                    :color="provider.keyConfigured ? 'success' : 'warning'"
                    variant="subtle"
                    size="sm"
                    >{{ provider.keyConfigured ? '密钥已配置' : '待配置密钥' }}</UBadge
                  >
                  <span v-if="provider.walletKey" class="truncate font-mono text-xs text-muted"
                    >钱包 · {{ provider.walletKey }}</span
                  >
                </div>
                <p class="truncate font-mono text-xs text-muted" :title="provider.baseUrl">
                  {{ provider.baseUrl }}
                </p>
              </header>
              <div class="toolbar flex items-center justify-between border-y px-4 py-1.5">
                <h3 class="text-xs font-medium">模型列表 · {{ modelsFor(provider.id).length }}</h3>
                <UButton
                  icon="i-lucide-plus"
                  variant="ghost"
                  size="sm"
                  @click="modelToEdit = { provider }"
                  >添加模型</UButton
                >
              </div>
              <ul class="divide-y divide-default">
                <li
                  v-for="model in modelsFor(provider.id)"
                  :key="model.id"
                  class="flex flex-wrap items-center gap-2 px-4 py-2.5 hover:bg-muted/50"
                >
                  <span
                    class="size-2 shrink-0 rounded-full"
                    :class="model.isActive ? 'bg-success' : 'bg-muted'"
                  />
                  <div class="min-w-0 flex-1 basis-32">
                    <p class="truncate text-sm font-medium">{{ model.modelNickname }}</p>
                    <p class="mt-1 truncate font-mono text-xs text-muted">{{ model.modelKey }}</p>
                  </div>
                  <AgentModelTest
                    :model="model"
                    :provider-revision="provider.revision"
                    class="max-w-full sm:max-w-[42%]"
                  />
                  <UBadge color="neutral" variant="subtle" size="sm">{{
                    model.modelType === 1 ? 'Chat' : 'Embedding'
                  }}</UBadge
                  ><UButton
                    icon="i-lucide-pencil"
                    color="neutral"
                    variant="ghost"
                    :aria-label="`编辑模型 ${model.modelNickname}`"
                    @click="modelToEdit = { provider, model }"
                  />
                  <UButton
                    icon="i-lucide-trash-2"
                    color="error"
                    variant="ghost"
                    :aria-label="'删除模型 ' + model.modelNickname"
                    @click="removal = { kind: '模型', id: model.id, name: model.modelNickname }"
                  />
                </li>
              </ul>
              <p v-if="!modelsFor(provider.id).length" class="px-5 py-6 text-sm text-muted">
                添加该供应商支持的对话或向量模型。
              </p>
            </article>
          </template>
        </section>
        <section v-if="tab === 'routes'" class="flex flex-col lg:h-full">
          <div
            class="flex flex-wrap items-center justify-between gap-2 border-b border-default px-4 py-2"
          >
            <div
              role="group"
              aria-label="执行链场景切换"
              class="flex rounded-lg border border-default bg-muted p-0.5"
            >
              <button
                v-for="entry in [1, 2] as const"
                :key="entry"
                type="button"
                :aria-pressed="scene === entry"
                class="rounded-md px-2.5 py-1 text-xs font-medium aria-pressed:bg-default aria-pressed:shadow-sm"
                @click="scene = entry"
              >
                {{ entry === 1 ? 'Chat 对话回复' : 'Embedding 向量化' }}
                <span class="text-muted">{{
                  (entry === 1 ? chatChain : embeddingChain)?.count
                }}</span>
                <span
                  v-if="(entry === 1 ? chatChain : embeddingChain)?.dirty"
                  aria-label="未保存"
                  class="text-warning"
                  >●</span
                >
              </button>
            </div>
            <span class="text-xs text-muted">{{
              scene === 1
                ? '仅在首段正文输出前故障切备，避免拼接不同回答'
                : '链中模型的标识与有效输出维度须一致，保存时整链校验。'
            }}</span>
          </div>
          <AgentExecutionChain
            v-show="scene === 1"
            ref="chatChain"
            :type="1"
            :catalog="catalog"
            @saved="read"
          /><AgentExecutionChain
            v-show="scene === 2"
            ref="embeddingChain"
            :type="2"
            :catalog="catalog"
            @saved="read"
          />
        </section>
        <AgentPromptEditor v-if="tab === 'prompts'" ref="promptEditor" />
        <KeepAlive
          ><AgentWallets v-if="tab === 'wallets'" :providers="catalog.providers"
        /></KeepAlive>
      </template>
      <template v-if="tab === 'site'">
        <AgentSiteSettings ref="siteSettings" />
        <AgentProtectionEditor ref="protectionEditor" />
      </template>
    </div>
    <AdminDiscardChanges :open="!!nextTab" @decision="decideTab" />
    <UModal
      v-if="removal"
      open
      :dismissible="!deleting"
      :close="false"
      :title="'删除' + removal.kind + '？'"
      :description="'将永久删除「' + removal.name + '」，此操作无法撤销。'"
      @update:open="!$event && !deleting && (removal = undefined)"
    >
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="deleting"
            @click="removal = undefined"
            >取消</UButton
          >
          <UButton color="error" :disabled="deleting" :loading="deleting" @click="confirmDelete"
            >确认删除</UButton
          >
        </div>
      </template>
    </UModal>
    <UModal
      v-model:open="providerOpen"
      :title="providerToEdit ? '编辑供应商' : '添加供应商'"
      :ui="{ content: 'sm:max-w-2xl' }"
      :dismissible="false"
      :close="false"
      ><template #body
        ><AgentProviderEditor
          v-if="providerOpen"
          ref="providerForm"
          :provider="providerToEdit"
          @saved="providerSaved"
          @cancel="providerOpen = false" /></template
    ></UModal>
    <UModal
      v-model:open="modelOpen"
      :title="modelToEdit?.model ? '编辑模型' : '添加模型'"
      :ui="{ content: 'sm:max-w-2xl' }"
      :dismissible="false"
      :close="false"
      ><template #body
        ><AgentModelEditor
          v-if="modelToEdit"
          ref="modelForm"
          :model="modelToEdit.model"
          :provider="modelToEdit.provider"
          @saved="modelSaved"
          @cancel="modelToEdit = undefined" /></template
    ></UModal>
    <AdminDiscardChanges :open="leaveOpen" @decision="decideLeave" />
  </div>
</template>

<style scoped>
.workbench {
  --line: color-mix(in srgb, var(--site-line) 76%, transparent);
  --secondary: color-mix(in srgb, var(--ui-bg-muted) 55%, var(--ui-bg));
  border-color: var(--site-line);
}
.ribbon,
.master,
.toolbar {
  background: var(--secondary);
  border-color: var(--line);
  flex-shrink: 0;
}
.ribbon strong,
.count {
  font: 600 0.75rem var(--font-mono);
  color: var(--ui-text-highlighted);
}
.count {
  background: var(--ui-bg-muted);
  border-radius: 5px;
  padding: 1px 5px;
}
.master {
  border-bottom: 1px solid var(--line);
  padding-bottom: 0.5rem;
}
.contained .split {
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}
.contained .master {
  border-right: 1px solid var(--line);
  border-bottom: 0;
}
.contained .master,
.contained .detail {
  overflow: auto;
}
.contained .toolbar {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
