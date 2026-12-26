<script setup lang="ts">
/**
 * 表单 Label 行内悬浮提示：默认隐藏且不占垂直布局高度，
 * 避免多列网格因说明文字行数不同而导致输入控件错位。
 * 支持悬停 Label/图标、键盘聚焦图标及触摸点击图标展示，满足 WCAG 1.4.13 可悬停要求。
 */
defineProps<{
  label: string
  hint: string
  required?: boolean
}>()

const open = ref(false)
let closeTimer: ReturnType<typeof setTimeout> | undefined

function clearCloseTimer() {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = undefined
  }
}

function handleEnter() {
  clearCloseTimer()
  open.value = true
}

function scheduleClose() {
  clearCloseTimer()
  closeTimer = setTimeout(() => {
    open.value = false
  }, 120)
}

function handleOpenChange(next: boolean) {
  clearCloseTimer()
  open.value = next
}

function handleToggle() {
  clearCloseTimer()
  open.value = !open.value
}

onBeforeUnmount(clearCloseTimer)
</script>

<template>
  <span
    class="inline-flex items-center gap-1"
    @mouseenter="handleEnter"
    @mouseleave="scheduleClose"
  >
    <span>{{ label }}</span>
    <span v-if="required" class="text-error" aria-hidden="true">*</span>
    <UTooltip
      :open="open"
      :text="hint"
      :content="{ side: 'top', sideOffset: 6 }"
      :ui="{ content: 'h-auto max-w-72 items-start px-2.5 py-1.5 leading-5' }"
      @update:open="handleOpenChange"
    >
      <button
        type="button"
        class="inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full text-dimmed transition-colors hover:text-highlighted focus-visible:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
        :aria-label="`${label}说明`"
        :aria-expanded="open"
        @click.prevent="handleToggle"
      >
        <UIcon name="i-lucide-circle-help" class="size-3.5" aria-hidden="true" />
      </button>
      <template #content>
        <span
          class="block whitespace-normal break-words"
          @pointerenter="handleEnter"
          @pointerleave="scheduleClose"
        >
          {{ hint }}
        </span>
      </template>
    </UTooltip>
  </span>
</template>
