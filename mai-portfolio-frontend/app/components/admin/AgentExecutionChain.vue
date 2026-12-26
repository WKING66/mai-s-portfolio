<script setup lang="ts">
import type { AgentModelCatalog, AgentModelRoute, AgentModelType } from '../../api/agentSettings'
import { useAgentSettingsApi } from '../../api/agentSettings'
const props = defineProps<{ type: AgentModelType; catalog: AgentModelCatalog }>()
const emit = defineEmits<{ saved: [] }>()
const api = useAgentSettingsApi()
const storedRoute = () =>
  props.catalog.routes.find((route) => route.type === props.type)?.modelIds ?? []
const original = ref([...storedRoute()])
const selected = ref([...original.value])
const pending = ref(false)
const error = ref('')
const query = ref('')
const differs = computed(() => JSON.stringify(selected.value) !== JSON.stringify(original.value))
defineExpose({ dirty: differs, pending, count: computed(() => selected.value.length) })
const changes = computed(
  () =>
    selected.value.filter((id, i) => original.value[i] !== id).length +
    original.value.filter((id) => !selected.value.includes(id)).length,
)
function promote(index: number) {
  const ids = [...selected.value]
  ids.unshift(...ids.splice(index, 1))
  selected.value = ids
}
const providerTitle = (id: number) =>
  props.catalog.providers.find((provider) => provider.id === id)?.title ?? '未知供应商'
