<script setup lang="ts">
import type { DocumentSearchAdapter } from '../../utils/search/textSearch'
import { nextTextMatch } from '../../utils/search/textSearch'

const props = withDefaults(
  defineProps<{
    adapter: DocumentSearchAdapter
    replaceable?: boolean
    disabled?: boolean
    mobileTop?: string
  }>(),
  { replaceable: false, disabled: false, mobileTop: undefined },
)
const emit = defineEmits<{ 'update:open': [open: boolean] }>()
const opened = ref(false)
watch(opened, (value) => emit('update:open', value))
const replacing = ref(false)
const query = ref('')
const replacement = ref('')
const total = ref(0)
const index = ref(-1)
const busy = ref(false)
const message = ref('')
const historyAction = ref<'undo' | 'redo' | null>(null)
const searchInput = useTemplateRef<HTMLInputElement>('searchInput')
const panel = useTemplateRef<HTMLElement>('panel')
const panelPosition = ref<{ x: number; y: number } | null>(null)
let drag: { id: number; x: number; y: number; left: number; top: number } | null = null
function placePanel(x: number, y: number) {
  const element = panel.value
  if (!element) {
    return
  }
  const rect = element.getBoundingClientRect()
  const minimumTop =
    (document.querySelector('.site-header')?.getBoundingClientRect().bottom ?? 0) + 8
  panelPosition.value = {
    x: innerWidth <= 1199 ? 0 : Math.max(8, Math.min(x, innerWidth - rect.width - 8)),
    y: Math.max(minimumTop, Math.min(y, innerHeight - rect.height - 8)),
  }
}
function fitPanel() {
  if (panelPosition.value) {
    placePanel(panelPosition.value.x, panelPosition.value.y)
  }
}
function dragStart(event: PointerEvent) {
  if (
    event.button !== 0 ||
    (event.target instanceof Element && event.target.closest('button, input'))
  ) {
    return
  }
  const rect = panel.value?.getBoundingClientRect()
  if (!rect) {
    return
  }
  event.preventDefault()
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
function dragMove(event: PointerEvent) {
  if (drag?.id === event.pointerId) {
    placePanel(drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y)
  }
}
function dragEnd() {
  drag = null
}
const steps = new Map<string, [number, number]>([
  ['ArrowLeft', [-1, 0]],
  ['ArrowRight', [1, 0]],
  ['ArrowUp', [0, -1]],
  ['ArrowDown', [0, 1]],
])
function movePanel(event: KeyboardEvent) {
  const stepDirection = steps.get(event.key)
  if (event.target !== event.currentTarget || !stepDirection) {
    return
  }
  const rect = panel.value?.getBoundingClientRect()
  if (rect) {
    event.preventDefault()
    const step = event.shiftKey ? 40 : 10
    placePanel(rect.left + stepDirection[0] * step, rect.top + stepDirection[1] * step)
  }
}
watch(replacing, async () => {
  await nextTick()
  fitPanel()
})
let timer: ReturnType<typeof setTimeout> | undefined
let disconnect = () => {}
let previousFocus: HTMLElement | undefined
let version = 0
let historyFields: { query: string; replacement: string } | undefined
const counter = computed(() =>
  query.value ? `${index.value < 0 ? 0 : index.value + 1} / ${total.value}` : '',
)
const cannotReplace = computed(
  () => busy.value || !total.value || !props.replaceable || replacement.value === query.value,
)

async function refresh(locate: boolean) {
  const current = ++version
  try {
    total.value = props.adapter.find(query.value)
    index.value = total.value ? Math.min(Math.max(index.value, 0), total.value - 1) : -1
    await props.adapter.activate(index.value, locate)
  } catch (cause) {
    if (current !== version || !opened.value) {
      return false
    }
    message.value = cause instanceof Error ? cause.message : '无法查找当前正文，请重试。'
    total.value = 0
    index.value = -1
  } finally {
    if (current === version) {
      busy.value = false
    }
  }
  return current === version && opened.value
}
function schedule(locate = false, delay = 250) {
  if (!opened.value) {
    return
  }
  version++
  busy.value = Boolean(query.value)
  clearTimeout(timer)
  // 只有面板打开时才观察正文；正文输入立即落地，查找等短暂停顿后再更新。
  timer = setTimeout(() => void refresh(locate), delay)
}
watch(query, () => {
  index.value = -1
  message.value = ''
  schedule(true, 120)
})
watch(
  () => props.replaceable,
  (value) => {
    if (!value) {
      replacing.value = false
      historyAction.value = null
    }
  },
)
watch(
  () => props.disabled,
  (value) => {
    if (value) {
      close(false)
    }
  },
)
async function open(replace = false) {
  if (props.disabled) {
    return
  }
  replacing.value = replace && props.replaceable
  if (!opened.value) {
    previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    opened.value = true
    historyAction.value = null
    disconnect = props.adapter.observe(() => {
      historyAction.value = null
      message.value = ''
      schedule()
    })
    schedule(true, 0)
  }
  await nextTick()
  focusSearch()
  searchInput.value?.select()
}
function close(focus = true) {
  if (!opened.value) {
    return
  }
  opened.value = false
  dragEnd()
  panelPosition.value = null
  version++
  clearTimeout(timer)
  disconnect()
  disconnect = () => {}
  if (focus) {
    if (props.adapter.focus) {
      props.adapter.focus(index.value)
    } else {
      previousFocus?.focus({ preventScroll: true })
    }
  }
  props.adapter.clear()
  previousFocus = undefined
  query.value = ''
  replacement.value = ''
  total.value = 0
  index.value = -1
  message.value = ''
  historyAction.value = null
  historyFields = undefined
  busy.value = false
}
async function move(direction: -1 | 1) {
  if (busy.value) {
    const first = index.value < 0
    clearTimeout(timer)
    if (!(await refresh(false))) {
      return
    }
    if (first) {
      await props.adapter.activate(index.value, true)
      return
    }
  }
  if (!total.value) {
    return
  }
  index.value = nextTextMatch(index.value, total.value, direction)
  await props.adapter.activate(index.value, true)
}
function focusSearch() {
  searchInput.value?.focus({ preventScroll: true })
}
function activeSearch(current: number) {
  return current === version && opened.value
}
function recordHistory(action: typeof historyAction.value, changed = true) {
  if (changed) {
    historyAction.value = action
  }
  historyFields = { query: query.value, replacement: replacement.value }
}
async function replacementFailed(cause: unknown, current: number) {
  if (!activeSearch(current)) {
    return
  }
  message.value = cause instanceof Error ? cause.message : '本次替换未完成，正文已保留。'
  clearTimeout(timer)
  await refresh(false)
}

async function replace(all: boolean) {
  if (cannotReplace.value || !props.adapter.replace) {
    return
  }
  busy.value = true
  let current = version
  try {
    const result = props.adapter.replace(index.value, replacement.value, all)
    clearTimeout(timer)
    current = ++version
    recordHistory('undo', result.replaced > 0)
    total.value = result.total
    index.value = result.next
    // 替换按钮可能随零命中禁用，主动保留面板焦点，使紧接着的 Ctrl+Z 有效。
    focusSearch()
    await props.adapter.activate(index.value, !all && result.replaced > 0)
    if (!activeSearch(current)) {
      return
    }
    message.value = result.replaced ? `已替换 ${result.replaced} 处，可撤销。` : '正文没有变化。'
  } catch (cause) {
    await replacementFailed(cause, current)
  } finally {
    if (current === version) {
      busy.value = false
    }
  }
}
async function history(direction: 'undo' | 'redo') {
  const result = props.adapter.history?.(direction, query.value)
  if (!result) {
    return
  }
  clearTimeout(timer)
  const current = ++version
  total.value = result.total
  index.value = result.next
  focusSearch()
  await props.adapter.activate(index.value, result.locate)
  if (!activeSearch(current)) {
    return
  }
  busy.value = false
  recordHistory(direction === 'undo' ? 'redo' : 'undo')
  message.value = direction === 'undo' ? '本次替换已撤销。' : '本次替换已重做。'
}
function openShortcut(event: KeyboardEvent) {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('[role="dialog"]') && !panel.value?.contains(target)) {
    return
  }
  event.preventDefault()
  void open(event.shiftKey)
}
function ownsHistory(target: EventTarget | null) {
  if (!(target instanceof Element) || !panel.value?.contains(target)) {
    return false
  }
  // 输入框改字后保留原生撤销，避免误撤正文。
  return (
    !(target instanceof HTMLInputElement) ||
    (historyFields?.query === query.value && historyFields?.replacement === replacement.value)
  )
}
function historyShortcut(event: KeyboardEvent) {
  if (!opened.value || !historyAction.value || !ownsHistory(event.target)) {
    return
  }
  event.preventDefault()
  const direction = event.shiftKey || event.key.toLowerCase() === 'y' ? 'redo' : 'undo'
  if (direction === historyAction.value) {
    void history(direction)
  }
}
function isCommandShortcut(event: KeyboardEvent) {
  return (event.ctrlKey || event.metaKey) && !event.altKey
}
function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) {
    return
  }
  if (event.key === 'Escape' && opened.value) {
    event.preventDefault()
    close()
    return
  }
  if (!isCommandShortcut(event)) {
    return
  }
  const key = event.key.toLowerCase()
  if (key === 'f') {
    return openShortcut(event)
  }
  if (['z', 'y'].includes(key)) {
    return historyShortcut(event)
  }
}
function pasteText(event: ClipboardEvent) {
  if (/[\r\n]/.test(event.clipboardData?.getData('text/plain') ?? '')) {
    event.preventDefault()
    message.value = '查找和替换仅支持单行文字；可以输入空格。'
  }
}
function inputKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault()
    void move(event.shiftKey ? -1 : 1)
  }
}
function toggle(replace = false) {
  if (opened.value) {
    close()
    return
  }
  void open(replace)
}
const panelStyle = computed(() => {
  const style: Record<string, string> = {}
  if (props.mobileTop) {
    style['--document-search-mobile-top'] = props.mobileTop
  }
  if (panelPosition.value) {
    style.left = panelPosition.value.x + 'px'
    style.top = panelPosition.value.y + 'px'
    style.right = 'auto'
  }
  return Object.keys(style).length ? style : undefined
})
defineExpose({ open, close, toggle, opened })
onMounted(() => {
  window.addEventListener('keydown', keydown)
  window.addEventListener('resize', fitPanel)
  window.visualViewport?.addEventListener('resize', fitPanel)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', keydown)
  window.removeEventListener('resize', fitPanel)
  window.visualViewport?.removeEventListener('resize', fitPanel)
  close(false)
})
</script>

