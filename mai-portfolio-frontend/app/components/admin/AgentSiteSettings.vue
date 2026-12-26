<script setup lang="ts">
import {
  AGENT_SETTINGS_HTTP_STATUS,
  useAgentSettingsApi,
  type AgentSitePolicy,
} from '../../api/agentSettings'
import { ApiRequestError } from '../../api/request'
import { useFeedback } from '../../composables/useFeedback'
import AdminFieldLabelHint from './AdminFieldLabelHint.vue'

const api = useAgentSettingsApi()
const feedback = useFeedback()
const saved = shallowRef<Awaited<ReturnType<typeof api.readSite>>>(null)
const draft = ref<AgentSitePolicy>()
const reading = ref(false)
const pending = ref(false)
const discardOpen = ref(false)
const error = ref('')
const agentEnabledId = useId()
const agentEnabledDescId = useId()
const agentEnabledHint = '关闭后前台向导入口将返回离线提示文案，不消耗上游模型额度。'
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

function apply(result: NonNullable<typeof saved.value>) {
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

function discardChanges() {
  if (saved.value) {
    apply(saved.value)
  }
  error.value = ''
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

async function save(): Promise<boolean> {
  const policy = draft.value
  const previous = saved.value
  if (!policy || !previous) {
    return false
  }
  if (!dirty.value) {
    return true
  }
  if (!canSave.value) {
    return false
  }
  if (fields.some(({ key }) => !Number.isSafeInteger(policy[key]) || policy[key] < 1)) {
    error.value = '窗口小时数和轮次上限均须为正整数。'
    return false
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
    return true
  } catch (failure) {
    showSaveError(failure)
    return false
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

defineExpose({ dirty, pending, discardChanges, saveChanges: save })

onMounted(read)
</script>

<template>
  <section
    class="space-y-5 rounded-xl border border-default bg-default p-5 shadow-xs sm:p-6"
    aria-label="站点开关与限额"
  >
    <div class="flex flex-wrap items-start justify-between gap-4">
      <div class="space-y-1">
        <div class="flex flex-wrap items-center gap-2.5">
          <h2 class="text-base font-semibold text-highlighted">站点开关与限额</h2>
          <UBadge
            v-if="draft"
            :color="draft.agentEnabled ? 'success' : 'neutral'"
            variant="subtle"
            size="sm"
          >
            {{ draft.agentEnabled ? '已开放对外问答' : '已暂停对外问答' }}
          </UBadge>
          <UBadge v-if="dirty" color="warning" variant="subtle" size="sm">有未保存修改</UBadge>
        </div>
        <p class="text-sm text-muted">
          控制站点是否开放 AI 向导，以及开放后的全站与单用户请求上限（独立保存，不影响保护规则）。
        </p>
      </div>
      <UButton
        color="neutral"
        variant="outline"
        size="sm"
        icon="i-lucide-refresh-cw"
        :loading="reading"
        :disabled="pending"
        @click="refresh"
      >
        重新读取
      </UButton>
    </div>

    <UAlert v-if="error" color="error" variant="subtle" :description="error" />
    <USkeleton v-if="reading && !draft" class="h-44 rounded-lg" />

    <form v-if="draft" class="space-y-5" @submit.prevent="void save()">
      <fieldset class="space-y-5" :disabled="reading || pending">
        <div
          class="flex flex-wrap items-center gap-2 rounded-xl border border-default bg-muted/25 px-4 py-3.5"
        >
          <USwitch
            :id="agentEnabledId"
            v-model="draft.agentEnabled"
            :aria-describedby="agentEnabledDescId"
          />
          <AdminFieldLabelHint
            :for-id="agentEnabledId"
            :description-id="agentEnabledDescId"
            label="开放站点 AI 向导"
            :hint="agentEnabledHint"
          />
        </div>

        <div class="grid items-end gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <UFormField v-for="field in fields" :key="field.key" :label="field.label" required>
            <UInput
              v-model.number="draft[field.key]"
              type="number"
              required
              :min="1"
              :step="1"
              class="w-full font-mono"
            />
          </UFormField>
        </div>
      </fieldset>

      <div class="flex flex-wrap items-center justify-end gap-2 border-t border-default pt-4">
        <UButton
          color="neutral"
          variant="outline"
          size="sm"
          icon="i-lucide-rotate-ccw"
          :disabled="!dirty || reading || pending"
          @click="discardChanges"
        >
          撤销修改
        </UButton>
        <UButton
          type="submit"
          size="sm"
          icon="i-lucide-save"
          :loading="pending"
          :disabled="!dirty || reading"
        >
          保存站点设置
        </UButton>
      </div>
    </form>

    <AdminDiscardChanges :open="discardOpen" @decision="decideDiscard" />
  </section>
</template>
