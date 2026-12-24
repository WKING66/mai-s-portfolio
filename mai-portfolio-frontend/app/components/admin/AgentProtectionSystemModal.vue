<script setup lang="ts">
import { PROTECTION_LIMITS, type ProtectionTemplateView } from '../../api/agentProtection'
import type { ProtectionActionResult } from '../../composables/useAgentProtectionAdmin'
import {
  countCodePoints,
  getSystemTemplateMeta,
  validateSystemTemplateAnswer,
} from '../../utils/agent/protectionRules'

/**
 * 系统模板正文编辑弹窗契约：
 * - `open` 为受控显隐状态；有未保存修改或提交中时禁用遮罩/Esc 静默关闭；
 * - `onSubmit` 负责调用写接口并返回 `ProtectionActionResult`，失败保留输入，404 时标记目标失效；
 * - 组件通过 `defineExpose({ dirty })` 向父级表单离开守卫上报脏状态。
 */
export interface AgentProtectionSystemModalProps {
  open: boolean
  template: ProtectionTemplateView | null
  saving: boolean
  onSubmit: (
    template: ProtectionTemplateView,
    answer: string,
  ) => Promise<ProtectionActionResult<ProtectionTemplateView>>
}

const props = defineProps<AgentProtectionSystemModalProps>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const answer = ref('')
const initialAnswer = ref('')
const touched = ref(false)
const submitError = ref('')
const targetMissing = ref(false)

const meta = computed(() =>
  props.template ? getSystemTemplateMeta(props.template.templateKey) : null,
)
const answerLength = computed(() => countCodePoints(answer.value))
const overLimit = computed(() => answerLength.value > PROTECTION_LIMITS.MAX_SYSTEM_ANSWER_LENGTH)
const answerError = computed(() => {
  if (!touched.value) {
    return ''
  }
  return validateSystemTemplateAnswer(answer.value)
})
const dirty = computed(() => props.open && answer.value !== initialAnswer.value)

watch(
  () => [props.open, props.template] as const,
  ([isOpen, current]) => {
    if (isOpen && current) {
      answer.value = current.answer
      initialAnswer.value = current.answer
      touched.value = false
      submitError.value = ''
      targetMissing.value = false
    }
  },
  { immediate: true },
)

function applySubmitResult(result: ProtectionActionResult<ProtectionTemplateView>) {
  if (result.ok) {
    emit('update:open', false)
    return
  }
  if (result.errorKind === 'not_found') {
    targetMissing.value = true
    submitError.value = `${result.message} 列表已刷新，请关闭弹窗后核对最新模板。`
    return
  }
  if (result.errorKind === 'validation' && answerError.value) {
    return
  }
  submitError.value = result.message
}

async function handleSave() {
  if (!props.template || props.saving || targetMissing.value || !dirty.value) {
    return
  }
  touched.value = true
  submitError.value = ''
  const result = await props.onSubmit(props.template, answer.value)
  applySubmitResult(result)
}

function handleOpenChange(nextOpen: boolean) {
  if (!nextOpen && props.saving) {
    return
  }
  emit('update:open', nextOpen)
}

defineExpose({ dirty })
</script>

<template>
  <UModal :open="open" :dismissible="!dirty && !saving" @update:open="handleOpenChange">
    <template #title>
      <span class="inline-flex items-center gap-2">
        <span>{{ meta?.label ?? '编辑系统文案' }}</span>
        <UBadge
          v-if="template"
          color="neutral"
          variant="subtle"
          size="sm"
          icon="i-lucide-lock"
          class="font-mono"
        >
          {{ template.templateKey }}
        </UBadge>
      </span>
    </template>

    <template #body>
      <form id="protection-system-form" class="space-y-4" @submit.prevent="handleSave">
        <UAlert v-if="submitError" color="error" variant="subtle" :description="submitError" />
        <UFormField label="回复正文" :error="answerError || undefined" required>
          <template #hint>
            <span
              class="font-mono text-xs tabular-nums"
              :class="overLimit ? 'text-error' : 'text-muted'"
            >
              {{ answerLength }} / {{ PROTECTION_LIMITS.MAX_SYSTEM_ANSWER_LENGTH }}
            </span>
          </template>
          <UTextarea
            v-model="answer"
            :rows="4"
            :disabled="saving"
            autofocus
            class="w-full"
            @blur="touched = true"
          />
        </UFormField>
      </form>
    </template>

    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton
          color="neutral"
          variant="outline"
          :disabled="saving"
          @click="handleOpenChange(false)"
        >
          取消
        </UButton>
        <UButton
          type="submit"
          form="protection-system-form"
          :loading="saving"
          :disabled="saving || targetMissing || !dirty"
        >
          保存
        </UButton>
      </div>
    </template>
  </UModal>
</template>
