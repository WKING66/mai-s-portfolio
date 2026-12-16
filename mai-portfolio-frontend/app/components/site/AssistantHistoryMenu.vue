<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import type { ConversationSummary } from '../../api/agentChat'
import {
  ASSISTANT_HISTORY_INITIAL_VISIBLE,
  buildHistoryMenuGroups,
  computeFallbackPopoverPosition,
  formatHistoryTimeLabel,
  resolveConversationLabel,
} from '../../utils/site/assistantHistory'

/**
 * AI 侧边栏头部历史会话下拉菜单（搜索过滤、时间分组、当前项勾选、展开更早、游标加载更多与新建对话）。
 * 优先使用原生 Popover API + CSS Anchor Positioning，并在不支持 anchor positioning 或 focusgroup 的浏览器中平滑回退。
 */
const props = withDefaults(
  defineProps<{
    histories: readonly ConversationSummary[]
    conversationId?: string
    currentTitle: string
    nextCursor: string | null
    disabled?: boolean
  }>(),
  {
    conversationId: undefined,
    disabled: false,
  },
)

const emit = defineEmits<{
  openMenu: []
  select: [conversationId: string]
  loadMore: []
  newConversation: []
}>()

const menuId = `assistant-history-menu-${useId()}`
const triggerId = `assistant-history-trigger-${useId()}`
const triggerEl = useTemplateRef<HTMLButtonElement>('triggerEl')
const popoverEl = useTemplateRef<HTMLDivElement>('popoverEl')
const listEl = useTemplateRef<HTMLDivElement>('listEl')
const searchEl = useTemplateRef<HTMLInputElement>('searchEl')

const menuOpen = ref(false)
const searchQuery = ref('')
const showAllLoaded = ref(false)
const isMounted = ref(false)
const hasNativePopover = ref(true)
const hasNativeFocusGroup = ref(false)
let observedPanel: HTMLElement | null = null

const menuFocusAttrs = computed<Record<string, string | undefined>>(() => ({
  focusgroup: 'menu nomemory',
  role: hasNativeFocusGroup.value ? undefined : 'menu',
}))

const itemRole = computed(() => (hasNativeFocusGroup.value ? undefined : 'menuitem'))

const menuView = computed(() =>
  buildHistoryMenuGroups(props.histories, {
    query: searchQuery.value,
    showAll: showAllLoaded.value,
  }),
)

const countBadgeText = computed(() => {
  if (!props.histories.length) {
    return ''
  }
  return props.nextCursor ? `${props.histories.length}+` : String(props.histories.length)
})

const canToggleCollapse = computed(
  () =>
    !searchQuery.value.trim() &&
    props.histories.length > ASSISTANT_HISTORY_INITIAL_VISIBLE &&
    (menuView.value.hiddenCount > 0 || (showAllLoaded.value && !props.nextCursor)),
)

const showLoadMore = computed(
  () =>
    Boolean(props.nextCursor) &&
    (Boolean(searchQuery.value.trim()) || showAllLoaded.value || menuView.value.hiddenCount === 0),
)

function supportsNativePopover(): boolean {
  return typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype
}

function supportsAnchorPositioning(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area: block-end')
  )
}

function resolveContainingBlockOffset(popover: HTMLElement) {
  const offsetParent = popover.offsetParent
  if (
    offsetParent instanceof HTMLElement &&
    offsetParent !== document.body &&
    offsetParent !== document.documentElement
  ) {
    return offsetParent.getBoundingClientRect()
  }
  return null
}

// 不支持 CSS Anchor Positioning 时按触发按钮位置钳制到视口内，并扣除潜在非视口包含块偏移，防止飞出屏幕。
function positionFallbackPopover() {
  if (supportsAnchorPositioning() || !popoverEl.value || !triggerEl.value) {
    return
  }
  const rect = triggerEl.value.getBoundingClientRect()
  const popover = popoverEl.value
  const pos = computeFallbackPopoverPosition(
    rect,
    { width: popover.offsetWidth || 340, height: popover.offsetHeight || 280 },
    { width: window.innerWidth, height: window.innerHeight },
    resolveContainingBlockOffset(popover),
  )
  popover.style.left = `${pos.left}px`
  popover.style.top = `${pos.top}px`
}

