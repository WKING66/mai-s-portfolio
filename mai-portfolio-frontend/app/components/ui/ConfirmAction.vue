<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    label: string
    icon?: string
    disabledReason?: string
    title: string
    description: string
    pending?: boolean
    disabled?: boolean
    destructive?: boolean
    /** 目标对象身份或修订键；变化时自动关闭已打开的确认弹层并清空残留错误。 */
    resetKey?: string | number
    action: () => Promise<boolean>
  }>(),
  {
    pending: false,
    disabled: false,
    destructive: false,
    icon: undefined,
    disabledReason: '',
    resetKey: undefined,
  },
)
const open = ref(false)
const error = ref('')
const confirming = ref(false)
const busy = computed(() => confirming.value || props.pending || props.disabled)

function close() {
  open.value = false
  error.value = ''
}

watch(
  () => props.resetKey,
  (next, previous) => {
    if (previous !== undefined && next !== previous) {
      close()
    }
  },
  { flush: 'sync' },
)

watch(open, (isOpen) => {
  if (!isOpen) {
    error.value = ''
  }
})

async function confirm() {
  if (!open.value || busy.value) {
    return
  }
  const submittedKey = props.resetKey
  confirming.value = true
  error.value = ''
  try {
    if (await props.action()) {
      open.value = false
    }
  } catch (cause) {
    if (props.resetKey === submittedKey) {
      error.value = cause instanceof Error ? cause.message : '操作未完成，请重试。'
    }
  } finally {
    confirming.value = false
  }
}

defineExpose({ open, error, close, confirm })
</script>
<template>
  <UPopover
    v-model:open="open"
    :dismissible="!confirming"
    :content="{ align: 'end', collisionPadding: 16 }"
    :ui="{ content: 'w-80 max-w-[calc(100vw-2rem)] p-4' }"
  >
    <UButton
      type="button"
      :icon="icon"
      :aria-label="label"
      :title="disabledReason || label"
      :color="destructive ? 'error' : 'primary'"
      variant="soft"
      size="sm"
      class="justify-center"
      :disabled="pending || (disabled && !disabledReason)"
      :loading="confirming"
      >{{ icon ? undefined : label }}</UButton
    >
    <template #content>
      <div v-if="disabledReason" class="space-y-3">
        <UAlert
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="暂时无法删除"
          :description="disabledReason"
          role="alert"
        />
        <div class="flex justify-end">
          <UButton color="neutral" variant="outline" size="sm" @click="open = false"
            >知道了</UButton
          >
        </div>
      </div>
      <div v-else role="group" :aria-label="title" class="space-y-3">
        <p class="font-semibold">{{ title }}</p>
        <p class="text-sm leading-6 text-muted">{{ description }}</p>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <div class="flex justify-end gap-2">
          <UButton
            color="neutral"
            variant="ghost"
            size="sm"
            :disabled="confirming || !open"
            @click="open = false"
            >取消</UButton
          >
          <UButton
            :color="destructive ? 'error' : 'primary'"
            size="sm"
            :loading="confirming"
            :disabled="busy || !open"
            @click="confirm"
            >确认{{ label }}</UButton
          >
        </div>
      </div>
    </template>
  </UPopover>
</template>