<template>
  <UButton
    icon="i-lucide-search"
    color="neutral"
    variant="outline"
    class="document-search-trigger"
    aria-label="查找正文"
    title="查找正文（Ctrl / ⌘ + F）"
    :disabled="disabled"
    :aria-expanded="opened"
    @click="open()"
  />
  <Teleport to="body">
    <section
      v-if="opened"
      ref="panel"
      role="dialog"
      :aria-label="replaceable ? '正文查找与替换' : '正文查找'"
      class="document-search-panel"
      :style="panelStyle"
      data-document-search-panel
    >
      <div
        class="document-search-heading"
        role="group"
        tabindex="0"
        aria-label="拖动查找面板，方向键可移动"
        title="拖动此处移动面板，也可聚焦后使用方向键"
        @pointerdown="dragStart"
        @pointermove="dragMove"
        @pointerup="dragEnd"
        @pointercancel="dragEnd"
        @lostpointercapture="dragEnd"
        @keydown="movePanel"
      >
        <UIcon
          name="i-lucide-grip-horizontal"
          class="size-4 shrink-0 text-muted"
          aria-hidden="true"
        />
        <div role="tablist" aria-label="查找方式" class="document-search-tabs">
          <button
            type="button"
            role="tab"
            :aria-selected="!replacing"
            :class="{ selected: !replacing }"
            @click="replacing = false"
          >
            查找
          </button>
          <button
            v-if="replaceable"
            type="button"
            role="tab"
            :aria-selected="replacing"
            :class="{ selected: replacing }"
            @click="replacing = true"
          >
            替换
          </button>
        </div>
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="关闭正文查找"
          @click="close()"
        />
      </div>
      <div class="document-search-field">
        <UIcon name="i-lucide-search" class="size-4 shrink-0 text-muted" />
        <input
          ref="searchInput"
          v-model="query"
          aria-label="查找内容"
          placeholder="查找正文"
          autocomplete="off"
          @keydown="inputKey"
          @paste="pasteText"
        />
        <span class="document-search-counter" aria-live="polite">{{
          busy ? '查找中…' : counter
        }}</span>
      </div>
      <div v-if="replacing" class="document-search-field mt-3">
        <UIcon name="i-lucide-replace" class="size-4 shrink-0 text-muted" />
        <input
          v-model="replacement"
          aria-label="替换为"
          placeholder="替换为（留空即删除）"
          autocomplete="off"
          @keydown="inputKey"
          @paste="pasteText"
        />
      </div>
      <div class="document-search-actions">
        <template v-if="replacing">
          <UButton size="xs" :disabled="cannotReplace" @click="replace(false)">替换</UButton>
          <UButton
            size="xs"
            color="neutral"
            variant="outline"
            :disabled="cannotReplace"
            @click="replace(true)"
            >全部替换</UButton
          >
        </template>
        <span class="flex-1" />
        <UButton
          icon="i-lucide-chevron-up"
          size="xs"
          color="neutral"
          variant="ghost"
          aria-label="上一处"
          title="上一处（Shift + Enter）"
          :disabled="busy || !total"
          @click="move(-1)"
        />
        <UButton
          icon="i-lucide-chevron-down"
          size="xs"
          color="neutral"
          variant="ghost"
          aria-label="下一处"
          title="下一处（Enter）"
          :disabled="busy || !total"
          @click="move(1)"
        />
      </div>
      <UButton
        v-if="historyAction && replaceable"
        size="xs"
        color="neutral"
        variant="link"
        :aria-label="historyAction === 'undo' ? '撤销上次替换' : '重做上次替换'"
        @click="history(historyAction)"
        >{{ historyAction === 'undo' ? '撤销替换' : '重做替换' }}</UButton
      >
      <p class="document-search-status" role="status">
        {{
          message ||
          (query && !busy && !total ? '未找到匹配内容' : '仅查找正文 · Enter 下一处 · Esc 关闭')
        }}
      </p>
    </section>
  </Teleport>