function handleToggle(event: Event) {
  const toggleEvent = event as ToggleEvent
  const isOpen = toggleEvent.newState === 'open'
  menuOpen.value = isOpen
  if (!isOpen) {
    return
  }
  emit('openMenu')
  void nextTick(() => {
    positionFallbackPopover()
    searchEl.value?.focus({ preventScroll: true })
  })
}

function toggleFallback() {
  if (supportsNativePopover()) {
    return
  }
  menuOpen.value = !menuOpen.value
  if (menuOpen.value) {
    emit('openMenu')
    void nextTick(() => {
      positionFallbackPopover()
      searchEl.value?.focus({ preventScroll: true })
    })
  }
}

function close() {
  if (supportsNativePopover() && popoverEl.value?.matches(':popover-open')) {
    popoverEl.value.hidePopover()
  }
  menuOpen.value = false
}

function selectConversation(id: string) {
  if (props.disabled) {
    return
  }
  close()
  emit('select', id)
}

function startNewConversation() {
  if (props.disabled) {
    return
  }
  close()
  emit('newConversation')
}

function toggleExpandLoaded() {
  showAllLoaded.value = !showAllLoaded.value
}

// 不支持原生 focusgroup 的浏览器提供方向键与 Home/End 菜单项导航回退。
function onListKeyDown(event: KeyboardEvent) {
  if (
    (typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype) ||
    !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
  ) {
    return
  }
  const container = listEl.value
  if (!container) {
    return
  }
  const items = [...container.querySelectorAll<HTMLButtonElement>('.history-item-btn')].filter(
    (button) => !button.disabled,
  )
  if (!items.length) {
    return
  }
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  const nextIndex = resolveNextMenuIndex(event.key, current, items.length)
  event.preventDefault()
  items[nextIndex]?.focus({ preventScroll: true })
}

function resolveNextMenuIndex(key: string, current: number, length: number): number {
  if (key === 'Home') {
    return 0
  }
  if (key === 'End') {
    return length - 1
  }
  const step = key === 'ArrowUp' ? -1 : 1
  return (current + step + length) % length
}

// 旧浏览器不支持原生 popover 轻关闭，在菜单内任意控件按 Escape 时就地关闭并阻断冒泡，避免连带关闭外层移动抽屉。
function closeFallbackOnEscape(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape' || supportsNativePopover() || !menuOpen.value) {
    return false
  }
  event.preventDefault()
  event.stopPropagation()
  close()
  triggerEl.value?.focus({ preventScroll: true })
  return true
}

function onPopoverKeyDown(event: KeyboardEvent) {
  closeFallbackOnEscape(event)
}

function onSearchKeyDown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    const first = listEl.value?.querySelector<HTMLButtonElement>('.history-item-btn:not(:disabled)')
    if (first) {
      event.preventDefault()
      first.focus({ preventScroll: true })
    }
    return
  }
  closeFallbackOnEscape(event)
}

function onOutsidePointerDown(event: PointerEvent) {
  if (supportsNativePopover() || !menuOpen.value) {
    return
  }
  const target = event.target as Node | null
  if (target && !popoverEl.value?.contains(target) && !triggerEl.value?.contains(target)) {
    close()
  }
}

function onPanelTransitionEnd(event: TransitionEvent) {
  if (
    menuOpen.value &&
    event.target === observedPanel &&
    (event.propertyName === 'transform' || event.propertyName === 'width')
  ) {
    positionFallbackPopover()
  }
}

onMounted(() => {
  isMounted.value = true
  hasNativePopover.value = supportsNativePopover()
  hasNativeFocusGroup.value =
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype
  if (!hasNativePopover.value) {
    document.addEventListener('pointerdown', onOutsidePointerDown)
  }
  observedPanel = triggerEl.value?.closest<HTMLElement>('.assistant-panel') ?? null
  observedPanel?.addEventListener('transitionend', onPanelTransitionEnd)
  window.addEventListener('resize', positionFallbackPopover, { passive: true })
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onOutsidePointerDown)
  observedPanel?.removeEventListener('transitionend', onPanelTransitionEnd)
  observedPanel = null
  window.removeEventListener('resize', positionFallbackPopover)
})

defineExpose({ close })
</script>

