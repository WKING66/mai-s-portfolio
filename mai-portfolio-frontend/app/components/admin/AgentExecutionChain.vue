<script setup lang="ts">
import type { AgentModel, AgentModelCatalog, AgentModelType } from '../../api/agentSettings'
import {
  resolveAgentSettingsErrorMessage,
  shouldRefreshCatalogOnError,
  useAgentSettingsApi,
} from '../../api/agentSettings'
import { useFeedback } from '../../composables/useFeedback'
import {
  countRouteChanges,
  getRouteSceneMeta,
  promoteRoutePrimary,
  reorderRouteIds,
} from '../../utils/agent/configCenter'

const props = defineProps<{
  catalog: AgentModelCatalog
  focus?: { type: AgentModelType; modelId: number | null } | null
}>()
const emit = defineEmits<{ saved: [] }>()

const api = useAgentSettingsApi()
const feedback = useFeedback()

const activeType = ref<AgentModelType>(1)
const poolQuery = ref('')
const highlightedModelId = ref<number | null>(null)
const pending = ref(false)
const errors = ref<Record<AgentModelType, string>>({ 1: '', 2: '' })

function readStoredIds(type: AgentModelType): number[] {
  return [...(props.catalog.routes.find((route) => route.type === type)?.modelIds ?? [])]
}

const originalRoutes = ref<Record<AgentModelType, number[]>>({
  1: readStoredIds(1),
  2: readStoredIds(2),
})
const draftRoutes = ref<Record<AgentModelType, number[]>>({
  1: [...originalRoutes.value[1]],
  2: [...originalRoutes.value[2]],
})

function isSceneDirty(type: AgentModelType): boolean {
  return JSON.stringify(draftRoutes.value[type]) !== JSON.stringify(originalRoutes.value[type])
}

const chatDirty = computed(() => isSceneDirty(1))
const embeddingDirty = computed(() => isSceneDirty(2))
const activeDirty = computed(() => isSceneDirty(activeType.value))
const dirty = computed(() => chatDirty.value || embeddingDirty.value)
const activeChangeCount = computed(() =>
  countRouteChanges(originalRoutes.value[activeType.value], draftRoutes.value[activeType.value]),
)
const activeSceneMeta = computed(() => getRouteSceneMeta(activeType.value))
const activeDraft = computed(() => draftRoutes.value[activeType.value])
const activeError = computed(() => errors.value[activeType.value])

watch(
  () => props.catalog.routes,
  () => {
    // 仅同步尚未修改的场景，保留管理员未保存的草稿与期望基线。
    for (const type of [1, 2] as const) {
      if (!isSceneDirty(type)) {
        const nextIds = readStoredIds(type)
        originalRoutes.value[type] = [...nextIds]
        draftRoutes.value[type] = [...nextIds]
      }
    }
  },
  { deep: true },
)

watch(
  () => props.focus,
  (focus) => {
    if (!focus) {
      highlightedModelId.value = null
      return
    }
    activeType.value = focus.type
    highlightedModelId.value = focus.modelId
  },
  { immediate: true },
)

function providerTitle(providerId: number): string {
  return (
    props.catalog.providers.find((provider) => provider.id === providerId)?.title ?? '未知供应商'
  )
}

function modelById(modelId: number): AgentModel | undefined {
  return props.catalog.models.find((model) => model.id === modelId)
}

const groupedCandidates = computed(() => {
  const query = poolQuery.value.trim().toLocaleLowerCase()
  return props.catalog.providers
    .map((provider) => {
      const models = props.catalog.models.filter((model) => {
        if (model.modelProviderId !== provider.id || model.modelType !== activeType.value) {
          return false
        }
        if (!query) {
          return true
        }
        return `${provider.title} ${model.modelNickname} ${model.modelKey}`
          .toLocaleLowerCase()
          .includes(query)
      })
      return { provider, models }
    })
    .filter((group) => group.models.length > 0)
})

const orderedNodes = computed(() =>
  activeDraft.value.map((modelId) => {
    const model = modelById(modelId)
    return {
      modelId,
      model,
      providerTitle: model ? providerTitle(model.modelProviderId) : '未知供应商',
    }
  }),
)

