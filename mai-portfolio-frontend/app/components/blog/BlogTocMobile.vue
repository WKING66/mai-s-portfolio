<script setup lang="ts">
import type { TocLink } from 'comark/plugins/toc'
import {
  MOBILE_TOC_ITEM_BASE_PADDING,
  MOBILE_TOC_RAIL_BASE_X,
  MOBILE_TOC_RAIL_STEP_X,
  MOBILE_TOC_RING_CIRCUMFERENCE,
  MOBILE_TOC_RING_RADIUS,
  buildMobileTocEntries,
  computeMobileDropdownMaxHeight,
  computeMobileRailState,
  computeMobileTocNavDelay,
  computeMobileTocRing,
  computePetPosition,
  normalizeTocPetUrl,
  parseTransformTranslateY,
  type MobileRailState,
  type SteppedRailPoint,
} from '../../utils/blog/mobileToc'

const props = withDefaults(
  defineProps<{
    items: TocLink[]
    selected: string
    minimumDepth: number
    contentCollapsedIds?: Set<string>
    readingProgress: number
    open: boolean
    visible?: boolean
    searchOpen?: boolean
    searchDisabled?: boolean
    petSrc?: string
    routeState?: string
  }>(),
  {
    contentCollapsedIds: undefined,
    visible: true,
    searchOpen: false,
    searchDisabled: false,
    petSrc: undefined,
    routeState: undefined,
  },
)

const emit = defineEmits<{
  'update:open': [open: boolean]
  navigate: [id: string]
  toggleSearch: []
  scrollTop: []
}>()

const PET_WIDTH = 36
const PET_HEIGHT = 30
const PET_HOP_MS = 340
const RING_CIRCUMFERENCE_TEXT = MOBILE_TOC_RING_CIRCUMFERENCE.toFixed(2)

const dropdownId = useId()
const runtimeConfig = useRuntimeConfig()
const wrapRef = useTemplateRef<HTMLElement>('wrapRef')
const triggerRef = useTemplateRef<HTMLButtonElement>('triggerRef')
const treeContainerRef = useTemplateRef<HTMLElement>('treeContainerRef')
const listRef = useTemplateRef<HTMLUListElement>('listRef')

const filterQuery = ref('')
const pendingTargetId = ref<string | null>(null)
const petLoadError = ref(false)
const petVisible = ref(false)
const petHopping = ref(false)
const petTransform = ref('translate3d(0px, 0px, 0)')
const dropdownMaxHeight = ref<string | undefined>(undefined)
const railWidth = ref(64)
const railHeight = ref(20)
const railState = shallowRef<MobileRailState>({
  trackPath: '',
  readPath: '',
  activePath: '',
  dot: null,
})

let layoutFrameId = 0
let petHopTimer: ReturnType<typeof setTimeout> | undefined
let pendingNavTimer: ReturnType<typeof setTimeout> | undefined
let pendingNavigationEpoch = 0
let containerObserver: ResizeObserver | undefined

// 1. 解析可替换单一静态桌宠地址；为空或加载失败时静默隐藏槽位，零破图占位。
const resolvedPetUrl = computed(() =>
  normalizeTocPetUrl(props.petSrc, runtimeConfig.public?.tocPetUrl as string | null | undefined),
)
const isPetEnabled = computed(() => Boolean(resolvedPetUrl.value) && !petLoadError.value)

watch(resolvedPetUrl, () => {
  petLoadError.value = false
  if (!resolvedPetUrl.value) {
    petVisible.value = false
  }
})

// 2. 环形进度与当前激活章节映射；供单行吸顶条与浮层共用同一事实来源。
const ring = computed(() => computeMobileTocRing(props.readingProgress))
const collapsedSet = computed(() => props.contentCollapsedIds ?? new Set<string>())
const allEntries = computed(() =>
  buildMobileTocEntries(props.items, collapsedSet.value, props.minimumDepth),
)
const filteredEntries = computed(() =>
  buildMobileTocEntries(props.items, collapsedSet.value, props.minimumDepth, filterQuery.value),
)
const selectedEntry = computed(
  () => allEntries.value.find((entry) => entry.id === props.selected) ?? allEntries.value[0],
)
const committedActiveId = computed(() => selectedEntry.value?.id ?? '')
const activeEntry = computed(() => {
  if (pendingTargetId.value) {
    const pending = allEntries.value.find((entry) => entry.id === pendingTargetId.value)
    if (pending) {
      return pending
    }
  }
  return selectedEntry.value
})
const activeId = computed(() => activeEntry.value?.id ?? '')
const currentTitle = computed(() => activeEntry.value?.text || '本篇目录')
const activeFullIndex = computed(() =>
  allEntries.value.findIndex((entry) => entry.id === activeId.value),
)
const canGoPrev = computed(() => activeFullIndex.value > 0)
const canGoNext = computed(
  () => activeFullIndex.value >= 0 && activeFullIndex.value < allEntries.value.length - 1,
)

function isReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function readRouteSnapshot(): string {
  if (props.routeState !== undefined) {
    return props.routeState
  }
  if (typeof window !== 'undefined' && window.location) {
    return `${window.location.pathname ?? ''}${window.location.search ?? ''}${window.location.hash ?? ''}`
  }
  return ''
}

function cancelPendingNavigation() {
  clearTimeout(pendingNavTimer)
  pendingNavTimer = undefined
  pendingTargetId.value = null
}

function invalidatePendingNavigation() {
  pendingNavigationEpoch++
  cancelPendingNavigation()
}

function focusTrigger() {
  triggerRef.value?.focus({ preventScroll: true })
}

function setOpen(nextOpen: boolean) {
  if (!nextOpen) {
    cancelPendingNavigation()
  }
  if (props.open !== nextOpen) {
    emit('update:open', nextOpen)
  }
}

function toggleDropdown() {
  if (!props.visible && !props.open) {
    return
  }
  setOpen(!props.open)
}

function closeAndRestoreFocus() {
  cancelPendingNavigation()
  if (!props.open) {
    return
  }
  setOpen(false)
  nextTick(focusTrigger)
}

function onSearchClick() {
  cancelPendingNavigation()
  if (props.open) {
    setOpen(false)
  }
  emit('toggleSearch')
}

function isTargetVisibleInList(targetId: string): boolean {
  return filteredEntries.value.some((entry) => entry.id === targetId)
}

function isPendingNavigationValid(
  targetId: string,
  scheduledEpoch: number,
  scheduledRoute: string,
): boolean {
  return (
    props.open &&
    props.visible &&
    pendingTargetId.value === targetId &&
    scheduledEpoch === pendingNavigationEpoch &&
    readRouteSnapshot() === scheduledRoute
  )
}

function commitDelayedNavigation(targetId: string, scheduledEpoch: number, scheduledRoute: string) {
  pendingNavTimer = undefined
  if (!isPendingNavigationValid(targetId, scheduledEpoch, scheduledRoute)) {
    pendingTargetId.value = null
    return
  }
  pendingTargetId.value = null
  emit('navigate', targetId)
}

function scheduleNavigation(targetId: string) {
  if (pendingNavTimer !== undefined && pendingTargetId.value === targetId) {
    return
  }
  cancelPendingNavigation()
  const delay = computeMobileTocNavDelay({
    isOpen: props.open,
    isPetEnabled: isPetEnabled.value,
    targetVisibleInList: isTargetVisibleInList(targetId),
    prefersReducedMotion: isReducedMotion(),
    targetId,
    currentActiveId: committedActiveId.value,
  })
  if (delay <= 0) {
    emit('navigate', targetId)
    return
  }
  const scheduledEpoch = pendingNavigationEpoch
  const scheduledRoute = readRouteSnapshot()
  // 先切换预览高亮、阶梯导轨与桌宠跳跃动画，待桌宠落位后再关闭浮层并滚动正文。
  pendingTargetId.value = targetId
  requestAnimationFrame(scrollActiveIntoView)
  pendingNavTimer = setTimeout(
    () => commitDelayedNavigation(targetId, scheduledEpoch, scheduledRoute),
    delay,
  )
}

function onSelectItem(id: string) {
  scheduleNavigation(id)
}

function onStepSection(delta: -1 | 1) {
  const target = allEntries.value[activeFullIndex.value + delta]
  if (target) {
    scheduleNavigation(target.id)
  }
}

function onScrollTop() {
  cancelPendingNavigation()
  // 键盘触发「回顶」收起浮层后，将焦点稳定恢复至可见的目录触发按钮（preventScroll 避免打断滚回顶部）。
  closeAndRestoreFocus()
  emit('scrollTop')
}

function clearRailAndPet() {
  railState.value = { trackPath: '', readPath: '', activePath: '', dot: null }
  petVisible.value = false
}

