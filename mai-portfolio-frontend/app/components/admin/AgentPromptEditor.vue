<script setup lang="ts">
import { useAgentSettingsApi } from '../../api/agentSettings'
import type { AgentPrompt, AgentPromptVersion } from '../../api/agentSettings'
import { useFeedback } from '../../composables/useFeedback'
import AdminFieldLabelHint from './AdminFieldLabelHint.vue'

const api = useAgentSettingsApi()
const feedback = useFeedback()

const prompts = ref<AgentPrompt[]>([])
const selectedId = ref<number>()
const versions = ref<AgentPromptVersion[]>([])
const versionId = ref<number>()
const content = ref('')
const viewMode = ref<'edit' | 'history'>('edit')
const pending = ref(false)
const reading = ref(false)
const error = ref('')
const notice = ref('')
const discardOpen = ref(false)
let afterDiscard: (() => void | Promise<void>) | undefined

const current = computed(() => prompts.value.find((prompt) => prompt.id === selectedId.value))
const preview = computed(() => versions.value.find((version) => version.id === versionId.value))
const active = computed(() =>
  versions.value.find((version) => version.id === current.value?.activeVersionId),
)
const contentId = useId()
const contentHint = computed(
  () =>
    `基于当前生效版本 ${active.value ? `v${active.value.versionNo}` : '初始草稿'} 修改并发布新版本`,
)
const dirty = computed(() => content.value !== (active.value?.content ?? ''))
const busy = computed(() => pending.value || reading.value)

function confirmSwitch(action: () => void | Promise<void>) {
  if (busy.value) {
    return
  }
  if (dirty.value) {
    afterDiscard = action
    discardOpen.value = true
  } else {
    void action()
  }
}

function decideDiscard(discard: boolean) {
  const action = afterDiscard
  discardOpen.value = false
  afterDiscard = undefined
  if (discard) {
    void action?.()
  }
}

function selectPrompt(id: number) {
  if (id === selectedId.value) {
    return
  }
  confirmSwitch(() => {
    selectedId.value = id
    viewMode.value = 'edit'
    return readVersions()
  })
}

function selectVersion(id: number) {
  versionId.value = id
  viewMode.value = 'history'
}

function copyPreviewToEditor() {
  const snapshot = preview.value
  if (!snapshot || busy.value) {
    return
  }
  if (content.value === snapshot.content) {
    viewMode.value = 'edit'
    return
  }
  confirmSwitch(() => {
    content.value = snapshot.content
    viewMode.value = 'edit'
  })
}

function discardChanges() {
  content.value = active.value?.content ?? ''
  error.value = ''
}

let loadVersion = 0
async function readVersions() {
  if (!current.value) {
    return
  }
  const sequence = ++loadVersion
  reading.value = true
  error.value = ''
  versions.value = []
  content.value = ''
  try {
    const response = await api.versions(current.value.id)
    if (sequence !== loadVersion) {
      return
    }
    if (!response) {
      throw new Error('未能读取历史版本，请重试。')
    }
    applyVersions(response.versions)
  } catch (failure) {
    if (sequence === loadVersion) {
      error.value = failure instanceof Error ? failure.message : '读取版本失败。'
    }
  } finally {
    if (sequence === loadVersion) {
      reading.value = false
    }
  }
}

function applyVersions(items: AgentPromptVersion[]) {
  versions.value = items
  versionId.value = current.value?.activeVersionId ?? items[0]?.id
  content.value = active.value?.content ?? ''
}

async function read() {
  if (busy.value) {
    return
  }
  reading.value = true
  error.value = ''
  try {
    const response = await api.prompts()
    if (!response) {
      throw new Error('未能读取 Prompt，请重试。')
    }
    prompts.value = response.prompts
    selectedId.value = response.prompts[0]?.id
    if (selectedId.value) {
      await readVersions()
    }
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '读取 Prompt 失败。'
  } finally {
    reading.value = false
  }
}

function canSubmitChange(publish: boolean): boolean {
  if (!current.value || busy.value) {
    return false
  }
  return publish ? Boolean(content.value.trim()) && dirty.value : Boolean(preview.value)
}

async function change(publish: boolean): Promise<boolean> {
  const prompt = current.value
  if (!prompt || !canSubmitChange(publish)) {
    return publish && !dirty.value
  }
  return runPromptMutation(prompt, publish)
}

function runPromptMutation(prompt: AgentPrompt, publish: boolean): Promise<boolean> {
  if (publish) {
    return runPendingPromptAction(() => publishVersion(prompt))
  }
  const targetVersion = preview.value
  if (!targetVersion) {
    return Promise.resolve(false)
  }
  return runPendingPromptAction(() => activateVersion(prompt, targetVersion))
}

async function runPendingPromptAction(action: () => Promise<void>): Promise<boolean> {
  pending.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
    return true
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '保存失败，当前输入已保留。'
    return false
  } finally {
    pending.value = false
  }
}