function positionInActive(modelId: number): number {
  return activeDraft.value.indexOf(modelId)
}

function addCandidate(modelId: number) {
  const current = draftRoutes.value[activeType.value]
  if (current.includes(modelId)) {
    return
  }
  draftRoutes.value[activeType.value] = [...current, modelId]
  errors.value[activeType.value] = ''
}

function removeCandidate(modelId: number) {
  draftRoutes.value[activeType.value] = draftRoutes.value[activeType.value].filter(
    (id) => id !== modelId,
  )
  if (highlightedModelId.value === modelId) {
    highlightedModelId.value = null
  }
  errors.value[activeType.value] = ''
}

function moveNode(index: number, direction: -1 | 1) {
  draftRoutes.value[activeType.value] = reorderRouteIds(
    draftRoutes.value[activeType.value],
    index,
    direction,
  )
}

function promoteNode(index: number) {
  draftRoutes.value[activeType.value] = promoteRoutePrimary(
    draftRoutes.value[activeType.value],
    index,
  )
}

function resetScene(type: AgentModelType) {
  if (isSceneDirty(type)) {
    const stored = readStoredIds(type)
    originalRoutes.value[type] = [...stored]
    draftRoutes.value[type] = [...stored]
  }
  errors.value[type] = ''
}

function discardChanges() {
  resetScene(1)
  resetScene(2)
  highlightedModelId.value = null
}

async function saveScene(type: AgentModelType): Promise<{ ok: boolean; shouldRefresh: boolean }> {
  if (!isSceneDirty(type)) {
    return { ok: true, shouldRefresh: false }
  }
  errors.value[type] = ''
  try {
    const route = await api.saveRoute(
      type,
      [...draftRoutes.value[type]],
      [...originalRoutes.value[type]],
    )
    if (!route) {
      throw new Error('执行链未保存，请稍后重试。')
    }
    originalRoutes.value[type] = [...route.modelIds]
    draftRoutes.value[type] = [...route.modelIds]
    if (
      highlightedModelId.value !== null &&
      !draftRoutes.value[1].includes(highlightedModelId.value) &&
      !draftRoutes.value[2].includes(highlightedModelId.value)
    ) {
      highlightedModelId.value = null
    }
    return { ok: true, shouldRefresh: true }
  } catch (failure) {
    errors.value[type] = resolveAgentSettingsErrorMessage(failure, '执行链未保存，当前顺位已保留。')
    return { ok: false, shouldRefresh: shouldRefreshCatalogOnError(failure) }
  }
}

async function saveActive(): Promise<boolean> {
  const targetType = activeType.value
  if (pending.value || !isSceneDirty(targetType)) {
    return !isSceneDirty(targetType)
  }
  const targetMeta = getRouteSceneMeta(targetType)
  pending.value = true
  let shouldRefresh = false
  try {
    const result = await saveScene(targetType)
    shouldRefresh = result.shouldRefresh
    if (result.ok) {
      feedback.success(`${targetMeta.sceneName}执行链已保存。`)
    }
    return result.ok
  } finally {
    pending.value = false
    if (shouldRefresh) {
      emit('saved')
    }
  }
}

/** 供 Tab 切换「保存并继续」调用：依次保存全部存在未保存修改的执行链场景。 */
async function saveChanges(): Promise<boolean> {
  if (pending.value) {
    return false
  }
  if (!dirty.value) {
    return true
  }
  pending.value = true
  let savedAny = false
  let shouldRefresh = false
  try {
    for (const type of [1, 2] as const) {
      if (!isSceneDirty(type)) {
        continue
      }
      const result = await saveScene(type)
      if (result.shouldRefresh) {
        shouldRefresh = true
      }
      if (!result.ok) {
        activeType.value = type
        return false
      }
      savedAny = true
    }
    if (savedAny) {
      feedback.success('执行链变更已保存并同步生效。')
    }
    return true
  } finally {
    pending.value = false
    if (shouldRefresh) {
      emit('saved')
    }
  }
}