</template>

<style scoped>
.document-search-trigger {
  border: 1px solid var(--site-border-accented);
  background: var(--site-surface);
  box-shadow: var(--site-shadow);
}
.document-search-panel {
  position: fixed;
  z-index: 60;
  top: calc(var(--site-header-height, 5rem) + 4rem);
  right: max(1rem, env(safe-area-inset-right));
  width: min(23rem, calc(100vw - 2rem));
  max-height: calc(100dvh - var(--site-header-height, 5rem) - 5rem);
  overflow: auto;
  padding: 0.875rem;
  border: 1px solid var(--ui-border);
  border-radius: 0.875rem;
  background: var(--ui-bg-elevated);
  box-shadow: 0 12px 36px rgb(0 0 0 / 12%);
  color: var(--ui-text);
  font-size: 0.875rem;
}
.document-search-heading,
.document-search-tabs,
.document-search-actions,
.document-search-field {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.document-search-heading {
  justify-content: space-between;
  margin-bottom: 0.75rem;
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.document-search-tabs {
  margin-right: auto;
}
.document-search-heading:active {
  cursor: grabbing;
}
.document-search-heading:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: 4px;
}
.document-search-tabs button {
  padding: 0.25rem 0.5rem;
  border-bottom: 2px solid transparent;
  color: var(--ui-text-muted);
}
.document-search-tabs button.selected {
  border-color: var(--ui-primary);
  color: var(--ui-primary);
}
.document-search-field {
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--ui-border-accented);
  border-radius: 0.5rem;
  background: var(--ui-bg);
}
.document-search-field:focus-within {
  border-color: var(--ui-primary);
  outline: 2px solid color-mix(in srgb, var(--ui-primary) 15%, transparent);
}
.document-search-field input {
  min-width: 0;
  width: 100%;
  outline: none;
  background: transparent;
}
.document-search-counter {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  font-size: 0.75rem;
  color: var(--ui-text-muted);
}
.document-search-actions {
  margin-top: 0.75rem;
}
.document-search-status {
  margin: 0.5rem 0 0;
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--ui-text-muted);
}
@media (max-width: 1199px) {
  .document-search-panel {
    left: 0;
    right: 0;
    width: 100%;
    top: var(--document-search-mobile-top, calc(var(--site-header-height, 5rem) + 6rem));
    max-height: calc(100dvh - var(--site-header-height, 5rem) - 7rem);
    padding-inline: max(1rem, env(safe-area-inset-left));
    border-radius: 0 0 0.875rem 0.875rem;
  }
}
</style>