async function publishVersion(prompt: AgentPrompt) {
  const draftContent = content.value
  const initialVersionId = versionId.value
  const result = await api.publish(prompt.id, draftContent, prompt.activeVersionId)
  if (!result) {
    throw new Error('发布结果未确认，当前输入已保留。')
  }
  versions.value.unshift(result)
  prompt.activeVersionId = result.id
  if (
    versionId.value === undefined ||
    (viewMode.value === 'edit' && versionId.value === initialVersionId)
  ) {
    versionId.value = result.id
  }
  notice.value = `v${result.versionNo} 已发布并生效。`
  feedback.success(notice.value)
}

async function activateVersion(prompt: AgentPrompt, targetVersion: AgentPromptVersion) {
  const result = await api.activate(prompt.id, targetVersion.id, prompt.activeVersionId)
  if (!result) {
    throw new Error('版本切换结果未确认，请重新读取。')
  }
  const edited = dirty.value
  Object.assign(prompt, result)
  if (!edited) {
    content.value = active.value?.content ?? targetVersion.content
  }
  notice.value = `已切换到 v${targetVersion.versionNo}。`
  feedback.success(notice.value)
}

async function saveChanges(): Promise<boolean> {
  if (!dirty.value) {
    return true
  }
  if (!content.value.trim()) {
    error.value = '提示词内容不能为空。'
    viewMode.value = 'edit'
    return false
  }
  return change(true)
}

defineExpose({ dirty, pending, discardChanges, saveChanges })

