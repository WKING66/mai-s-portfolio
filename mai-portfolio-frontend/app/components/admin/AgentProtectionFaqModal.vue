<script setup lang="ts">
import {
  PROTECTION_LIMITS,
  PROTECTION_TEMPLATE_KIND,
  type ProtectionAlias,
  type ProtectionTemplateInput,
  type ProtectionTemplateView,
} from '../../api/agentProtection'
import type { ProtectionActionResult } from '../../composables/useAgentProtectionAdmin'
import {
  countCodePoints,
  validateFaqAnswer,
  validateFaqForm,
  validateFaqTemplateKey,
  validateSingleAlias,
} from '../../utils/agent/protectionRules'

const props = defineProps<{
  open: boolean
  faq: ProtectionTemplateView | null
  saving: boolean
  onSubmit: (
    input: ProtectionTemplateInput,
    editingId?: number,
  ) => Promise<ProtectionActionResult<ProtectionTemplateView>>
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const templateKey = ref('')
const answer = ref('')
const enabled = ref(true)
const aliases = ref<ProtectionAlias[]>([])
const aliasDraft = ref('')
const aliasDraftError = ref('')

const keyTouched = ref(false)
const answerTouched = ref(false)
const submitted = ref(false)
const submitError = ref('')

const answerLength = computed(() => countCodePoints(answer.value))
const answerOverLimit = computed(() => answerLength.value > PROTECTION_LIMITS.MAX_FAQ_ANSWER_LENGTH)

const keyError = computed(() => {
  if (!keyTouched.value && !submitted.value) {
    return ''
  }
  return validateFaqTemplateKey(templateKey.value).error
})

const answerError = computed(() => {
  if (!answerTouched.value && !submitted.value) {
    return ''
  }
  return validateFaqAnswer(answer.value)
})

const aliasFieldError = computed(() => {
  if (aliasDraftError.value) {
    return aliasDraftError.value
  }
  if (!submitted.value) {
    return ''
  }
  return validateFaqForm({
    templateKey: templateKey.value,
    answer: answer.value,
    enabled: enabled.value,
    aliases: aliases.value,
  }).aliasError
})

const dirty = computed(() => {
  if (!props.open) {
    return false
  }
  if (!props.faq) {
    return (
      templateKey.value.length > 0 ||
      answer.value.length > 0 ||
      aliases.value.length > 0 ||
      aliasDraft.value.length > 0 ||
      !enabled.value
    )
  }
  if (
    templateKey.value !== props.faq.templateKey ||
    answer.value !== props.faq.answer ||
    enabled.value !== props.faq.enabled ||
    aliasDraft.value.length > 0 ||
    aliases.value.length !== props.faq.aliases.length
  ) {
    return true
  }
  return aliases.value.some(
    (alias, index) =>
      alias.phrase !== props.faq?.aliases[index]?.phrase ||
      alias.enabled !== props.faq?.aliases[index]?.enabled,
  )
})

watch(
  () => [props.open, props.faq] as const,
  ([isOpen, current]) => {
    if (!isOpen) {
      return
    }
    templateKey.value = current ? current.templateKey : ''
    answer.value = current ? current.answer : ''
    enabled.value = current ? current.enabled : true
    aliases.value = current ? current.aliases.map((item) => ({ ...item })) : []
    aliasDraft.value = ''
    aliasDraftError.value = ''
    keyTouched.value = false
    answerTouched.value = false
    submitted.value = false
    submitError.value = ''
  },
  { immediate: true },
)

function addAlias() {
  if (props.saving) {
    return
  }
  const validation = validateSingleAlias(aliasDraft.value, aliases.value)
  if (validation.error) {
    aliasDraftError.value = validation.error
    return
  }
  aliases.value = [...aliases.value, { phrase: validation.normalized, enabled: true }]
  aliasDraft.value = ''
  aliasDraftError.value = ''
  submitError.value = ''
}

function handleAliasKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter') {
    return
  }
  event.preventDefault()
  addAlias()
}

function toggleAlias(index: number) {
  if (props.saving) {
    return
  }
  const target = aliases.value[index]
  if (!target) {
    return
  }
  const next = [...aliases.value]
  next[index] = { ...target, enabled: !target.enabled }
  aliases.value = next
  aliasDraftError.value = ''
}

function removeAlias(index: number) {
  if (props.saving) {
    return
  }
  aliases.value = aliases.value.filter((_, idx) => idx !== index)
  aliasDraftError.value = ''
}