<template>
  <div class="history-menu-host">
    <button
      :id="triggerId"
      ref="triggerEl"
      type="button"
      class="history-trigger"
      :popovertarget="menuId"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      :title="
        histories.length ? `切换历史会话（已加载 ${histories.length} 条）` : '切换或查看历史会话'
      "
      @click="toggleFallback"
    >
      <span class="history-trigger-icon" aria-hidden="true">
        <UIcon name="i-lucide-history" class="size-4" />
      </span>
      <span class="history-trigger-title">{{ currentTitle }}</span>
      <span v-if="countBadgeText" class="history-count-badge">{{ countBadgeText }}</span>
      <UIcon
        name="i-lucide-chevron-down"
        class="history-trigger-chevron size-3.5"
        aria-hidden="true"
      />
    </button>

    <!-- 不支持原生 Popover 的旧浏览器将菜单 Teleport 至 body，避免位于侧栏 transform 动画包含块内；现代浏览器原地保留。 -->
    <Teleport to="body" :disabled="!isMounted || hasNativePopover">
      <div
        :id="menuId"
        ref="popoverEl"
        popover="auto"
        class="history-popover assistant-history-popover"
        :class="{ 'is-fallback-open': menuOpen && !hasNativePopover }"
        :aria-hidden="!menuOpen || undefined"
        data-assistant-selection-ignore
        @toggle="handleToggle"
        @keydown="onPopoverKeyDown"
      >
        <div class="history-menu-search">
          <UIcon name="i-lucide-search" class="size-3.5 shrink-0 text-muted" aria-hidden="true" />
          <input
            ref="searchEl"
            v-model="searchQuery"
            type="search"
            placeholder="搜索历史会话…"
            aria-label="搜索历史会话"
            @keydown="onSearchKeyDown"
          />
        </div>

        <div
          ref="listEl"
          class="history-menu-list"
          v-bind="menuFocusAttrs"
          :aria-labelledby="triggerId"
          @keydown="onListKeyDown"
        >
          <div v-if="!menuView.groups.length" class="history-empty">
            {{ searchQuery.trim() ? '没有匹配的历史会话' : '暂无历史会话' }}
          </div>
          <template v-for="group in menuView.groups" :key="group.label">
            <div class="history-group-label">{{ group.label }}</div>
            <div
              v-for="item in group.items"
              :key="item.conversationId"
              class="history-menu-row"
              :class="{ 'is-active': item.conversationId === conversationId }"
            >
              <button
                type="button"
                class="history-item-btn"
                :role="itemRole"
                :aria-current="item.conversationId === conversationId ? 'true' : undefined"
                :disabled="disabled"
                @click="selectConversation(item.conversationId)"
              >
                <span class="history-item-check" aria-hidden="true">{{
                  item.conversationId === conversationId ? '✓' : ''
                }}</span>
                <span class="history-item-main">
                  <span class="history-item-title">{{ resolveConversationLabel(item) }}</span>
                  <span class="history-item-meta">
                    <time :datetime="item.updatedAt">{{
                      formatHistoryTimeLabel(item.updatedAt)
                    }}</time>
                  </span>
                </span>
              </button>
            </div>
          </template>
        </div>

        <div class="history-menu-footer">
          <div class="history-footer-left">
            <button
              v-if="canToggleCollapse"
              type="button"
              class="history-footer-muted"
              @click="toggleExpandLoaded"
            >
              {{
                menuView.hiddenCount > 0 ? `展开更早的 ${menuView.hiddenCount} 条` : '收起更早会话'
              }}
            </button>
            <button
              v-if="showLoadMore"
              type="button"
              class="history-footer-muted"
              :disabled="disabled"
              @click="emit('loadMore')"
            >
              加载更多历史
            </button>
          </div>
          <button
            type="button"
            class="history-footer-btn"
            :disabled="disabled"
            @click="startNewConversation"
          >
            ＋ 新建对话
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.history-menu-host {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  align-items: center;
}
.history-trigger {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  max-width: 100%;
  height: 34px;
  padding: 0 10px 0 8px;
  border-radius: 9px;
  border: 1px solid transparent;
  color: var(--site-text);
  font-size: 13.5px;
  font-weight: 600;
  transition:
    background-color 150ms ease,
    border-color 150ms ease;
}
.history-trigger:hover,
.history-trigger[aria-expanded='true'] {
  background: var(--site-bg-muted);
  border-color: var(--site-line);
}
.history-trigger-icon {
  color: var(--site-accent);
  flex-shrink: 0;
  display: inline-grid;
  place-items: center;
}
.history-trigger-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.history-count-badge {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--site-accent) 13%, transparent);
  color: var(--site-accent);
  flex-shrink: 0;
}
.history-trigger-chevron {
  flex-shrink: 0;
  color: var(--site-muted);
  transition: transform 160ms ease;
}
.history-trigger[aria-expanded='true'] .history-trigger-chevron {
  transform: rotate(180deg);
}