function triggerPetHop() {
  clearTimeout(petHopTimer)
  petHopping.value = false
  requestAnimationFrame(() => {
    petHopping.value = true
    petHopTimer = setTimeout(() => {
      petHopping.value = false
    }, PET_HOP_MS)
  })
}

function positionPetOnRow(activeLi: HTMLElement | undefined, shouldHop: boolean) {
  if (!isPetEnabled.value || !activeLi || !treeContainerRef.value) {
    petVisible.value = false
    return
  }
  const button = activeLi.querySelector<HTMLElement>('.mtoc-item-btn')
  if (!button) {
    petVisible.value = false
    return
  }
  const { x, y } = computePetPosition({
    itemTop: activeLi.offsetTop,
    itemHeight: activeLi.offsetHeight,
    buttonRight: activeLi.offsetLeft + button.offsetLeft + button.offsetWidth,
    containerWidth: treeContainerRef.value.clientWidth || 300,
    petWidth: PET_WIDTH,
    petHeight: PET_HEIGHT,
  })
  petTransform.value = `translate3d(${x}px, ${y}px, 0)`
  petVisible.value = true
  if (shouldHop) {
    triggerPetHop()
  }
}

// 3. 按当前渲染条目实测纵坐标绘制 45° 阶梯双态轨道，并更新桌宠跟随位置。
function measureRailAndPet(shouldHop = false) {
  layoutFrameId = 0
  if (!props.open || !listRef.value) {
    return
  }
  const itemElements = Array.from(listRef.value.querySelectorAll<HTMLElement>('.mtoc-item'))
  if (!itemElements.length) {
    clearRailAndPet()
    return
  }
  let maxX = MOBILE_TOC_RAIL_BASE_X
  const points: SteppedRailPoint[] = itemElements.map((item) => {
    const indent = Number(item.dataset.indent || '0')
    const x = MOBILE_TOC_RAIL_BASE_X + indent * MOBILE_TOC_RAIL_STEP_X
    maxX = Math.max(maxX, x)
    return {
      id: item.dataset.tocId || '',
      x,
      yTop: item.offsetTop + 4,
      yMid: item.offsetTop + item.offsetHeight / 2,
      yBot: item.offsetTop + item.offsetHeight - 4,
    }
  })
  railHeight.value = Math.max(listRef.value.offsetHeight, 20)
  railWidth.value = Math.max(64, maxX + 12)
  railState.value = computeMobileRailState(points, activeId.value)
  const activeElement = itemElements.find((item) => item.dataset.tocId === activeId.value)
  positionPetOnRow(activeElement, shouldHop)
}

function scheduleMeasure(shouldHop = false) {
  if (!import.meta.client || !props.open) {
    return
  }
  cancelAnimationFrame(layoutFrameId)
  layoutFrameId = requestAnimationFrame(() => measureRailAndPet(shouldHop))
}

function scrollActiveIntoView() {
  const activeElement = listRef.value?.querySelector<HTMLElement>('.mtoc-item.is-active')
  activeElement?.scrollIntoView({ block: 'nearest' })
}

function onPetError() {
  petLoadError.value = true
  petVisible.value = false
}

function onPetLoad() {
  if (!resolvedPetUrl.value) {
    return
  }
  petLoadError.value = false
  scheduleMeasure(false)
}

// 4. 键盘 Esc 与浮层外点击关闭，确保与顶栏菜单、右下角 AI 悬浮球互斥且焦点可恢复。
function onWindowKeydown(event: KeyboardEvent) {
  if (!props.open || event.key !== 'Escape' || event.defaultPrevented) {
    return
  }
  event.preventDefault()
  closeAndRestoreFocus()
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!props.open || !(event.target instanceof Node)) {
    return
  }
  if (wrapRef.value?.contains(event.target)) {
    return
  }
  setOpen(false)
}

function measureVisibleViewportHeight(): number {
  const vv = window.visualViewport
  if (!vv) {
    return window.innerHeight
  }
  return Math.min(window.innerHeight, vv.offsetTop + vv.height)
}

function findAssistantLauncher(): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null
  }
  return document.querySelector<HTMLElement>('.assistant-launch')
}

function isLauncherVisible(launcher: HTMLElement): boolean {
  const style = getComputedStyle(launcher)
  return (
    !launcher.classList?.contains('is-hidden') &&
    style.display !== 'none' &&
    style.visibility !== 'hidden'
  )
}

