<script setup lang="ts">
import {
  AGENT_SETTINGS_HTTP_STATUS,
  useAgentSettingsApi,
  type AgentSitePolicy,
} from '../../api/agentSettings'
import { ApiRequestError } from '../../api/request'
import { useFeedback } from '../../composables/useFeedback'

const api = useAgentSettingsApi()
const feedback = useFeedback()
const saved = shallowRef<Awaited<ReturnType<typeof api.readSite>>>(null)
const draft = ref<AgentSitePolicy>()
const reading = ref(false)
const pending = ref(false)
const discardOpen = ref(false)
const error = ref('')
const fields = [
  { key: 'globalWindowHours', label: '全站滚动窗口（小时）' },
  { key: 'globalRequestLimit', label: '全站窗口内最多受理轮次' },
  { key: 'visitorDailyTurnLimit', label: '匿名访客 24 小时轮次上限' },
  { key: 'accountDailyTurnLimit', label: '登录账号 24 小时轮次上限' },
] as const
const dirty = computed(() =>
  Boolean(
    saved.value &&
    draft.value &&
    (draft.value.agentEnabled !== saved.value.agentEnabled ||
      fields.some(({ key }) => draft.value?.[key] !== saved.value?.[key])),
  ),
)
defineExpose({ dirty, pending })

function apply(result: NonNullable<typeof saved.value>) {
  error.value = ''
  saved.value = result
  const {
    agentEnabled,
    globalWindowHours,
    globalRequestLimit,
    visitorDailyTurnLimit,
    accountDailyTurnLimit,
  } = result
  draft.value = {
    agentEnabled,
    globalWindowHours,
    globalRequestLimit,
    visitorDailyTurnLimit,
    accountDailyTurnLimit,
  }
}

async function read() {
  if (reading.value || pending.value) {
    return
  }
  reading.value = true
  error.value = ''
  try {
    const result = await api.readSite()
    if (!result) {
      throw new Error('未能读取站点设置。')
    }
    apply(result)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '读取站点设置失败。'
  } finally {
    reading.value = false
  }
}

const canSave = computed(() => dirty.value && !reading.value && !pending.value)

async function save() {
  const policy = draft.value
  const previous = saved.value
  if (!policy || !previous || !canSave.value) {
    return
  }
  if (fields.some(({ key }) => !Number.isSafeInteger(policy[key]) || policy[key] < 1)) {
    error.value = '窗口小时数和轮次上限均须为正整数。'
    return
  }
  pending.value = true
  error.value = ''
  try {
    const result = await api.saveSite(policy, previous.updatedAt)
    if (!result) {
      throw new Error('保存结果未确认。')
    }
    apply(result)
    feedback.success('站点设置已保存。')
  } catch (failure) {
    showSaveError(failure)
  } finally {
    pending.value = false
  }
}

function showSaveError(failure: unknown) {
  let reason = '保存站点设置失败。'
  if (
    failure instanceof ApiRequestError &&
    failure.status === AGENT_SETTINGS_HTTP_STATUS.CONFLICT
  ) {
    reason = '站点设置已被更新。请核对当前输入后重新读取最新设置。'
  } else if (failure instanceof Error) {
    reason = failure.message
  }
  error.value = `${reason} 当前输入已保留。`
}

function refresh() {
  if (dirty.value) {
    discardOpen.value = true
  } else {
    void read()
  }
}

function decideDiscard(discard: boolean) {
  discardOpen.value = false
  if (discard) {
    void read()
  }
}

onMounted(read)
</script>

<template>
  <section class="space-y-4 px-4 pb-4 border-b border-default">
    <div
      class="-mx-4 flex flex-wrap items-center justify-between gap-3 border-b border-default bg-muted/40 px-4 py-3"
    >
      <div>
        <h2 class="font-semibold">站点与限额</h2>
        <p class="mt-1 text-xs leading-5 text-muted">
          控制站点是否开放 AI 向导，以及开放后的请求上限。
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-refresh-cw"
          :loading="reading"
          :disabled="pending"
          @click="refresh"
          >重新读取</UButton
        >
        <UButton
          v-if="saved"
          variant="ghost"
          color="neutral"
          :disabled="!dirty || reading || pending"
          @click="apply(saved)"
          >撤销更改</UButton
        >
        <UButton
          v-if="draft"
          type="submit"
          form="agent-site-policy"
          :loading="pending"
          :disabled="!dirty || reading"
          >保存站点设置</UButton
        >
      </div>
    </div>
    <UAlert v-if="error" color="error" variant="subtle" :description="error" />
    <USkeleton v-if="reading && !draft" class="h-56 rounded-lg" />
    <form v-if="draft" id="agent-site-policy" class="space-y-3" @submit.prevent="save">
      <fieldset class="space-y-3" :disabled="reading || pending">
        <USwitch v-model="draft.agentEnabled" label="开放站点 AI 向导" />
        <div class="grid gap-4 border-t border-default pt-3 sm:grid-cols-2 2xl:grid-cols-4">
          <UFormField v-for="field in fields" :key="field.key" :label="field.label" required>
            <UInput
              v-model.number="draft[field.key]"
              type="number"
              required
              :min="1"
              :step="1"
              class="w-full"
            />
          </UFormField>
        </div>
      </fieldset>
    </form>
    <AdminDiscardChanges :open="discardOpen" @decision="decideDiscard" />
  </section>
</template>