async function handleSave() {
  if (props.saving) {
    return
  }
  submitted.value = true
  keyTouched.value = true
  answerTouched.value = true
  aliasDraftError.value = ''
  submitError.value = ''

  // 若用户在输入框中留有未回车的触发词，先尝试校验加入，避免误丢最后一条输入。
  if (aliasDraft.value.trim()) {
    const draftCheck = validateSingleAlias(aliasDraft.value, aliases.value)
    if (draftCheck.error) {
      aliasDraftError.value = draftCheck.error
      return
    }
    aliases.value = [...aliases.value, { phrase: draftCheck.normalized, enabled: true }]
    aliasDraft.value = ''
  }

  const validation = validateFaqForm({
    templateKey: templateKey.value,
    answer: answer.value,
    enabled: enabled.value,
    aliases: aliases.value,
  })
  if (!validation.valid) {
    return
  }

  const result = await props.onSubmit(
    {
      kind: PROTECTION_TEMPLATE_KIND.FAQ,
      templateKey: validation.key,
      answer: answer.value,
      enabled: enabled.value,
      aliases: validation.normalizedAliases,
    },
    props.faq?.id,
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
    :title="faq ? '编辑 FAQ' : '新建 FAQ'"
    :dismissible="!saving"
    @update:open="handleOpenChange"
  >
    <template #body>
      <form id="protection-faq-form" class="space-y-4" @submit.prevent="handleSave">
        <UAlert v-if="submitError" color="error" variant="subtle" :description="submitError" />

        <div class="grid grid-cols-[1fr_auto] items-start gap-4">
          <UFormField label="模板标识" :error="keyError || undefined" required>
            <UInput
              v-model="templateKey"
              placeholder="如 contact-owner"
              :disabled="saving"
              autofocus
              class="w-full font-mono"
              @blur="keyTouched = true"
            />
          </UFormField>

          <div class="flex flex-col items-end gap-2 pt-0.5">
            <span class="text-sm font-medium text-default">启用</span>
            <div class="flex h-8 items-center">
              <USwitch v-model="enabled" :disabled="saving" aria-label="启用 FAQ" />
            </div>
          </div>
        </div>

        <UFormField label="触发词" :error="aliasFieldError || undefined">
          <template #hint>
            <span class="font-mono text-xs text-muted tabular-nums">
              {{ aliases.length }} / {{ PROTECTION_LIMITS.MAX_ALIASES }}
            </span>
          </template>
          <div
            class="flex min-h-10 flex-wrap items-center gap-1.5 rounded-md border border-default bg-default px-2.5 py-1.5 transition focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20"
            :class="aliasFieldError ? 'border-error' : ''"
          >
            <span
              v-for="(alias, index) in aliases"
              :key="alias.phrase"
              class="inline-flex max-w-full items-center gap-1 rounded px-2 py-0.5 text-xs font-medium"
              :class="
                alias.enabled ? 'bg-primary/10 text-primary' : 'bg-elevated text-muted line-through'
              "
            >
              <button
                type="button"
                class="inline-flex items-center gap-1.5 truncate text-left focus-visible:outline-2 focus-visible:outline-primary"
                :title="alias.enabled ? '点击停用该触发词' : '点击启用该触发词'"
                :aria-pressed="alias.enabled"
                :disabled="saving"
                @click="toggleAlias(index)"
              >
                <span
                  class="size-1.5 shrink-0 rounded-full"
                  :class="alias.enabled ? 'bg-success' : 'bg-muted'"
                />
                <span class="truncate">{{ alias.phrase }}</span>
              </button>
              <button
                type="button"
                class="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-black/10 dark:hover:bg-white/10"
                :aria-label="`移除触发词 ${alias.phrase}`"
                :disabled="saving"
                @click="removeAlias(index)"
              >
                <UIcon name="i-lucide-x" class="size-3" />
              </button>
            </span>

            <input
              v-model="aliasDraft"
              type="text"
              placeholder="输入触发词后按 Enter 添加…"
              aria-label="添加触发词"
              :disabled="saving"
              class="min-w-36 flex-1 bg-transparent py-0.5 text-sm text-default outline-none placeholder:text-dimmed"
              @keydown="handleAliasKeydown"
              @input="aliasDraftError = ''"
            />
            <UButton
              v-if="aliasDraft.trim()"
              type="button"
              size="xs"
              variant="ghost"
              color="primary"
              icon="i-lucide-plus"
              aria-label="添加触发词"
              :disabled="saving"
              @click="addAlias"
            />
          </div>
        </UFormField>

        <UFormField label="回复正文" :error="answerError || undefined" required>
          <template #hint>
            <span
              class="font-mono text-xs tabular-nums"
              :class="answerOverLimit ? 'text-error' : 'text-muted'"
            >
              {{ answerLength }} / {{ PROTECTION_LIMITS.MAX_FAQ_ANSWER_LENGTH }}
            </span>
          </template>
          <UTextarea
            v-model="answer"
            :rows="4"
            placeholder="输入固定回复正文…"
            :disabled="saving"
            class="w-full"
            @blur="answerTouched = true"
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
        <UButton type="submit" form="protection-faq-form" :loading="saving" :disabled="saving">
          保存
        </UButton>
      </div>
    </template>
  </UModal>
</template>