function measureAssistantLauncherTop(): number | null {
  const launcher = findAssistantLauncher()
  if (!launcher || !isLauncherVisible(launcher)) {
    return null
  }
  const rect = launcher.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? rect.top : null
}

function measureStableBarBottom(bar: HTMLElement): number {
  const rect = bar.getBoundingClientRect()
  const translateY =
    typeof getComputedStyle === 'function'
      ? parseTransformTranslateY(getComputedStyle(bar)?.transform)
      : 0
  return rect.bottom - translateY
}

function updateDropdownMaxHeight() {
  const bar = wrapRef.value?.querySelector<HTMLElement>('.mtoc-bar-row')
  if (!bar || typeof window === 'undefined') {
    dropdownMaxHeight.value = undefined
    return
  }
  // 按实际可见视口、目录条最终落位底边及右下角 AI 悬浮按钮占位计算可用高度上限，短视口自然收缩不重叠。
  const maxHeight = computeMobileDropdownMaxHeight({
    viewportHeight: measureVisibleViewportHeight(),
    barBottom: measureStableBarBottom(bar),
    assistantTop: measureAssistantLauncherTop(),
  })
  dropdownMaxHeight.value = `${maxHeight}px`
}

function onWindowScroll() {
  if (props.open) {
    updateDropdownMaxHeight()
  }
}

function onWindowResize() {
  if (!props.open) {
    return
  }
  // 当窗口拉伸回桌面端导致移动条被 CSS 隐藏时自动关闭浮层，避免残留遮罩。
  if (wrapRef.value && getComputedStyle(wrapRef.value).display === 'none') {
    setOpen(false)
    return
  }
  updateDropdownMaxHeight()
  scheduleMeasure(false)
}

function blurIfFocusedInside() {
  if (typeof document === 'undefined') {
    return
  }
  const active = document.activeElement
  if (
    active &&
    typeof (active as HTMLElement).blur === 'function' &&
    wrapRef.value?.contains(active)
  ) {
    ;(active as HTMLElement).blur()
  }
}

watch(
  () => props.visible,
  (isVisible) => {
    if (isVisible) {
      return
    }
    cancelPendingNavigation()
    if (props.open) {
      setOpen(false)
    }
    blurIfFocusedInside()
  },
)

watch(
  () => props.items,
  () => {
    invalidatePendingNavigation()
  },
)

watch(
  () => props.routeState,
  () => {
    invalidatePendingNavigation()
  },
)

watch(
  () => props.open,
  async (isOpen) => {
    if (!import.meta.client) {
      return
    }
    if (!isOpen) {
      cancelPendingNavigation()
      filterQuery.value = ''
      petHopping.value = false
      dropdownMaxHeight.value = undefined
      return
    }
    updateDropdownMaxHeight()
    await nextTick()
    updateDropdownMaxHeight()
    scheduleMeasure(false)
    requestAnimationFrame(scrollActiveIntoView)
  },
)

watch(
  [activeId, filteredEntries, isPetEnabled],
  async ([nextActive], [prevActive]) => {
    if (!import.meta.client || !props.open) {
      return
    }
    await nextTick()
    scheduleMeasure(Boolean(nextActive && nextActive !== prevActive))
  },
  { flush: 'post' },
)

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown)
  window.addEventListener('resize', onWindowResize, { passive: true })
  window.addEventListener('scroll', onWindowScroll, { passive: true })
  window.addEventListener('popstate', invalidatePendingNavigation)
  window.addEventListener('hashchange', invalidatePendingNavigation)
  window.addEventListener('blog:heading-navigation', invalidatePendingNavigation)
  window.visualViewport?.addEventListener('resize', onWindowResize)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  if (typeof ResizeObserver !== 'undefined' && treeContainerRef.value) {
    containerObserver = new ResizeObserver(() => scheduleMeasure(false))
    containerObserver.observe(treeContainerRef.value)
  }
})

onBeforeUnmount(() => {
  invalidatePendingNavigation()
  cancelAnimationFrame(layoutFrameId)
  clearTimeout(petHopTimer)
  containerObserver?.disconnect()
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('scroll', onWindowScroll)
  window.removeEventListener('popstate', invalidatePendingNavigation)
  window.removeEventListener('hashchange', invalidatePendingNavigation)
  window.removeEventListener('blog:heading-navigation', invalidatePendingNavigation)
  window.visualViewport?.removeEventListener('resize', onWindowResize)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})