.history-popover {
  margin: 0;
  padding: 0;
  width: min(348px, calc(100vw - 24px));
  border: 1px solid var(--site-line);
  border-radius: 13px;
  background: var(--site-surface);
  color: var(--site-text);
  box-shadow: 0 14px 36px rgb(24 44 40 / 14%);
  overflow: hidden;
}
:global(:root[data-theme='dark']) .history-popover {
  box-shadow: 0 16px 40px rgb(0 0 0 / 48%);
}

@supports (position-area: block-end) {
  .history-popover {
    position-area: block-end span-inline-end;
    position-try-fallbacks:
      flip-block,
      flip-inline,
      flip-block flip-inline;
    inset: auto;
    margin-block-start: 6px;
  }
}
@supports not (position-area: block-end) {
  .history-popover {
    position: fixed;
    inset: auto;
    z-index: 80;
  }
}
@supports not selector(:popover-open) {
  .history-popover {
    display: none;
  }
  .history-popover.is-fallback-open {
    display: block;
  }
}

@media (prefers-reduced-motion: no-preference) {
  @supports selector(:popover-open) {
    .history-popover {
      opacity: 0;
      translate: 0 -6px;
      transition:
        opacity 0.14s ease,
        translate 0.14s ease,
        display 0.14s ease,
        overlay 0.14s ease;
      transition-behavior: allow-discrete;
    }
    .history-popover:popover-open {
      opacity: 1;
      translate: 0 0;
      transition-duration: 0.11s;
    }
  }
}

.history-menu-search {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--site-line);
  background: color-mix(in srgb, var(--site-bg-muted) 55%, var(--site-surface));
}
.history-menu-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  font-size: 13px;
  color: var(--site-text);
  outline: none;
}
.history-menu-search input::placeholder {
  color: var(--site-muted);
}
.history-menu-list {
  max-height: min(360px, 52dvh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px;
}
.history-group-label {
  padding: 7px 9px 4px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--site-muted);
}
.history-menu-row {
  position: relative;
  display: flex;
  align-items: center;
  border-radius: 8px;
}
.history-menu-row:hover {
  background: var(--site-bg-muted);
}
.history-menu-row.is-active {
  background: color-mix(in srgb, var(--site-accent) 11%, var(--site-surface));
}
.history-item-btn {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 9px;
  border-radius: 8px;
  text-align: left;
}
.history-item-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.history-item-check {
  width: 14px;
  flex-shrink: 0;
  font-size: 12px;
  font-weight: 700;
  color: var(--site-accent);
  text-align: center;
}
.history-item-main {
  flex: 1 1 auto;
  min-width: 0;
}
.history-item-title {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--site-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.history-menu-row.is-active .history-item-title {
  color: var(--site-accent);
  font-weight: 650;
}
.history-item-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: 11px;
  color: var(--site-muted);
}
.history-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--site-muted);
}
.history-menu-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-top: 1px solid var(--site-line);
  background: color-mix(in srgb, var(--site-bg-muted) 45%, var(--site-surface));
}
.history-footer-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.history-footer-btn {
  font-size: 12px;
  font-weight: 600;
  color: var(--site-accent);
  padding: 5px 9px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.history-footer-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--site-accent) 12%, transparent);
}
.history-footer-btn:disabled,
.history-footer-muted:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.history-footer-muted {
  font-size: 11.5px;
  color: var(--site-muted);
  padding: 4px 6px;
  border-radius: 6px;
  white-space: nowrap;
}
.history-footer-muted:hover:not(:disabled) {
  color: var(--site-text);
  background: var(--site-bg-muted);
}
@media (prefers-reduced-motion: reduce) {
  .history-trigger,
  .history-trigger-chevron,
  .history-popover {
    transition: none;
  }
}
</style>

<style>
@media (prefers-reduced-motion: no-preference) {
  @supports selector(:popover-open) {
    .assistant-history-popover:popover-open {
      @starting-style {
        opacity: 0;
        translate: 0 -6px;
      }
    }
  }
}
</style>
