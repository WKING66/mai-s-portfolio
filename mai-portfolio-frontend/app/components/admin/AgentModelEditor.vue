<script setup lang="ts">
import type { AgentModel, AgentProvider } from '../../api/agentSettings'
import { useAgentSettingsApi } from '../../api/agentSettings'
import AdminFieldLabelHint from './AdminFieldLabelHint.vue'

const props = defineProps<{ model?: AgentModel; provider: AgentProvider }>()
const emit = defineEmits<{ saved: []; cancel: [] }>()
const api = useAgentSettingsApi()
const nickname = ref(props.model?.modelNickname ?? '')
const modelKey = ref(props.model?.modelKey ?? '')
const type = ref<1 | 2>(props.model?.modelType ?? 1)
const maxOutputTokens = ref(props.model?.config.maxOutputTokens ?? 1024)
const dimensions = ref<number | undefined>(props.model?.config.dimensions ?? undefined)
const thinkingValues = { default: null, on: true, off: false }
const thinkingOptions: { label: string; value: keyof typeof thinkingValues }[] = [
  { label: '跟随模型默认', value: 'default' },
  { label: '开启', value: 'on' },
  { label: '关闭', value: 'off' },
]
function readThinkingMode(value?: boolean | null): keyof typeof thinkingValues {
  if (value == null) {
    return 'default'
  }
  return value ? 'on' : 'off'
}
const thinkingMode = ref(readThinkingMode(props.model?.config.enableThink))
const isActive = ref(props.model?.isActive ?? false)
const pending = ref(false)
const error = ref('')
const modelKeyId = useId()
const thinkingModeId = useId()
const dimensionsId = useId()
const isActiveId = useId()
const isActiveDescId = useId()
const fieldHints = {
  modelKey: '填写供应商接口使用的上游模型标识。',
  thinkingMode: '仅在供应商和模型支持时生效。',
  dimensions: '加入执行链前需明确有效输出维度。',
  isActive: '加入执行链后才会实际参与站点请求。',
} as const
const signature = () =>
  JSON.stringify([
    nickname.value,
    modelKey.value,
    type.value,
    type.value === 1 ? maxOutputTokens.value : dimensions.value,
    type.value === 1 ? thinkingMode.value : null,
    isActive.value,
  ])
const original = signature()
const dirty = computed(() => signature() !== original)
defineExpose({ dirty, pending })
const types = [
  { label: 'Chat · 对话', value: 1 },
  { label: 'Embedding · 向量', value: 2 },
]

async function save() {
  if (pending.value || (props.model && !dirty.value)) {
    return
  }
  pending.value = true
  error.value = ''
  try {
    const result = await api.saveModel(payload(), props.model?.id)
    if (!result) {
      throw new Error('模型未保存，请稍后重试。')
    }
    emit('saved')
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '模型未保存，输入已保留。'
  } finally {
    pending.value = false
  }
}

function payload(): Parameters<typeof api.saveModel>[0] {
  return {
    modelProviderId: props.provider.id,
    modelNickname: nickname.value.trim(),
    modelKey: modelKey.value.trim(),
    modelType: type.value,
    config:
      type.value === 1
        ? {
            maxOutputTokens: Number(maxOutputTokens.value),
            enableThink: thinkingValues[thinkingMode.value],
          }
        : { dimensions: dimensions.value ? Number(dimensions.value) : null },
    isActive: isActive.value,
    expectedRevision: props.model?.revision,
  }
}
</script>

<template>
  <form class="space-y-5" @submit.prevent="save">
    <div
      class="flex items-center gap-2 rounded-lg border border-default bg-muted/30 px-3.5 py-2 text-xs text-muted"
    >
      <span>所属供应商</span>
      <strong class="text-highlighted">{{ provider.title }}</strong>
    </div>
    <UAlert v-if="error" color="error" variant="subtle" :description="error" />
    <fieldset :disabled="pending" class="space-y-4">
      <div class="grid items-start gap-4 sm:grid-cols-2">
        <UFormField label="显示名称" required>
          <UInput v-model="nickname" required :maxlength="100" class="w-full" />
        </UFormField>
        <UFormField label="模型能力">
          <USelect v-model="type" :items="types" class="w-full" />
        </UFormField>
      </div>

      <div>
        <div class="mb-1 flex items-center justify-between gap-2">
          <AdminFieldLabelHint
            :for-id="modelKeyId"
            label="模型 ID"
            :hint="fieldHints.modelKey"
            required
          />
        </div>
        <UFormField
          required
          :description="fieldHints.modelKey"
          :ui="{ description: 'sr-only', container: 'mt-0' }"
        >
          <UInput
            :id="modelKeyId"
            v-model="modelKey"
            required
            :maxlength="200"
            class="w-full font-mono"
          />
        </UFormField>
      </div>

      <div v-if="type === 1" class="grid items-start gap-4 sm:grid-cols-2">
        <UFormField label="最大输出 Token">
          <UInput
            v-model="maxOutputTokens"
            type="number"
            :min="1"
            :max="32767"
            required
            class="w-full"
          />
        </UFormField>
        <div>
          <div class="mb-1 flex items-center justify-between gap-2">
            <AdminFieldLabelHint
              :for-id="thinkingModeId"
              label="思考模式"
              :hint="fieldHints.thinkingMode"
            />
          </div>
          <UFormField
            :description="fieldHints.thinkingMode"
            :ui="{ description: 'sr-only', container: 'mt-0' }"
          >
            <USelect
              :id="thinkingModeId"
              v-model="thinkingMode"
              :items="thinkingOptions"
              class="w-full"
            />
          </UFormField>
        </div>
      </div>

      <div v-else>
        <div class="mb-1 flex items-center justify-between gap-2">
          <AdminFieldLabelHint
            :for-id="dimensionsId"
            label="输出维度"
            :hint="fieldHints.dimensions"
          />
        </div>
        <UFormField
          :description="fieldHints.dimensions"
          :ui="{ description: 'sr-only', container: 'mt-0' }"
        >
          <UInput :id="dimensionsId" v-model="dimensions" type="number" :min="1" class="w-full" />
        </UFormField>
      </div>

      <div class="flex items-center gap-2 rounded-lg border border-default bg-muted/20 px-4 py-3">
        <USwitch :id="isActiveId" v-model="isActive" :aria-describedby="isActiveDescId" />
        <AdminFieldLabelHint
          :for-id="isActiveId"
          :description-id="isActiveDescId"
          label="启用此模型"
          :hint="fieldHints.isActive"
        />
      </div>
    </fieldset>

    <div class="flex justify-end gap-2 border-t border-default pt-4">
      <UButton variant="ghost" color="neutral" :disabled="pending" @click="emit('cancel')">
        取消
      </UButton>
      <UButton type="submit" :loading="pending" :disabled="!!model && !dirty">保存模型</UButton>
    </div>
  </form>
</template>
