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
  normalizeProtectionPhrase,
  validateFaqAliases,
  validateFaqAnswer,
  validateFaqForm,
  validateFaqTemplateKey,
  validateSingleAlias,
} from '../../utils/agent/protectionRules'

/**
 * 静态 FAQ 新建/编辑弹窗契约：
 * - `open` 为受控显隐状态；有未保存修改或提交中时禁用遮罩/Esc 静默关闭；
 * - `onSubmit` 接收完整触发词原始输入集合并返回 `ProtectionActionResult`，失败保留输入，编辑 404 时标记目标失效；
 * - 组件通过 `defineExpose({ dirty })` 向父级表单离开守卫上报脏状态。
 */
export interface AgentProtectionFaqModalProps {
  open: boolean
  faq: ProtectionTemplateView | null
  saving: boolean
  onSubmit: (
    input: ProtectionTemplateInput,
    editingId?: number,
  ) => Promise<ProtectionActionResult<ProtectionTemplateView>>
}

const props = defineProps<AgentProtectionFaqModalProps>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const templateKey = ref('')
const answer = ref('')
const enabled = ref(true)
const aliases = ref<ProtectionAlias[]>([])
const aliasDraft = ref('')
const aliasDraftError = ref('')
const initialSnapshot = ref('')
const initialPayloadSnapshot = ref('')

const keyTouched = ref(false)
const answerTouched = ref(false)
const submitted = ref(false)
const submitError = ref('')
const targetMissing = ref(false)

function serializePayloadDraft(): string {
  return JSON.stringify({
    templateKey: templateKey.value,
    answer: answer.value,
    enabled: enabled.value,
    aliases: aliases.value,
  })
}

function serializeDraft(): string {
  return JSON.stringify({
    templateKey: templateKey.value,
    answer: answer.value,
    enabled: enabled.value,
    aliases: aliases.value,
    aliasDraft: aliasDraft.value,
  })
}

const isEditing = computed(() => Boolean(props.faq))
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
  return validateFaqAliases(aliases.value, enabled.value)
})

const dirty = computed(() => props.open && serializeDraft() !== initialSnapshot.value)
const hasSubmittableChanges = computed(
  () =>
    serializePayloadDraft() !== initialPayloadSnapshot.value || aliasDraft.value.trim().length > 0,
)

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
    initialSnapshot.value = serializeDraft()
    initialPayloadSnapshot.value = serializePayloadDraft()
    keyTouched.value = false
    answerTouched.value = false
    submitted.value = false
    submitError.value = ''
    targetMissing.value = false
  },
  { immediate: true },
)

function aliasDisplayLabel(rawPhrase: string): string {
  return normalizeProtectionPhrase(rawPhrase) || rawPhrase
}

function addAlias(): boolean {
  if (props.saving) {
    return false
  }
  const validation = validateSingleAlias(aliasDraft.value, aliases.value)
  if (validation.error) {
    aliasDraftError.value = validation.error
    return false
  }
  // 保留原始短语提交给后端执行单次归一化，避免二次 NFKC 改变组合字符。
  aliases.value = [...aliases.value, { phrase: aliasDraft.value, enabled: true }]
  aliasDraft.value = ''
  aliasDraftError.value = ''
  submitError.value = ''
  return true
}

function handleAliasKeydown(event: KeyboardEvent) {
  // 中文等输入法组合选词态（IME）按下 Enter 必须放行，不能截断选词。
  if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') {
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

const canSave = computed(
  () => !props.saving && !targetMissing.value && (!isEditing.value || hasSubmittableChanges.value),
)

function applySubmitResult(result: ProtectionActionResult<ProtectionTemplateView>) {
  if (result.ok) {
    emit('update:open', false)
    return
  }
  if (result.errorKind === 'not_found') {
    targetMissing.value = true
    submitError.value = `${result.message} 列表已刷新，请关闭弹窗后确认最新 FAQ。`
    return
  }
  submitError.value = result.message
}

async function handleSave() {
  if (!canSave.value) {
    return
  }
  submitted.value = true
  keyTouched.value = true
  answerTouched.value = true
  aliasDraftError.value = ''
  submitError.value = ''

  // 若输入框中留有未回车的触发词，先尝试校验加入，避免误丢最后一条输入。
  if (aliasDraft.value.trim() && !addAlias()) {
    return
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
      aliases: aliases.value.map((alias) => ({ phrase: alias.phrase, enabled: alias.enabled })),
    },
    props.faq?.id,
  )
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
  <UModal
    :open="open"
    :title="faq ? '编辑 FAQ' : '新建 FAQ'"
    :dismissible="!dirty && !saving"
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
              :key="`${index}-${aliasDisplayLabel(alias.phrase)}`"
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
                <span class="truncate">{{ aliasDisplayLabel(alias.phrase) }}</span>
              </button>
              <button
                type="button"
                class="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-black/10 dark:hover:bg-white/10"
                :aria-label="`移除触发词 ${aliasDisplayLabel(alias.phrase)}`"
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
        <UButton type="submit" form="protection-faq-form" :loading="saving" :disabled="!canSave">
          保存
        </UButton>
      </div>
    </template>
  </UModal>
</template>