const candidates = computed(() =>
  props.catalog.models
    .filter((model) => model.modelType === props.type)
    .map((model) => ({
      ...model,
      label: `${providerTitle(model.modelProviderId)} · ${model.modelNickname}`,
    })),
)
const filtered = computed(() =>
  candidates.value.filter((model) =>
    `${model.label} ${model.modelKey}`
      .toLocaleLowerCase()
      .includes(query.value.trim().toLocaleLowerCase()),
  ),
)
const groups = computed(() =>
  props.catalog.providers
    .map((provider) => ({
      provider,
      models: filtered.value.filter((model) => model.modelProviderId === provider.id),
    }))
    .filter((group) => group.models.length),
)
const ordered = computed(() =>
  selected.value.map((id) => candidates.value.find((model) => model.id === id)),
)
watch(storedRoute, (ids) => {
  // 目录刷新可以带来新的模型，保留管理员尚未保存的候选和预期版本。
  if (!differs.value) {
    original.value = [...ids]
    selected.value = [...ids]
  }
})
function toggle(id: number, checked: boolean) {
  selected.value = checked ? [...selected.value, id] : selected.value.filter((item) => item !== id)
}
function move(index: number, direction: -1 | 1) {
  const target = index + direction
  if (target < 0 || target >= selected.value.length) {
    return
  }
  const ids = [...selected.value]
  const value = ids[index]!
  ids[index] = ids[target]!
  ids[target] = value
  selected.value = ids
}
function reset() {
  original.value = [...storedRoute()]
  selected.value = [...original.value]
  error.value = ''
}
async function save() {
  if (pending.value || !differs.value) {
    return
  }
  pending.value = true
  error.value = ''
  try {
    const route: AgentModelRoute | null = await api.saveRoute(
      props.type,
      [...selected.value],
      [...original.value],
    )
    if (!route) {
      throw new Error('执行链未保存，请稍后重试。')
    }
    original.value = [...route.modelIds]
    selected.value = [...route.modelIds]
    emit('saved')
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '执行链未保存，当前顺序已保留。'
  } finally {
    pending.value = false
  }
}
</script>
<template>
  <fieldset
    :disabled="pending"
    class="grid min-h-0 min-w-0 flex-1 lg:grid-cols-[minmax(290px,0.92fr)_minmax(0,1.18fr)]"
  >
    <aside
      class="max-h-72 min-w-0 overflow-auto border-b border-default bg-muted/30 lg:max-h-none lg:border-r lg:border-b-0"
    >
      <div class="sticky top-0 z-10 h-13 border-b border-default bg-default p-2.5">
        <UInput
          v-model="query"
          placeholder="搜索候选模型、供应商或 ID…"
          aria-label="搜索候选模型"
          class="w-full"
        />
      </div>
      <section v-for="{ provider, models } in groups" :key="provider.id">
        <h3
          class="sticky top-13 z-[1] flex justify-between border-b border-default bg-muted px-3 py-1.5 text-xs font-semibold text-muted"
        >
          {{ provider.title }} <span>{{ models.length }}</span>
        </h3>
        <div
          v-for="model in models"
          :key="model.id"
          class="flex items-center gap-2 border-b border-default px-3 py-2"
          :class="{ 'bg-primary/5': selected.includes(model.id) }"
        >
          <div class="min-w-0 flex-1">
            <p class="truncate text-[13px] font-semibold" :title="model.label">
              <span
                class="mr-1.5 inline-block size-2 rounded-full"
                :class="model.isActive ? 'bg-primary' : 'bg-accented'"
                :title="model.isActive ? '已启用' : '保存链时启用'"
              />{{ model.modelNickname }}
            </p>
            <p class="truncate pl-3.5 font-mono text-[11px] text-muted" :title="model.modelKey">
              {{ model.modelKey }}
            </p>
          </div>
          <UBadge
            v-if="selected.includes(model.id)"
            :color="selected[0] === model.id ? 'primary' : 'info'"
            size="sm"
            variant="subtle"
            >{{ selected[0] === model.id ? '主用' : '备用 #' + selected.indexOf(model.id) }}</UBadge
          >
          <UButton
            v-else
            size="xs"
            variant="outline"
            :aria-label="'加入 ' + model.label"
            @click="toggle(model.id, true)"
            >+ 加入</UButton
          >
        </div>
      </section>
      <p v-if="!groups.length" class="p-4 text-sm text-muted">暂无匹配模型，请先在供应商中添加。</p>
    </aside>
    <section class="min-w-0 overflow-auto">
      <header
        class="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-default bg-default px-4 py-2.5"
      >
        <h2 class="text-sm font-semibold">
          {{ type === 1 ? 'Chat 主备故障转移管线' : 'Embedding 向量执行链' }}
        </h2>
        <span class="mr-auto text-xs text-muted">{{ selected.length }} 顺位</span>
        <template v-if="differs">
          <UButton size="xs" variant="ghost" color="neutral" :disabled="pending" @click="reset"
            >撤销更改</UButton
          >
          <UButton size="xs" :loading="pending" @click="save">{{
            selected.length ? '保存变更 · ' + changes : '保存并暂停此能力'
          }}</UButton> </template
        ><UBadge v-else size="sm" variant="subtle">{{
          selected.length ? '● 已同步生效' : '已暂停'
        }}</UBadge>
      </header>
      <UAlert v-if="error" color="error" variant="subtle" :description="error" class="mt-3" />
      <div class="p-4">
        <span class="inline-block rounded-full border border-default bg-muted/50 px-3 py-1 text-xs"
          ><span class="text-primary">●</span> 请求入口 · 按顺位故障转移</span
        >
        <ol>
          <li v-for="(model, index) in ordered" :key="selected[index]">
            <p class="my-1 ml-4 border-l border-dashed border-accented pl-3 text-[11px] text-muted">
              {{
                index === 0 ? '优先派发首用模型' : '首包前失败 / 超时 → 故障转移至备用 #' + index
              }}
            </p>
            <div
              class="flex flex-wrap items-center gap-2 rounded-xl border p-3"
              :class="
                index === 0
                  ? 'border-primary/60 bg-linear-to-br from-primary/5 to-transparent'
                  : 'border-accented'
              "
            >
              <span
                class="grid size-7 place-items-center rounded-md font-mono text-xs font-semibold"
                :class="index === 0 ? 'bg-primary text-inverted' : 'bg-muted'"
                >{{ String(index + 1).padStart(2, '0') }}</span
              >
              <div class="min-w-0 flex-1 basis-36">
                <p class="truncate text-[13px] font-semibold" :title="model?.modelNickname">
                  <UBadge
                    class="mr-1"
                    size="sm"
                    variant="subtle"
                    :color="index ? 'neutral' : 'primary'"
                    >{{ index ? '备用 #' + index : '主用' }}</UBadge
                  >{{ model?.modelNickname ?? '模型已不存在' }}
                </p>
                <p v-if="model" class="truncate text-xs text-muted">
                  {{ providerTitle(model.modelProviderId) }} ·
                  <span class="font-mono">{{ model.modelKey }}</span>
                </p>
              </div>
              <div class="ml-auto flex items-center">
                <UButton
                  v-if="index"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  @click="promote(index)"
                  >设为主用</UButton
                >
                <UButton
                  size="xs"
                  icon="i-lucide-arrow-up"
                  aria-label="上移候选模型"
                  color="neutral"
                  variant="ghost"
                  :disabled="index === 0"
                  @click="move(index, -1)"
                />
                <UButton
                  size="xs"
                  icon="i-lucide-arrow-down"
                  aria-label="下移候选模型"
                  color="neutral"
                  variant="ghost"
                  :disabled="index === selected.length - 1"
                  @click="move(index, 1)"
                />
                <UButton
                  size="xs"
                  color="error"
                  variant="ghost"
                  aria-label="移出执行链"
                  @click="toggle(selected[index]!, false)"
                  >移出</UButton
                >
              </div>
            </div>
          </li>
        </ol>
        <p
          v-if="!selected.length"
          class="mt-3 rounded-lg border border-dashed border-default p-6 text-center text-sm text-muted"
        >
          此链暂无候选，保存空链后将暂停该能力。
        </p>
      </div>
    </section>
  </fieldset>
</template>