defineExpose({ focusTrigger })
</script>

<template>
  <div
    ref="wrapRef"
    class="blog-toc-mobile"
    :class="{ 'is-open': open, 'is-visible': visible }"
    :inert="!visible || undefined"
  >
    <div class="mtoc-bar-row">
      <button
        ref="triggerRef"
        type="button"
        class="mtoc-main-btn"
        :aria-expanded="open"
        :aria-controls="dropdownId"
        :aria-label="`文章目录，当前章节：${currentTitle}，阅读进度 ${ring.percent}%`"
        @click="toggleDropdown"
      >
        <svg
          class="mtoc-ring"
          :class="{ 'is-done': ring.isDone }"
          viewBox="0 0 32 32"
          width="30"
          height="30"
          aria-hidden="true"
        >
          <circle class="mtoc-ring-bg" cx="16" cy="16" :r="MOBILE_TOC_RING_RADIUS" />
          <circle
            class="mtoc-ring-fg"
            cx="16"
            cy="16"
            :r="MOBILE_TOC_RING_RADIUS"
            :stroke-dasharray="RING_CIRCUMFERENCE_TEXT"
            :stroke-dashoffset="ring.dashOffset"
          />
          <text class="mtoc-ring-num" x="16" y="16.2">
            {{ ring.percent }}
            <tspan class="mtoc-ring-pct">%</tspan>
          </text>
          <path class="mtoc-ring-check" d="M11 16.4 L14.4 19.6 L21.2 12.6" />
        </svg>
        <span class="mtoc-current">{{ currentTitle }}</span>
        <svg
          class="mtoc-chevron"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      <span class="mtoc-divider" aria-hidden="true" />

      <button
        type="button"
        class="mtoc-find-btn"
        aria-label="查找正文"
        title="查找正文（与目录互斥）"
        :aria-expanded="searchOpen"
        :disabled="searchDisabled"
        @click="onSearchClick"
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
      </button>
    </div>

    <div v-if="open" class="mtoc-backdrop" aria-hidden="true" @click="closeAndRestoreFocus" />

    <div
      v-show="open"
      :id="dropdownId"
      class="mtoc-dropdown"
      :style="dropdownMaxHeight ? { maxHeight: dropdownMaxHeight } : undefined"
      role="region"
      aria-label="文章目录"
    >
      <div class="mtoc-filter-wrap">
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="mtoc-filter-icon"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
        <input
          v-model="filterQuery"
          type="search"
          aria-label="筛选章节标题"
          placeholder="筛选章节标题…"
          autocomplete="off"
        />
      </div>

      <div class="mtoc-scroll-area">
        <div
          ref="treeContainerRef"
          class="mtoc-tree-container"
          :class="{ 'is-pet-hidden': !isPetEnabled }"
        >
          <svg
            v-if="filteredEntries.length"
            class="mtoc-rail-svg"
            :viewBox="`0 0 ${railWidth} ${railHeight}`"
            :style="{ width: railWidth + 'px', height: railHeight + 'px' }"
            aria-hidden="true"
          >
            <path class="mtoc-rail-track" :d="railState.trackPath" />
            <path v-if="railState.readPath" class="mtoc-rail-read" :d="railState.readPath" />
            <path v-if="railState.activePath" class="mtoc-rail-active" :d="railState.activePath" />
            <circle
              v-if="railState.dot"
              class="mtoc-rail-dot"
              :cx="railState.dot.x"
              :cy="railState.dot.y"
              r="3.2"
            />
          </svg>

          <ul ref="listRef" class="mtoc-list">
            <li v-if="!filteredEntries.length" class="mtoc-empty">未匹配到章节标题</li>
            <li
              v-for="entry in filteredEntries"
              :key="entry.id"
              class="mtoc-item"
              :class="{
                'is-active': entry.id === activeId,
                'is-read': activeFullIndex >= 0 && entry.fullIndex < activeFullIndex,
                'is-folded-descendant': entry.isFoldedDescendant,
              }"
              :data-toc-id="entry.id"
              :data-indent="entry.indentLevel"
              :style="{
                paddingLeft: `${MOBILE_TOC_ITEM_BASE_PADDING + entry.indentLevel * MOBILE_TOC_RAIL_STEP_X}px`,
              }"
            >
              <button
                type="button"
                class="mtoc-item-btn"
                :aria-current="entry.id === activeId ? 'location' : undefined"
                @click="onSelectItem(entry.id)"
              >
                <span class="mtoc-item-title">{{ entry.text }}</span>
                <span v-if="entry.isChapterCollapsed" class="mtoc-folded-cue">· 已折叠</span>
              </button>
            </li>
          </ul>

          <!-- 单一可替换静态像素桌宠：默认 /images/toc-pet.svg，置空或加载失败自动静默隐藏 -->
          <div
            v-if="isPetEnabled"
            class="mtoc-pet"
            :class="{ 'is-visible': petVisible, 'is-hopping': petHopping }"
            :style="{ transform: petTransform }"
            aria-hidden="true"
          >
            <img
              :src="resolvedPetUrl"
              class="mtoc-pet-img"
              :width="PET_WIDTH"
              :height="PET_HEIGHT"
              alt=""
              decoding="async"
              @load="onPetLoad"
              @error="onPetError"
            />
          </div>
        </div>
      </div>

      <div class="mtoc-thumb-bar">
        <button
          type="button"
          class="mtoc-thumb-btn"
          :disabled="!canGoPrev"
          @click="onStepSection(-1)"
        >
          ↑ 上一节
        </button>
        <button
          type="button"
          class="mtoc-thumb-btn"
          :disabled="!canGoNext"
          @click="onStepSection(1)"
        >
          ↓ 下一节
        </button>
        <button type="button" class="mtoc-thumb-btn" @click="onScrollTop">⤒ 回顶</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.blog-toc-mobile {
  --mtoc-hairline: color-mix(in srgb, var(--site-line) 76%, transparent);
  --mtoc-hairline-strong: color-mix(in srgb, var(--site-border-accented) 68%, transparent);
  --mtoc-glass-bg: color-mix(in srgb, var(--site-surface) 88%, transparent);
  --mtoc-pet-filter: drop-shadow(0 1px 0 rgb(35 51 48 / 14%));
  visibility: hidden;
  pointer-events: none;
}
.blog-toc-mobile.is-visible {
  visibility: visible;
  pointer-events: auto;
}
:global(:root[data-theme='dark']) .blog-toc-mobile {
  --mtoc-hairline: rgb(255 255 255 / 9%);
  --mtoc-hairline-strong: rgb(255 255 255 / 16%);
  --mtoc-glass-bg: color-mix(in srgb, var(--site-surface) 90%, transparent);
  --mtoc-pet-filter: drop-shadow(0 0 1px rgb(180 201 187 / 38%));
}
.mtoc-bar-row {
  position: relative;
  z-index: 2;
  height: var(--blog-mobile-toc-height, 2.75rem);
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding-inline: max(var(--site-gutter, 1rem), env(safe-area-inset-left))
    max(calc(var(--site-gutter, 1rem) - 0.375rem), env(safe-area-inset-right));
  background: var(--mtoc-glass-bg);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--mtoc-hairline);
  opacity: 0;
  transform: translateY(-100%);
}
.blog-toc-mobile.is-visible .mtoc-bar-row {
  opacity: 1;
  transform: translateY(0);
}
@media (prefers-reduced-motion: no-preference) {
  .blog-toc-mobile {
    transition:
      right 240ms cubic-bezier(0.22, 1, 0.36, 1),
      visibility 0s linear 220ms;
  }
  .blog-toc-mobile.is-visible {
    transition:
      right 240ms cubic-bezier(0.22, 1, 0.36, 1),
      visibility 0s linear 0s;
  }
  .mtoc-bar-row {
    transition:
      transform 220ms cubic-bezier(0.22, 1, 0.36, 1),
      opacity 180ms ease;
  }
}
:global(:root[data-assistant-resizing='true']) .blog-toc-mobile {
  transition: none;
}
.mtoc-main-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--site-text);
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 0.5625rem;
  padding: 0 0.125rem 0 0;
  cursor: pointer;
  text-align: left;
}
.mtoc-ring {
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  display: block;
}
.mtoc-ring-bg {
  fill: none;
  stroke: var(--mtoc-hairline-strong);
  stroke-width: 2.2;
}
.mtoc-ring-fg {
  fill: none;
  stroke: var(--site-accent);
  stroke-width: 2.3;
  stroke-linecap: round;
  transform-origin: 16px 16px;
  transform: rotate(-90deg);
  transition:
    stroke-dashoffset 140ms linear,
    stroke 200ms ease;
}
.mtoc-ring.is-done .mtoc-ring-fg {
  stroke: var(--site-success);
}
.mtoc-ring-num {
  fill: var(--site-text);
  font-size: 8.6px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-anchor: middle;
  dominant-baseline: central;
  letter-spacing: -0.04em;
  transition: opacity 160ms ease;
}
.mtoc-ring-pct {
  font-size: 6.2px;
  font-weight: 600;
  fill: var(--site-muted);
}
.mtoc-ring-check {
  fill: none;
  stroke: var(--site-success);
  stroke-width: 2.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0;
  transition: opacity 180ms ease;
}
.mtoc-ring.is-done .mtoc-ring-num {
  opacity: 0;
}
.mtoc-ring.is-done .mtoc-ring-check {
  opacity: 1;
}
.mtoc-current {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.84375rem;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.mtoc-chevron {
  width: 15px;
  height: 15px;
  color: var(--site-muted);
  flex-shrink: 0;
  transition:
    transform 180ms ease,
    color 150ms ease;
}
.blog-toc-mobile.is-open .mtoc-chevron {
  transform: rotate(180deg);
  color: var(--site-accent);
}
.mtoc-divider {
  width: 1px;
  height: 16px;
  background: var(--mtoc-hairline-strong);
  flex-shrink: 0;
}
.mtoc-find-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--site-muted);
  width: 34px;
  height: 34px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background-color 140ms ease,
    color 140ms ease;
}
.mtoc-find-btn:hover:not(:disabled),
.mtoc-find-btn[aria-expanded='true'] {
  background: var(--ui-color-primary-50);
  color: var(--site-accent);
}
:global(:root[data-theme='dark']) .mtoc-find-btn:hover:not(:disabled),
:global(:root[data-theme='dark']) .mtoc-find-btn[aria-expanded='true'] {
  background: color-mix(in srgb, var(--site-accent) 16%, transparent);
}
.mtoc-find-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.mtoc-backdrop {
  position: fixed;
  inset: var(--blog-mobile-toc-top, var(--site-header-height, 4.5rem))
    var(--site-assistant-offset, 0px) 0 0;
  z-index: 1;
  background: rgb(12 18 17 / 24%);
}
.mtoc-dropdown {
  position: absolute;
  left: 0;
  right: 0;
  top: 100%;
  z-index: 2;
  display: flex;
  flex-direction: column;
  /* 限制最大高度并扣除右下角 AI 悬浮球安全区，实际渲染高度由运行时按可见视口与按钮实测位置精确收束。 */
  max-height: min(
    26rem,
    max(
      0px,
      calc(
        100svh - var(--blog-mobile-toc-top, var(--site-header-height, 4.5rem)) -
          var(--blog-mobile-toc-height, 2.75rem) - 5.5rem
      )
    )
  );
  background: var(--site-surface);
  border-bottom: 1px solid var(--mtoc-hairline-strong);
  border-radius: 0 0 16px 16px;
  box-shadow: 0 16px 36px rgb(16 24 23 / 16%);
  overflow: hidden;
  transform-origin: top center;
  animation: mtoc-dropdown-in 160ms ease-out;
}
:global(:root[data-theme='dark']) .mtoc-dropdown {
  box-shadow: 0 18px 40px rgb(0 0 0 / 44%);
}
@keyframes mtoc-dropdown-in {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
.mtoc-filter-wrap {
  flex-shrink: 0;
  padding: 0.4375rem max(var(--site-gutter, 1rem), env(safe-area-inset-right)) 0.4375rem
    max(var(--site-gutter, 1rem), env(safe-area-inset-left));
  border-bottom: 1px solid var(--mtoc-hairline);
  display: flex;
  align-items: center;
  gap: 0.375rem;
  background: var(--site-bg-muted);
}
.mtoc-filter-icon {
  color: var(--site-muted);
  flex-shrink: 0;
}
.mtoc-filter-wrap input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: none;
  padding: 0.125rem 0.25rem;
  font-size: 0.8125rem;
  background: transparent;
  color: var(--site-text);
}
.mtoc-filter-wrap input:focus-visible {
  outline: none;
}
.mtoc-filter-wrap:focus-within {
  box-shadow: inset 0 -2px 0 var(--site-accent);
}
.mtoc-scroll-area {
  overflow-y: auto;
  flex: 1 1 auto;
  min-height: 0;
  padding: 0.75rem max(var(--site-gutter, 1rem), env(safe-area-inset-right)) 0.625rem
    max(var(--site-gutter, 1rem), env(safe-area-inset-left));
  overscroll-behavior: contain;
}
.mtoc-tree-container {
  position: relative;
}
.mtoc-rail-svg {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: none;
  overflow: visible;
}
.mtoc-rail-track {
  fill: none;
  stroke: var(--mtoc-hairline-strong);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.mtoc-rail-read {
  fill: none;
  stroke: color-mix(in srgb, var(--site-accent) 44%, transparent);
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.mtoc-rail-active {
  fill: none;
  stroke: var(--site-accent);
  stroke-width: 2.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.mtoc-rail-dot {
  fill: var(--site-accent);
  stroke: var(--site-surface);
  stroke-width: 1.6;
}
.mtoc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  position: relative;
  z-index: 1;
}
.mtoc-empty {
  padding: 0.875rem 0.5rem;
  text-align: center;
  color: var(--site-muted);
  font-size: 0.8125rem;
}
/* 严禁边框或背景方框：激活项仅保留纯净品牌色与字重强调，并为行尾像素桌宠预留防遮挡空位。 */
.mtoc-item {
  display: flex;
  align-items: center;
  min-height: 32px;
  padding-right: 44px;
  background: transparent;
  border: 0;
}
.mtoc-tree-container.is-pet-hidden .mtoc-item {
  padding-right: 0.25rem;
}
.mtoc-item-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--site-muted);
  max-width: 100%;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.3125rem 0.25rem 0.3125rem 0;
  font-size: 0.84375rem;
  line-height: 1.38;
  text-align: left;
  cursor: pointer;
  transition: color 140ms ease;
}
.mtoc-item-btn:hover {
  color: var(--site-text);
}
.mtoc-item.is-read .mtoc-item-btn {
  color: color-mix(in srgb, var(--site-text) 76%, var(--site-muted));
}
.mtoc-item.is-active .mtoc-item-btn {
  color: var(--site-accent);
  font-weight: 650;
}
.mtoc-item.is-folded-descendant .mtoc-item-btn {
  opacity: 0.56;
}
.mtoc-item-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mtoc-folded-cue {
  font-size: 0.6875rem;
  font-weight: 400;
  color: var(--site-muted);
  opacity: 0.82;
  flex-shrink: 0;
}
.mtoc-pet {
  position: absolute;
  top: 0;
  left: 0;
  width: 36px;
  height: 30px;
  pointer-events: none;
  z-index: 3;
  opacity: 0;
  will-change: transform;
  transition:
    transform 300ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 160ms ease;
}
.mtoc-pet.is-visible {
  opacity: 1;
}
.mtoc-pet-img {
  display: block;
  width: 36px;
  height: 30px;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
  filter: var(--mtoc-pet-filter);
  user-select: none;
  -webkit-user-drag: none;
}
.mtoc-pet.is-hopping .mtoc-pet-img {
  animation: mtoc-pet-hop 320ms steps(1, end);
}
@keyframes mtoc-pet-hop {
  0% {
    transform: translateY(0);
  }
  20% {
    transform: translateY(-4px);
  }
  50% {
    transform: translateY(-2px);
  }
  75% {
    transform: translateY(-1px);
  }
  100% {
    transform: translateY(0);
  }
}
.mtoc-thumb-bar {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border-top: 1px solid var(--mtoc-hairline);
  background: var(--site-bg-muted);
}
.mtoc-thumb-btn {
  appearance: none;
  border: 0;
  border-right: 1px solid var(--mtoc-hairline);
  background: transparent;
  color: var(--site-muted);
  height: 36px;
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  transition:
    color 130ms ease,
    background-color 130ms ease;
}
.mtoc-thumb-btn:last-child {
  border-right: 0;
}
.mtoc-thumb-btn:hover:not(:disabled) {
  background: var(--site-bg-elevated);
  color: var(--site-accent);
}
.mtoc-thumb-btn:disabled {
  opacity: 0.36;
  cursor: not-allowed;
}
@media (prefers-reduced-motion: reduce) {
  .mtoc-dropdown,
  .mtoc-pet.is-hopping .mtoc-pet-img {
    animation: none;
  }
  .mtoc-pet,
  .mtoc-chevron,
  .mtoc-ring-fg {
    transition: none;
  }
}
</style>