onMounted(read)
onBeforeUnmount(() => {
  loadVersion++
})
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="Prompt 模板与版本管理">
    <div
      class="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[300px_minmax(0,1fr)] lg:overflow-hidden xl:grid-cols-[324px_minmax(0,1fr)]"
    >
      <!-- 左侧：提示词模板与版本时间轴 -->
      <aside
        class="flex min-h-0 flex-col border-b border-default bg-muted/20 lg:border-r lg:border-b-0"
        aria-label="提示词模板与历史版本"
      >
        <div
          class="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-default bg-default/95 px-4 py-3.5 backdrop-blur-sm"
        >
          <h2 class="text-sm font-semibold text-highlighted">提示词模板</h2>
          <UButton
            variant="ghost"
            color="neutral"
            size="xs"
            icon="i-lucide-refresh-cw"
            :loading="reading"
            :disabled="pending"
            aria-label="重新读取 Prompt 列表"
            @click="confirmSwitch(read)"
          >
            刷新
          </UButton>
        </div>

        <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto">
          <div class="border-b border-default p-3">
            <ul v-if="prompts.length" role="list" class="space-y-1.5">
              <li v-for="prompt in prompts" :key="prompt.id">
                <button
                  type="button"
                  class="flex w-full flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors"
                  :class="
                    selectedId === prompt.id
                      ? 'border-primary/45 bg-default shadow-xs'
                      : 'border-transparent hover:border-default hover:bg-default/70'
                  "
                  :aria-current="selectedId === prompt.id ? 'true' : undefined"
                  @click="selectPrompt(prompt.id)"
                >
                  <span class="truncate text-sm font-medium text-highlighted">
                    {{ prompt.description || prompt.promptKey }}
                  </span>
                  <span class="truncate font-mono text-xs text-muted">{{ prompt.promptKey }}</span>
                </button>
              </li>
            </ul>
            <p v-else-if="!reading && !error" class="px-2 py-6 text-center text-xs text-muted">
              暂无可配置的 Prompt。
            </p>
          </div>

          <div v-if="current" class="p-3">
            <div class="flex items-center justify-between px-2 pb-2 text-xs font-medium text-muted">
              <span>历史版本</span>
              <span class="font-mono tabular-nums">{{ versions.length }}</span>
            </div>
            <USkeleton v-if="reading" class="h-32 rounded-lg" />
            <ul v-else-if="versions.length" role="list" class="space-y-1.5">
              <li v-for="version in versions" :key="version.id">
                <button
                  type="button"
                  class="flex w-full flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors"
                  :class="
                    viewMode === 'history' && versionId === version.id
                      ? 'border-primary/45 bg-default shadow-xs'
                      : 'border-transparent hover:border-default hover:bg-default/70'
                  "
                  @click="selectVersion(version.id)"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-mono text-xs font-semibold text-highlighted">
                      v{{ version.versionNo }}
                    </span>
                    <UBadge
                      v-if="version.id === current.activeVersionId"
                      color="success"
                      variant="subtle"
                      size="sm"
                    >
                      当前生效
                    </UBadge>
                    <span v-else class="text-xs text-muted">历史快照</span>
                  </div>
                  <span class="text-xs text-muted">
                    {{ new Date(version.createdAt).toLocaleString('zh-CN') }}
                  </span>
                </button>
              </li>
            </ul>
            <p v-else class="px-2 py-6 text-center text-xs text-muted">暂无历史版本</p>
          </div>
        </div>
      </aside>

      <!-- 右侧：宽松编辑发布区 / 历史快照对比区 -->
      <section class="flex min-h-0 flex-1 flex-col bg-default lg:overflow-hidden">
        <header
          class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-default bg-default px-5 py-4 sm:px-6"
        >
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="truncate text-base font-semibold text-highlighted">
                {{ current ? current.description || current.promptKey : 'Prompt 版本管理' }}
              </h2>
              <UBadge v-if="active" color="success" variant="subtle" size="sm">
                当前生效 v{{ active.versionNo }}
              </UBadge>
              <UBadge v-if="dirty" color="warning" variant="subtle" size="sm">未发布草稿</UBadge>
            </div>
            <p class="text-xs text-muted">
              发布新版本或切回历史版本后，新会话轮次即按生效内容运行。
            </p>
          </div>

          <div
            v-if="current"
            class="inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-default bg-muted/30 p-1"
            role="group"
            aria-label="Prompt 视图切换"
          >
            <button
              type="button"
              class="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
              :class="
                viewMode === 'edit'
                  ? 'bg-default text-highlighted shadow-xs'
                  : 'text-muted hover:text-highlighted'
              "
              :aria-pressed="viewMode === 'edit'"
              @click="viewMode = 'edit'"
            >
              编辑与发布
            </button>
            <button
              type="button"
              class="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
              :class="
                viewMode === 'history'
                  ? 'bg-default text-highlighted shadow-xs'
                  : 'text-muted hover:text-highlighted'
              "
              :aria-pressed="viewMode === 'history'"
              @click="viewMode = 'history'"
            >
              历史快照{{ preview ? ` (v${preview.versionNo})` : '' }}
            </button>
          </div>
        </header>

        <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-8">
          <div class="mx-auto max-w-4xl space-y-5">
            <UAlert v-if="error" color="error" variant="subtle" :description="error" />
            <UAlert v-if="notice" color="success" variant="subtle" :description="notice" />
            <USkeleton v-if="reading" class="h-72 rounded-xl" />

            <!-- 编辑与发布新版本 -->
            <form
              v-else-if="current && viewMode === 'edit'"
              class="space-y-5"
              @submit.prevent="void change(true)"
            >
              <div>
                <div class="mb-1 flex items-center justify-between gap-2">
                  <AdminFieldLabelHint :for-id="contentId" label="提示词正文" :hint="contentHint" />
                </div>
                <UFormField
                  :description="contentHint"
                  :ui="{ description: 'sr-only', container: 'mt-0' }"
                >
                  <UTextarea
                    :id="contentId"
                    v-model="content"
                    :rows="15"
                    :maxlength="2000"
                    required
                    :disabled="pending"
                    class="w-full"
                  />
                </UFormField>
              </div>

              <div
                class="flex flex-wrap items-center justify-between gap-3 border-t border-default pt-4"
              >
                <span class="font-mono text-xs text-muted tabular-nums">
                  {{ content.length }} / 2000 字符
                </span>
                <div class="flex flex-wrap items-center gap-2">
                  <UButton
                    color="neutral"
                    variant="outline"
                    size="sm"
                    icon="i-lucide-rotate-ccw"
                    :disabled="pending || !dirty"
                    @click="discardChanges"
                  >
                    撤销修改
                  </UButton>
                  <UButton
                    type="submit"
                    size="sm"
                    icon="i-lucide-upload"
                    :loading="pending"
                    :disabled="!content.trim() || content === active?.content"
                  >
                    发布新版本
                  </UButton>
                </div>
              </div>
            </form>

            <!-- 历史版本快照预览与回滚 -->
            <div v-else-if="current && viewMode === 'history'" class="space-y-5">
              <div
                class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-default bg-muted/25 px-4 py-3"
              >
                <div class="space-y-0.5 text-xs text-muted">
                  <p class="text-sm font-semibold text-highlighted">
                    {{ preview ? `版本 v${preview.versionNo}` : '暂无历史版本' }}
                  </p>
                  <p v-if="preview">
                    创建于 {{ new Date(preview.createdAt).toLocaleString('zh-CN') }} ·
                    切换后下一轮生效
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <UButton
                    variant="outline"
                    color="neutral"
                    size="sm"
                    icon="i-lucide-copy"
                    :disabled="busy || !preview"
                    @click="copyPreviewToEditor"
                  >
                    载入编辑器
                  </UButton>
                  <UButton
                    variant="soft"
                    size="sm"
                    icon="i-lucide-history"
                    :loading="pending"
                    :disabled="pending || !preview || preview.id === current.activeVersionId"
                    @click="void change(false)"
                  >
                    {{ preview ? `将 v${preview.versionNo} 设为生效版本` : '设为生效版本' }}
                  </UButton>
                </div>
              </div>

              <pre
                class="min-h-64 overflow-x-auto whitespace-pre-wrap break-words rounded-xl border border-default bg-muted/30 p-5 font-sans text-sm leading-7 text-highlighted"
                >{{ preview?.content ?? '暂无内容' }}</pre>
            </div>
          </div>
        </div>
      </section>
    </div>

    <AdminDiscardChanges :open="discardOpen" @decision="decideDiscard" />
  </section>
</template>
