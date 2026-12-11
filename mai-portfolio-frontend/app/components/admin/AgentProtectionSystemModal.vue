<script setup lang="ts">
import { PROTECTION_LIMITS, type ProtectionTemplateView } from '../../api/agentProtection'
import type { ProtectionActionResult } from '../../composables/useAgentProtectionAdmin'
import {
  countCodePoints,
  getSystemTemplateMeta,
  validateSystemTemplateAnswer,
} from '../../utils/agent/protectionRules'

const props = defineProps<{
  open: boolean
  template: ProtectionTemplateView | null
  saving: boolean
  onSubmit: (
    template: ProtectionTemplateView,
    answer: string,
  ) => Promise<ProtectionActionResult<ProtectionTemplateView>>
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const answer = ref('')
const touched = ref(false)
const submitError = ref('')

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
const dirty = computed(() =>
  Boolean(props.open && props.template && answer.value !== props.template.answer),
)

watch(
  () => [props.open, props.template] as const,
  ([isOpen, current]) => {
    if (isOpen && current) {
      answer.value = current.answer
      touched.value = false
      submitError.value = ''
    }
  },
  { immediate: true },
)

async function handleSave() {
  if (!props.template || props.saving) {
    return
  }
  touched.value = true
  submitError.value = ''
  const validationError = validateSystemTemplateAnswer(answer.value)
  if (validationError) {
    return
  }
  const result = await props.onSubmit(props.template, answer.value)
  if (result.ok) {
    emit('update:open', false)
  } else {
    submitError.value = result.message
  }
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
  <UModal :open="open" :dismissible="!saving" @update:open="handleOpenChange">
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
          :disabled="saving || !dirty"
        >
          保存
        </UButton>
      </div>
    </template>
  </UModal>
</template>
