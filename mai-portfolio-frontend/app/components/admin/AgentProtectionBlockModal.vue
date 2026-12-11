<script setup lang="ts">
import {
  PROTECTION_BLOCK_MODE,
  PROTECTION_LIMITS,
  type ProtectionBlockInput,
  type ProtectionBlockMode,
  type ProtectionBlockView,
} from '../../api/agentProtection'
import type { ProtectionActionResult } from '../../composables/useAgentProtectionAdmin'
import {
  countCodePoints,
  normalizeProtectionPhrase,
  PROTECTION_BLOCK_MODE_META,
  validateBlockForm,
  validateBlockPhrase,
  validateBlockPriority,
} from '../../utils/agent/protectionRules'

const props = defineProps<{
  open: boolean
  block: ProtectionBlockView | null
  saving: boolean
  onSubmit: (
    input: ProtectionBlockInput,
    editingId?: number,
  ) => Promise<ProtectionActionResult<ProtectionBlockView>>
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const mode = ref<ProtectionBlockMode>(PROTECTION_BLOCK_MODE.CONTAINS)
const phrase = ref('')
const priority = ref<number>(PROTECTION_LIMITS.DEFAULT_PRIORITY)
const enabled = ref(true)
const phraseTouched = ref(false)
const priorityTouched = ref(false)
const submitError = ref('')

const modeOptions: readonly ProtectionBlockMode[] = [
  PROTECTION_BLOCK_MODE.CONTAINS,
  PROTECTION_BLOCK_MODE.WORD,
]

const normalizedPhrase = computed(() => normalizeProtectionPhrase(phrase.value))
const phraseLength = computed(() => countCodePoints(normalizedPhrase.value))
const showNormalizedPreview = computed(
  () => phrase.value.length > 0 && normalizedPhrase.value !== phrase.value,
)
const overLimit = computed(() => phraseLength.value > PROTECTION_LIMITS.MAX_BLOCK_PHRASE_LENGTH)

const phraseError = computed(() => {
  if (!phraseTouched.value) {
    return ''
  }
  return validateBlockPhrase(mode.value, phrase.value).error
})

const priorityError = computed(() => {
  if (!priorityTouched.value) {
    return ''
  }
  return validateBlockPriority(priority.value)
})

const dirty = computed(() => {
  if (!props.open) {
    return false
  }
  if (!props.block) {
    return (
      phrase.value.length > 0 ||
      mode.value !== PROTECTION_BLOCK_MODE.CONTAINS ||
      priority.value !== PROTECTION_LIMITS.DEFAULT_PRIORITY ||
      !enabled.value
    )
  }
  return (
    mode.value !== props.block.mode ||
    phrase.value !== props.block.phrase ||
    priority.value !== props.block.priority ||
    enabled.value !== props.block.enabled
  )
})

watch(
  () => [props.open, props.block] as const,
  ([isOpen, current]) => {
    if (!isOpen) {
      return
    }
    mode.value = current ? current.mode : PROTECTION_BLOCK_MODE.CONTAINS
    phrase.value = current ? current.phrase : ''
    priority.value = current ? current.priority : PROTECTION_LIMITS.DEFAULT_PRIORITY
    enabled.value = current ? current.enabled : true
    phraseTouched.value = false
    priorityTouched.value = false
    submitError.value = ''
  },
  { immediate: true },
)

function selectMode(nextMode: ProtectionBlockMode) {
  mode.value = nextMode
  submitError.value = ''
}

async function handleSave() {
  if (props.saving) {
    return
  }
  phraseTouched.value = true
  priorityTouched.value = true
  submitError.value = ''
  const validation = validateBlockForm({
    mode: mode.value,
    phrase: phrase.value,
    priority: priority.value,
  })
  if (!validation.valid) {
    return
  }
  const result = await props.onSubmit(
    {
      mode: mode.value,
      phrase: validation.normalizedPhrase,
      priority: priority.value,
      enabled: enabled.value,
    },
    props.block?.id,
  )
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
  <UModal
    :open="open"
    :title="block ? '编辑拦截词' : '新建拦截词'"
    :dismissible="!saving"
    @update:open="handleOpenChange"
  >
    <template #body>
      <form id="protection-block-form" class="space-y-4" @submit.prevent="handleSave">
        <UAlert v-if="submitError" color="error" variant="subtle" :description="submitError" />

        <UFormField label="匹配模式">
          <div class="grid grid-cols-2 gap-2" role="radiogroup" aria-label="匹配模式">
            <UButton
              v-for="option in modeOptions"
              :key="option"
              type="button"
              block
              :icon="PROTECTION_BLOCK_MODE_META[option].icon"
              :color="mode === option ? 'primary' : 'neutral'"
              :variant="mode === option ? 'soft' : 'outline'"
              :disabled="saving"
              role="radio"
              :aria-checked="mode === option"
              @click="selectMode(option)"
            >
              {{ PROTECTION_BLOCK_MODE_META[option].label }}
            </UButton>
          </div>
        </UFormField>

        <UFormField label="触发短语" :error="phraseError || undefined" required>
          <template #hint>
            <span
              class="font-mono text-xs tabular-nums"
              :class="overLimit ? 'text-error' : 'text-muted'"
            >
              {{ phraseLength }} / {{ PROTECTION_LIMITS.MAX_BLOCK_PHRASE_LENGTH }}
            </span>
          </template>
          <UInput
            v-model="phrase"
            placeholder="输入拦截短语…"
            :disabled="saving"
            autofocus
            class="w-full"
            @blur="phraseTouched = true"
          />
          <div
            v-if="showNormalizedPreview"
            class="mt-1.5 flex items-center gap-1.5 text-xs text-muted"
          >
            <span>标准化</span>
            <UBadge
              color="neutral"
              variant="subtle"
              size="sm"
              class="max-w-full truncate font-mono"
            >
              {{ normalizedPhrase || '（空）' }}
            </UBadge>
          </div>
        </UFormField>

        <div class="grid grid-cols-[1fr_auto] items-start gap-4">
          <UFormField label="优先级" :error="priorityError || undefined" required>
            <template #hint>
              <span class="font-mono text-xs text-muted tabular-nums">
                {{ PROTECTION_LIMITS.MIN_PRIORITY }}–{{ PROTECTION_LIMITS.MAX_PRIORITY }} · 越小越先
              </span>
            </template>
            <UInput
              v-model.number="priority"
              type="number"
              :min="PROTECTION_LIMITS.MIN_PRIORITY"
              :max="PROTECTION_LIMITS.MAX_PRIORITY"
              :step="1"
              :disabled="saving"
              class="w-full"
              @blur="priorityTouched = true"
            />
          </UFormField>

          <div class="flex flex-col items-end gap-2 pt-0.5">
            <span class="text-sm font-medium text-default">启用</span>
            <div class="flex h-8 items-center">
              <USwitch v-model="enabled" :disabled="saving" aria-label="启用拦截词" />
            </div>
          </div>
        </div>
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
        <UButton type="submit" form="protection-block-form" :loading="saving" :disabled="saving">
          保存
        </UButton>
      </div>
    </template>
  </UModal>
</template>
