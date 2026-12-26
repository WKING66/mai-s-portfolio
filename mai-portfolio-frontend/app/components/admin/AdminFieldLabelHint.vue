<script setup lang="ts">
/**
 * 表单 Label 行内悬浮提示：默认隐藏且不占垂直布局高度，
 * 避免多列网格因说明文字行数不同而导致输入控件错位。
 * 标签文本与帮助按钮保持兄弟关系，避免可标记控件嵌套；
 * 支持悬停完整标签/图标与浮层、键盘聚焦及点击/键盘单一逻辑开关，
 * 并分别维护指针、焦点与点击固定状态，满足 WCAG 1.4.13 要求。
 */
defineProps<{
  label: string
  hint: string
  forId?: string
  descriptionId?: string
  required?: boolean
}>()

type HoverZone = 'wrapper' | 'content'

type PointerOutsideEvent = {
  defaultPrevented?: boolean
  target?: EventTarget | null
  detail?: {
    originalEvent?: {
      target?: EventTarget | null
    }
  }
}

const CLOSE_DELAY_MS = 240

const wrapperRef = useTemplateRef<HTMLSpanElement>('wrapperRef')
const hovered = ref(false)
const focused = ref(false)
const pinned = ref(false)
const open = computed(() => hovered.value || focused.value || pinned.value)

let closeTimer: ReturnType<typeof setTimeout> | undefined
let pointerDownTimer: ReturnType<typeof setTimeout> | undefined
let pointerDownOnTrigger = false
let pointerInWrapper = false
let pointerInContent = false

function clearCloseTimer() {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = undefined
  }
}

function clearPointerDownTimer() {
  if (pointerDownTimer) {
    clearTimeout(pointerDownTimer)
    pointerDownTimer = undefined
  }
}

function resetPointerDownSoon() {
  clearPointerDownTimer()
  pointerDownTimer = setTimeout(() => {
    pointerDownOnTrigger = false
    pointerDownTimer = undefined
  }, 0)
}

function isPointerInsideHoverZone() {
  return pointerInWrapper || pointerInContent
}

function setPointerInZone(zone: HoverZone, inside: boolean) {
  if (zone === 'wrapper') {
    pointerInWrapper = inside
  } else {
    pointerInContent = inside
  }
}

function isTargetInsideWrapper(event: PointerOutsideEvent): boolean {
  const wrapper = wrapperRef.value
  const target = event.target ?? event.detail?.originalEvent?.target
  if (!wrapper || !target) {
    return false
  }
  return typeof wrapper.contains === 'function' && wrapper.contains(target as Node)
}

function handlePointerDown() {
  pointerDownOnTrigger = true
  clearPointerDownTimer()
  if (typeof document !== 'undefined') {
    document.addEventListener('pointerup', resetPointerDownSoon, { once: true })
  }
}

function handleEnter(zone: HoverZone) {
  setPointerInZone(zone, true)
  clearCloseTimer()
  hovered.value = true
}

function handleLeave(zone: HoverZone) {
  setPointerInZone(zone, false)
  clearCloseTimer()
  if (isPointerInsideHoverZone()) {
    return
  }
  closeTimer = setTimeout(() => {
    hovered.value = false
    closeTimer = undefined
  }, CLOSE_DELAY_MS)
}

function handleFocus() {
  if (pointerDownOnTrigger) {
    return
  }
  clearCloseTimer()
  focused.value = true
}

function handleBlur() {
  focused.value = false
  pinned.value = false
}

function dismiss() {
  clearCloseTimer()
  pointerInContent = false
  hovered.value = false
  focused.value = false
  pinned.value = false
}

function handlePointerDownOutside(event: PointerOutsideEvent) {
  if (event.defaultPrevented || isTargetInsideWrapper(event)) {
    return
  }
  dismiss()
}

function handleToggle() {
  clearCloseTimer()
  pointerDownOnTrigger = false
  if (open.value) {
    dismiss()
  } else {
    pinned.value = true
  }
}

function handleOpenChange(next: boolean) {
  if (next || focused.value || pinned.value || isPointerInsideHoverZone()) {
    return
  }
  clearCloseTimer()
  hovered.value = false
}

function cleanup() {
  clearCloseTimer()
  clearPointerDownTimer()
  if (typeof document !== 'undefined') {
    document.removeEventListener('pointerup', resetPointerDownSoon)
  }
}

onBeforeUnmount(cleanup)
</script>

<template>
  <span class="inline-flex items-center gap-1 text-sm leading-5">
    <span
      ref="wrapperRef"
      class="inline-flex items-center gap-1"
      @pointerenter="handleEnter('wrapper')"
      @pointerleave="handleLeave('wrapper')"
    >
      <label v-if="forId" :for="forId" class="font-medium text-default">
        {{ label }}<span v-if="required" class="ms-0.5 text-error" aria-hidden="true">*</span>
      </label>
      <span v-else class="font-medium text-default">
        {{ label }}<span v-if="required" class="ms-0.5 text-error" aria-hidden="true">*</span>
      </span>
      <UTooltip
        :open="open"
        :text="hint"
        :reference="wrapperRef ?? undefined"
        :disable-closing-trigger="true"
        :content="{
          side: 'top',
          sideOffset: 6,
          onEscapeKeyDown: dismiss,
          onPointerDownOutside: handlePointerDownOutside,
        }"
        :ui="{ content: 'h-auto max-w-72 items-start p-0 leading-5' }"
        @update:open="handleOpenChange"
      >
        <button
          type="button"
          class="inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full text-dimmed transition-colors hover:text-highlighted focus-visible:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
          :aria-label="`${label}说明`"
          :aria-expanded="open"
          @pointerdown="handlePointerDown"
          @focus="handleFocus"
          @blur="handleBlur"
          @click.prevent="handleToggle"
        >
          <UIcon name="i-lucide-circle-help" class="size-3.5" aria-hidden="true" />
        </button>
        <template #content>
          <span
            class="block whitespace-normal break-words px-2.5 py-1.5"
            @pointerenter="handleEnter('content')"
            @pointerleave="handleLeave('content')"
          >
            {{ hint }}
          </span>
        </template>
      </UTooltip>
    </span>
    <span v-if="descriptionId" :id="descriptionId" class="sr-only">{{ hint }}</span>
  </span>
</template>