defineExpose({ dirty, pending, discardChanges, saveChanges })
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="模型执行链编排">
    <!-- 顶部操作栏：场景切换 + 右上角撤销/保存（替代底部提示横幅） -->
    <header
      class="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-default bg-default px-5 py-4 sm:px-6"
    >
      <div class="flex min-w-0 max-w-full flex-wrap items-center gap-3">
        <div
          class="flex w-full max-w-full flex-wrap items-center gap-1 rounded-xl border border-default bg-muted/30 p-1 sm:inline-flex sm:w-auto"
          role="group"
          aria-label="执行链场景切换"
        >
          <button
            type="button"
            class="inline-flex min-w-0 max-w-full items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors sm:px-3.5 sm:text-sm"
            :class="
              activeType === 1
                ? 'bg-default text-highlighted shadow-xs'
                : 'text-muted hover:text-highlighted'
            "
            :aria-pressed="activeType === 1"
            @click="activeType = 1"
          >
            <UIcon name="i-lucide-messages-square" class="size-4 shrink-0 text-primary" />
            <span class="truncate">对话回答（CHAT）</span>
            <span class="shrink-0 font-mono text-xs text-muted tabular-nums">
              {{ draftRoutes[1].length }}
            </span>
            <span
              v-if="chatDirty"
              class="size-2 shrink-0 rounded-full bg-warning"
              title="对话回答执行链有未保存修改"
            />
          </button>

          <button
            type="button"
            class="inline-flex min-w-0 max-w-full items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors sm:px-3.5 sm:text-sm"
            :class="
              activeType === 2
                ? 'bg-default text-highlighted shadow-xs'
                : 'text-muted hover:text-highlighted'
            "
            :aria-pressed="activeType === 2"
            @click="activeType = 2"
          >
            <UIcon name="i-lucide-workflow" class="size-4 shrink-0 text-primary" />
            <span class="truncate">向量检索（EMBEDDING）</span>
            <span class="shrink-0 font-mono text-xs text-muted tabular-nums">
              {{ draftRoutes[2].length }}
            </span>
            <span
              v-if="embeddingDirty"
              class="size-2 shrink-0 rounded-full bg-warning"
              title="向量检索执行链有未保存修改"
            />
          </button>
        </div>
      </div>

      <!-- 顶部右侧清晰保存/撤销按钮：有变更高亮可点，无变更克制禁用 -->
      <div class="flex flex-wrap items-center gap-2.5">
        <UBadge
          v-if="!activeDirty"
          color="success"
          variant="subtle"
          size="sm"
          icon="i-lucide-check-circle-2"
        >
          已同步生效
        </UBadge>
        <UBadge v-else color="warning" variant="subtle" size="sm" icon="i-lucide-dot">
          {{ activeChangeCount }} 处未保存变更
        </UBadge>

        <UButton
          color="neutral"
          variant="outline"
          size="sm"
          icon="i-lucide-rotate-ccw"
          :disabled="pending || !activeDirty"
          @click="resetScene(activeType)"
        >
          撤销更改
        </UButton>
        <UButton
          :color="activeDirty ? 'primary' : 'neutral'"
          :variant="activeDirty ? 'solid' : 'soft'"
          size="sm"
          icon="i-lucide-save"
          :loading="pending"
          :disabled="!activeDirty"
          @click="void saveActive()"
        >
          {{ activeDraft.length ? '保存执行链' : '保存并暂停此能力' }}
        </UButton>
      </div>
    </header>

    <!-- 左右分栏：候选模型池 + 主备降级管线画布 -->
    <div
      class="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[320px_minmax(0,1fr)] lg:overflow-hidden xl:grid-cols-[356px_minmax(0,1fr)]"
    >
      <!-- 左侧：候选模型池 -->
      <aside
        class="flex min-h-0 flex-col border-b border-default bg-muted/20 lg:border-r lg:border-b-0"
        aria-label="候选模型池"
      >
        <div
          class="sticky top-0 z-10 space-y-2.5 border-b border-default bg-default/95 p-4 backdrop-blur-sm"
        >
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-sm font-semibold text-highlighted">候选模型池</h2>
            <span class="text-xs text-muted">
              {{ activeType === 1 ? 'Chat 模型' : 'Embedding 模型' }}
            </span>
          </div>
          <UInput
            v-model="poolQuery"
            icon="i-lucide-search"
            size="sm"
            placeholder="搜索供应商、模型名称或 ID…"
            aria-label="搜索候选模型"
            class="w-full"
          />
        </div>

        <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto">
          <div v-if="groupedCandidates.length" class="divide-y divide-default">
            <div v-for="group in groupedCandidates" :key="group.provider.id">
              <div
                class="sticky top-0 z-10 flex items-center justify-between bg-muted/85 px-4 py-2 text-xs font-medium text-muted backdrop-blur-sm"
              >
                <span class="truncate">{{ group.provider.title }}</span>
                <span class="font-mono tabular-nums">{{ group.models.length }}</span>
              </div>
              <ul role="list" class="divide-y divide-default/70">
                <li
                  v-for="model in group.models"
                  :key="model.id"
                  class="flex items-center justify-between gap-3 px-4 py-3 transition-colors"
                  :class="positionInActive(model.id) >= 0 ? 'bg-primary/6' : 'hover:bg-default/70'"
                >
                  <div class="min-w-0 flex-1 space-y-0.5">
                    <div class="flex items-center gap-2">
                      <span
                        class="size-2 shrink-0 rounded-full"
                        :class="model.isActive ? 'bg-success' : 'bg-muted'"
                      />
                      <span class="truncate text-sm font-medium text-highlighted">
                        {{ model.modelNickname }}
                      </span>
                    </div>
                    <p class="truncate pl-4 font-mono text-xs text-muted">
                      {{ model.modelKey }}
                    </p>
                  </div>

                  <UBadge
                    v-if="positionInActive(model.id) >= 0"
                    :color="positionInActive(model.id) === 0 ? 'primary' : 'info'"
                    variant="subtle"
                    size="sm"
                    class="shrink-0"
                  >
                    {{
                      positionInActive(model.id) === 0
                        ? '主模型'
                        : `备用 #${positionInActive(model.id)}`
                    }}
                  </UBadge>
                  <UButton
                    v-else
                    size="xs"
                    variant="soft"
                    icon="i-lucide-plus"
                    :disabled="pending"
                    :aria-label="`将 ${model.modelNickname} 加入执行链`"
                    @click="addCandidate(model.id)"
                  >
                    加入
                  </UButton>
                </li>
              </ul>
            </div>
          </div>
          <p v-else class="px-5 py-10 text-center text-sm text-muted">
            暂无匹配的候选模型，请先在「供应商与模型」中添加。
          </p>
        </div>
      </aside>

      <!-- 右侧：主备降级管线画布 -->
      <section
        class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto bg-default px-5 py-6 sm:px-8"
      >
        <div class="mx-auto max-w-3xl space-y-5">
          <div class="space-y-1.5">
            <h2 class="text-base font-semibold text-highlighted">
              {{ activeSceneMeta.sceneName }}主备执行管线
            </h2>
            <p class="text-sm leading-6 text-muted">
              {{ activeSceneMeta.description }}
              供应商连通测试成功不等于已启用，保存非空执行链后才会实际生效。
            </p>
          </div>

          <UAlert v-if="activeError" color="error" variant="subtle" :description="activeError" />

          <!-- 请求入口胶囊 -->
          <div
            class="inline-flex items-center gap-2 rounded-full border border-default bg-muted/35 px-3.5 py-1.5 text-xs font-medium text-toned"
          >
            <span class="size-2 rounded-full bg-success" />
            <span>请求入口 · 按顺位尝试主备降级</span>
          </div>

          <!-- 空链提示 -->
          <div
            v-if="!orderedNodes.length"
            class="rounded-2xl border border-dashed border-warning/50 bg-warning/8 px-6 py-10 text-center"
          >
            <UIcon name="i-lucide-pause-circle" class="size-8 text-warning" />
            <h3 class="mt-3 text-sm font-semibold text-highlighted">当前执行链暂无候选模型</h3>
            <p class="mt-1.5 text-sm text-muted">
              请从左侧候选池选择模型加入；直接保存空链将暂停当前场景能力。
            </p>
          </div>

          <!-- 主备节点管道卡片 -->
          <ol v-else class="space-y-0" :aria-label="`${activeSceneMeta.sceneName}执行顺位`">
            <li v-for="(node, index) in orderedNodes" :key="node.modelId">
              <!-- 管道连接线与流转说明 -->
              <div class="flex items-center gap-3 py-2 pl-5 text-xs text-muted">
                <span class="h-5 w-px border-l border-dashed border-accented" aria-hidden="true" />
                <span>
                  {{
                    index === 0
                      ? '优先派发主模型'
                      : `主用/前序异常或超时 → 自动降级至备用 #${index}`
                  }}
                </span>
              </div>

              <article
                class="flex flex-wrap items-center justify-between gap-4 rounded-xl border p-4 transition-all sm:p-5"
                :class="[
                  index === 0
                    ? 'border-primary/45 bg-primary/5 shadow-xs'
                    : 'border-default bg-default hover:border-accented',
                  highlightedModelId === node.modelId
                    ? 'ring-2 ring-warning ring-offset-2 ring-offset-default'
                    : '',
                ]"
              >
                <div class="flex min-w-0 flex-1 items-center gap-4">
                  <span
                    class="inline-flex size-9 shrink-0 items-center justify-center rounded-xl font-mono text-sm font-semibold tabular-nums"
                    :class="
                      index === 0
                        ? 'bg-primary text-inverted'
                        : 'border border-default bg-muted/50 text-toned'
                    "
                  >
                    {{ String(index + 1).padStart(2, '0') }}
                  </span>

                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <UBadge
                        :color="index === 0 ? 'primary' : 'neutral'"
                        variant="subtle"
                        size="sm"
                      >
                        {{ index === 0 ? '主模型' : `备用 #${index}` }}
                      </UBadge>
                      <span class="truncate text-sm font-semibold text-highlighted">
                        {{ node.model?.modelNickname ?? '模型已不存在' }}
                      </span>
                      <UBadge
                        v-if="highlightedModelId === node.modelId"
                        color="warning"
                        variant="subtle"
                        size="sm"
                      >
                        待移出解锁删除
                      </UBadge>
                    </div>
                    <p class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                      <span>{{ node.providerTitle }}</span>
                      <span aria-hidden="true">·</span>
                      <code class="truncate font-mono">
                        {{ node.model?.modelKey ?? `#${node.modelId}` }}
                      </code>
                    </p>
                  </div>
                </div>

                <div class="flex shrink-0 flex-wrap items-center gap-1.5">
                  <UButton
                    v-if="index > 0"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    :disabled="pending"
                    :aria-label="`将 ${node.model?.modelNickname ?? node.modelId} 设为主模型`"
                    @click="promoteNode(index)"
                  >
                    设为主用
                  </UButton>
                  <UButton
                    icon="i-lucide-arrow-up"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    :disabled="pending || index === 0"
                    :aria-label="`上移候选模型 ${node.model?.modelNickname ?? node.modelId}`"
                    @click="moveNode(index, -1)"
                  />
                  <UButton
                    icon="i-lucide-arrow-down"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    :disabled="pending || index === orderedNodes.length - 1"
                    :aria-label="`下移候选模型 ${node.model?.modelNickname ?? node.modelId}`"
                    @click="moveNode(index, 1)"
                  />
                  <UButton
                    icon="i-lucide-x"
                    size="xs"
                    color="error"
                    variant="ghost"
                    :disabled="pending"
                    :aria-label="`将 ${node.model?.modelNickname ?? node.modelId} 移出执行链`"
                    @click="removeCandidate(node.modelId)"
                  >
                    移出
                  </UButton>
                </div>
              </article>
            </li>
          </ol>
        </div>
      </section>
    </div>
  </section>
</template>
