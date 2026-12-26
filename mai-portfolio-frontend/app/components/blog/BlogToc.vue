<script setup lang="ts">
import type { TocLink } from 'comark/plugins/toc'
import { BLOG_MOBILE_TOC_EVENT, SITE_MOBILE_NAV_EVENT } from '../../constants/navigation'
import { countTocDescendants, visibleToc } from '../../utils/blog/chapters'
import { shouldShowMobileTocBar } from '../../utils/blog/mobileToc'
import { computeReadingProgress } from '../../utils/blog/readingProgress'
import { SITE_ASSISTANT_DRAWER_EVENT } from '../../utils/site/assistantHistory'
import { useMediaQuery } from '@vueuse/core'
import BlogTocMobile from './BlogTocMobile.vue'
import BlogTocTree from './BlogTocTree.vue'
const props = defineProps<{
  items: TocLink[]
  root?: HTMLElement | null
  scrollRoot?: HTMLElement | null
  reveal?: (id: string) => Promise<void>
  contentCollapsedIds?: Set<string>
  contentReady?: boolean
  searchOpen?: boolean
  searchDisabled?: boolean
  petSrc?: string
}>()
const emit = defineEmits<{
  toggleSearch: []
  closeSearch: []
  mobileBarVisibilityChange: [visible: boolean]
}>()
const tocRootRef = useTemplateRef<HTMLElement>('tocRootRef')
function flatten(items: TocLink[]): TocLink[] {
  return items.flatMap((item) => [item, ...flatten(item.children || [])])
}
// 1. 正文折叠和目录折叠各自过滤可见节点，目录不会反向改写正文状态。
const links = computed(() => flatten(props.items))
// 正文折叠的后代不参与定位；目录自身收起不影响正文的章节位置。
const contentLinks = computed(() =>
  visibleToc(props.items, props.contentCollapsedIds ?? new Set(), new Set()),
)
const tocCollapsedIds = ref(new Set<string>())
const touchQuery = useMediaQuery('(hover: none), (pointer: coarse)')
const compactQuery = useMediaQuery('(max-width: 1199px)')
// 延后水合时媒体查询可能已经就绪；第一次 VNode 必须仍与 SSR 的形状一致。
const isMounted = ref(false)
const touchDirectory = computed(() => isMounted.value && touchQuery.value)
const compactDirectory = computed(() => isMounted.value && compactQuery.value)
// 小屏弹窗或桌面受 AI 侧栏挤压收起目录时没有目录折叠按钮，不能沿用宽屏手动收起的分支而令内容不可达。
const mobileOpen = ref(false)
const compactOpen = ref(false)
const compactTrigger = useTemplateRef<{ $el: HTMLElement }>('compactTrigger')
let compactNavigationTarget: HTMLElement | undefined
const visibleLinks = computed(() =>
  visibleToc(
    props.items,
    props.contentCollapsedIds ?? new Set(),
    touchDirectory.value || compactDirectory.value || mobileOpen.value || compactOpen.value
      ? new Set()
      : tocCollapsedIds.value,
  ),
)
const descendantCounts = computed(() => countTocDescendants(props.items))
const visibleIds = computed(() => new Set(visibleLinks.value.map((link) => link.id)))
// 当前高亮标题若位于折叠分支下不可见，则向上回退到最近的可见祖先节点，保证目录始终有可见高亮项。
const selected = computed(() => {
  if (visibleIds.value.has(activeHeadingId.value)) {
    return activeHeadingId.value
  }
  function ancestor(items: TocLink[], parent = ''): string | undefined {
    for (const item of items) {
      const visible = visibleIds.value.has(item.id) ? item.id : parent
      if (item.id === activeHeadingId.value) {
        return visible
      }
      const found = ancestor(item.children || [], visible)
      if (found !== undefined) {
        return found
      }
    }
  }
  return ancestor(props.items) || ''
})
function toggleToc(id: string) {
  const next = new Set(tocCollapsedIds.value)
  if (next.has(id)) {
    next.delete(id)
  } else {
    next.add(id)
  }
  tocCollapsedIds.value = next
}
const minimumDepth = computed(() => Math.min(...links.value.map((item) => item.depth)))
const activeHeadingId = ref('')
const readingProgress = ref(0)
const mobileBarVisible = ref(false)
const mobileDockTop = ref<string | undefined>(undefined)

function dispatchMobileTocState(open: boolean) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(BLOG_MOBILE_TOC_EVENT, { detail: { open } }))
  }
}

function onMobileOpenChange(open: boolean) {
  mobileOpen.value = open
  if (open) {
    emit('closeSearch')
    dispatchMobileTocState(true)
  }
}

function onSiteMobileNavState(event: Event) {
  const detail = (event as CustomEvent<{ open?: boolean }>).detail
  if (detail?.open && mobileOpen.value) {
    mobileOpen.value = false
  }
}
function restoreCompactFocus(event: Event) {
  event.preventDefault()
  const target = compactNavigationTarget ?? compactTrigger.value?.$el
  if (target) {
    if (compactNavigationTarget) {
      target.tabIndex = -1
    }
    target.focus({ preventScroll: true })
  }
  compactNavigationTarget = undefined
}
function onAssistantDrawerState(event: Event) {
  const detail = (event as CustomEvent<{ open?: boolean }>).detail
  if (detail?.open && window.innerWidth <= 1199 && mobileOpen.value) {
    mobileOpen.value = false
  }
}
watch(compactDirectory, (isMobileViewport) => {
  if (isMobileViewport) {
    compactOpen.value = false
  } else {
    mobileOpen.value = false
  }
})
watch(
  () => props.searchOpen,
  (isSearchOpen) => {
    if (isSearchOpen && mobileOpen.value) {
      mobileOpen.value = false
    }
  },
)
function scrollToTop() {
  mobileOpen.value = false
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
  ;(props.scrollRoot ?? window).scrollTo({ top: 0, behavior })
}
const router = useRouter()
const externalNavRevision = ref(0)
const routeKey = computed(() => {
  const current = router.currentRoute.value
  const path = current.fullPath ?? current.path ?? ''
  const hash = current.hash ?? ''
  return path.includes('#') || !hash ? path : `${path}${hash}`
})
const mobileRouteState = computed(() => `${routeKey.value}|${externalNavRevision.value}`)
let layoutObserver: ResizeObserver | undefined,
  updateFrameId = 0,
  navigationRevision = 0,
  isNavigationPinned = false,
  isSmoothScrolling = false,
  isDisposed = false
let smoothScrollTimerId: ReturnType<typeof setTimeout> | undefined
let arePositionsDirty = true,
  isTopologyDirty = true,
  geometryRevision = 0,
  headerHeight = 72
let headingPositions: { id: string; element: HTMLElement; top: number; revision: number }[] = []
let headingAnimation: Animation | undefined,
  flashedHeading: HTMLElement | undefined,
  flashTimerId: ReturnType<typeof setTimeout> | undefined
function heading(id: string) {
  return props.root
    ? props.root.querySelector<HTMLElement>('#' + CSS.escape(id))
    : document.getElementById(id)
}
// 同一阅读器可位于网页或管理端滚动画布中，位置统一换算到实际滚动容器。
function scrollOffset() {
  return props.scrollRoot?.scrollTop ?? window.scrollY
}
function viewportTop() {
  return props.scrollRoot?.getBoundingClientRect().top ?? 0
}
const SMOOTH_SCROLL_IDLE_MS = 180
function armSmoothScrollIdleTimer() {
  clearTimeout(smoothScrollTimerId)
  smoothScrollTimerId = setTimeout(finishSmoothScroll, SMOOTH_SCROLL_IDLE_MS)
}
function onSmoothScrollActivity() {
  if (isSmoothScrolling) {
    armSmoothScrollIdleTimer()
  }
}
function clearSmoothScrollLock() {
  isSmoothScrolling = false
  clearTimeout(smoothScrollTimerId)
  smoothScrollTimerId = undefined
  if (typeof window !== 'undefined') {
    window.removeEventListener('scrollend', finishSmoothScroll)
    window.removeEventListener('scroll', onSmoothScrollActivity)
  }
}
function finishSmoothScroll() {
  if (!isSmoothScrolling) {
    return
  }
  clearSmoothScrollLock()
  if (isNavigationPinned && arePositionsDirty) {
    schedule()
  }
}
function scrollToHeading(element: HTMLElement) {
  if (props.scrollRoot) {
    clearSmoothScrollLock()
    const margin = parseFloat(getComputedStyle(element).scrollMarginTop) || 0
    props.scrollRoot.scrollTo({
      top: scrollOffset() + element.getBoundingClientRect().top - viewportTop() - margin,
      behavior: 'instant',
    })
    return
  }
  // 公开阅读页点击目录采用平滑定位，减少动态效果偏好下保持 instant；
  // 平滑滚动期间通过 scrollend 与滚动空闲防抖护航，持续滚动超过 800ms 也不提前以 instant 打断。
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
  clearSmoothScrollLock()
  if (behavior === 'smooth') {
    isSmoothScrolling = true
    window.addEventListener('scrollend', finishSmoothScroll, { once: true })
    window.addEventListener('scroll', onSmoothScrollActivity, { passive: true })
    armSmoothScrollIdleTimer()
  }
  element.scrollIntoView({ block: 'start', inline: 'nearest', behavior })
}
function clearFlash() {
  headingAnimation?.cancel()
  flashedHeading?.removeAttribute('data-heading-flash')
  clearTimeout(flashTimerId)
  headingAnimation = undefined
  flashedHeading = undefined
}
function highlight(element: HTMLElement) {
  clearFlash()
  flashedHeading = element
  element.setAttribute('data-heading-flash', '')
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    flashTimerId = setTimeout(clearFlash, 300)
  } else {
    const animation = element.animate(
      [{ opacity: 1 }, { opacity: 1, offset: 0.27 }, { opacity: 0 }],
      { duration: 1100, pseudoElement: '::before' },
    )
    headingAnimation = animation
    animation.onfinish = () => {
      if (headingAnimation === animation) {
        clearFlash()
      }
    }
  }
}
// 2. 点击定位使旧操作失效，等待正文展开后瞬时滚动，并在关闭移动目录后恢复焦点。
async function navigate(id: string) {
  const current = ++navigationRevision
  clearFlash()
  activeHeadingId.value = id
  isNavigationPinned = true
  await props.reveal?.(id)
  await nextTick()
  if (current !== navigationRevision) {
    return
  }
  const element = heading(id)
  if (!element) {
    return
  }
  const wasMobileOpen = mobileOpen.value
  if (wasMobileOpen) {
    mobileOpen.value = false
  }
  if (compactOpen.value) {
    compactNavigationTarget = element
    compactOpen.value = false
  }
  // instant 显式覆盖全局或主题的 scroll-behavior，目录不播放长距离滚动。
  // 原生定位按 scroll-margin 留出 Header 空间，仅执行一次。
  scrollToHeading(element)
  highlight(element)
  if (wasMobileOpen) {
    element.tabIndex = -1
    element.focus({ preventScroll: true })
  }
}
function request(event: Event) {
  const detail = (event as CustomEvent<{ id: string; handled: boolean }>).detail
  if (!links.value.some((link) => link.id === detail.id)) {
    return
  }
  externalNavRevision.value++
  detail.handled = true
  void navigate(detail.id)
}
function click(id: string) {
  const hash = '#' + id
  if (decodeURIComponent(router.currentRoute.value.hash) === hash) {
    void navigate(id)
  } else {
    void router.push({ hash })
  }
}
function isScrollAtBottom() {
  const scrollContainer = props.scrollRoot ?? document.scrollingElement
  const offset = scrollOffset()
  if (!scrollContainer || offset <= 0) {
    return false
  }
  const { scrollHeight, clientHeight } = scrollContainer
  return scrollHeight > clientHeight && offset + clientHeight >= scrollHeight - 2
}
function resolveActiveHeadingId(boundaryIndex: number) {
  // 仅发生正向滚动后才应用触底容差，避免仅溢出 1–2px 的短文在顶部（scrollTop === 0）即误亮末章。
  if (headingPositions.length > 0 && isScrollAtBottom()) {
    return headingPositions.at(-1)!.id
  }
  return headingPositions[Math.max(0, boundaryIndex - 1)]?.id || ''
}
function computePinnedHeadingTop(element: HTMLElement, scrollRoot: Element) {
  const margin = parseFloat(getComputedStyle(element).scrollMarginTop) || 0
  const target = scrollOffset() + element.getBoundingClientRect().top - viewportTop() - margin
  return Math.max(0, Math.min(target, scrollRoot.scrollHeight - scrollRoot.clientHeight))
}
function activePinnedElement() {
  const element = heading(activeHeadingId.value)
  if (!element || element.closest('[data-reading-folded="true"]')) {
    return null
  }
  return element
}
function applyPinnedScroll(element: HTMLElement, scrollRoot: Element) {
  const top = computePinnedHeadingTop(element, scrollRoot)
  if (Math.abs(top - scrollOffset()) > 1) {
    ;(props.scrollRoot ?? window).scrollTo({ top, behavior: 'instant' })
  }
}
function stabilizePinnedHeading() {
  if (isSmoothScrolling || !arePositionsDirty) {
    return
  }
  arePositionsDirty = false
  const element = activePinnedElement()
  const scrollRoot = props.scrollRoot ?? document.scrollingElement
  if (element && scrollRoot) {
    applyPinnedScroll(element, scrollRoot)
  }
}
function syncReadingProgress() {
  const scrollContainer = props.scrollRoot ?? document.scrollingElement
  if (!scrollContainer) {
    readingProgress.value = 0
    return
  }
  readingProgress.value = computeReadingProgress(
    scrollOffset(),
    scrollContainer.scrollHeight,
    scrollContainer.clientHeight,
  )
}
function findArticleHeaderElement(): HTMLElement | null {
  if (!props.root) {
    return null
  }
  return (
    props.root.closest('article')?.querySelector<HTMLElement>('.article-intro') ??
    props.root.parentElement?.querySelector<HTMLElement>('.blog-reading-title') ??
    null
  )
}

function measureMobileBarAnchorTop(): number {
  if (props.scrollRoot) {
    return props.scrollRoot.getBoundingClientRect().top
  }
  return document.querySelector('.site-header')?.getBoundingClientRect().bottom || 72
}

function applyMobileBarVisibility(nextVisible: boolean) {
  if (mobileBarVisible.value === nextVisible) {
    return
  }
  mobileBarVisible.value = nextVisible
  arePositionsDirty = true
  if (!nextVisible) {
    mobileOpen.value = false
  }
}

function measureMaxScroll(): number | null {
  const scrollContainer = props.scrollRoot ?? document.scrollingElement
  if (!scrollContainer || scrollContainer.clientHeight <= 0) {
    return null
  }
  return Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight)
}

function syncMobileBarVisibility() {
  const anchorTop = measureMobileBarAnchorTop()
  mobileDockTop.value = props.scrollRoot ? `${Math.max(0, Math.round(anchorTop))}px` : undefined
  const introBottom = findArticleHeaderElement()?.getBoundingClientRect().bottom ?? null
  const bodyTop = props.root?.getBoundingClientRect().top ?? null
  applyMobileBarVisibility(
    shouldShowMobileTocBar({
      scrollOffset: scrollOffset(),
      anchorTop,
      introBottom,
      bodyTop,
      maxScroll: measureMaxScroll(),
    }),
  )
}

function queryVisibleMobileBar(): HTMLElement | null {
  const scope = tocRootRef.value ?? document
  return (
    scope.querySelector<HTMLElement>('.blog-toc-mobile.is-visible .mtoc-bar-row') ??
    scope.querySelector<HTMLElement>('.blog-toc-mobile.is-visible')
  )
}

function measureElementLayoutHeight(element: HTMLElement | null): number {
  if (!element) {
    return 0
  }
  if (typeof element.offsetHeight === 'number' && element.offsetHeight > 0) {
    return element.offsetHeight
  }
  return element.getBoundingClientRect?.().height || 0
}

function measureStickyHeaderOffset() {
  if (props.scrollRoot) {
    return 0
  }
  const siteHeaderHeight =
    document.querySelector('.site-header')?.getBoundingClientRect().height || 72
  if (!mobileBarVisible.value) {
    return siteHeaderHeight
  }
  return siteHeaderHeight + measureElementLayoutHeight(queryVisibleMobileBar())
}
// 3. 每帧至多更新一次高亮；几何缓存失效时只测量二分查找所需标题。
function update() {
  updateFrameId = 0
  if (props.contentReady === false) {
    return
  }
  syncReadingProgress()
  syncMobileBarVisibility()
  if (isNavigationPinned) {
    // 跳过的正文首次参与布局可能改变文档高度。只在尺寸失效且平滑定位结束后稳定明确点击的锚点，
    // 不在每次 scroll 上调整位置；任何手动阅读操作立即解除锁定。
    stabilizePinnedHeading()
    return
  }
  if (arePositionsDirty) {
    // 尺寸变化只使缓存过期；跳过内容/图片会在滚动中多次改变正文高度，
    // 不能因此每次重新测量所有标题。二分定位仅测量本次需要的节点。
    headerHeight = measureStickyHeaderOffset()
    geometryRevision++
    arePositionsDirty = false
  }
  if (isTopologyDirty) {
    headingPositions = contentLinks.value.flatMap((item) => {
      const element = heading(item.id)
      return element ? [{ id: item.id, element, top: 0, revision: -1 }] : []
    })
    isTopologyDirty = false
  }
  function top(index: number) {
    const position = headingPositions[index]!
    if (position.revision !== geometryRevision) {
      position.top = position.element.getBoundingClientRect().top - viewportTop() + scrollOffset()
      position.revision = geometryRevision
    }
    return position.top
  }
  const boundary = scrollOffset() + headerHeight + 36
  let low = 0,
    high = headingPositions.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (top(middle) <= boundary) {
      low = middle + 1
    } else {
      high = middle
    }
  }
  // 短末章滚动触底时直接高亮最后一节，避免末章标题尚未越过顶部阈值导致高亮停留在上一节。
  const id = resolveActiveHeadingId(low)
  if (activeHeadingId.value !== id) {
    activeHeadingId.value = id
  }
}
function schedule() {
  if (!updateFrameId) {
    updateFrameId = requestAnimationFrame(update)
  }
}
function invalidatePositions() {
  arePositionsDirty = true
  schedule()
}
function manual() {
  if (isNavigationPinned) {
    arePositionsDirty = true
  }
  navigationRevision++
  isNavigationPinned = false
  clearSmoothScrollLock()
  schedule()
}
// 4. 内容或挂载根变化才更新观察目标，渐进准备期间不查询隐藏正文。
watch(
  [links, () => props.contentReady, () => props.root],
  async () => {
    if (!import.meta.client) {
      return
    }
    navigationRevision++
    clearFlash()
    await nextTick()
    if (isDisposed) {
      return
    }
    layoutObserver?.disconnect()
    isTopologyDirty = true
    // 渐进准备时查询隐藏后代会强迫浏览器提前布局整篇正文。
    if (props.contentReady === false) {
      return
    }
    layoutObserver = new ResizeObserver(invalidatePositions)
    if (props.root) {
      layoutObserver.observe(props.root)
    }
    const header = document.querySelector('.site-header')
    if (header) {
      layoutObserver.observe(header)
    }
    isNavigationPinned = false
    invalidatePositions()
  },
  { immediate: true },
)
watch(
  () => props.items,
  () => {
    tocCollapsedIds.value = new Set()
    activeHeadingId.value = ''
    readingProgress.value = 0
    mobileBarVisible.value = false
    mobileOpen.value = false
    clearFlash()
  },
)
watch(
  () => props.contentCollapsedIds,
  () => {
    isTopologyDirty = true
    invalidatePositions()
  },
)
function decodeCurrentHashId(): string {
  const hash = router.currentRoute.value.hash ?? ''
  if (!hash.startsWith('#')) {
    return ''
  }
  try {
    return decodeURIComponent(hash.slice(1))
  } catch {
    return ''
  }
}

watch(routeKey, () => {
  const hashId = decodeCurrentHashId()
  if (isNavigationPinned && (!hashId || hashId !== activeHeadingId.value)) {
    navigationRevision++
    isNavigationPinned = false
    clearSmoothScrollLock()
    arePositionsDirty = true
    schedule()
  }
})

watch(
  mobileBarVisible,
  (visible) => {
    if (!import.meta.client || isDisposed) {
      return
    }
    emit('mobileBarVisibilityChange', visible)
    arePositionsDirty = true
    cancelAnimationFrame(updateFrameId)
    updateFrameId = 0
    update()
  },
  { flush: 'post' },
)

onMounted(() => {
  isMounted.value = true
  window.addEventListener('blog:heading-navigation', request)
  window.addEventListener(SITE_ASSISTANT_DRAWER_EVENT, onAssistantDrawerState)
  window.addEventListener(SITE_MOBILE_NAV_EVENT, onSiteMobileNavState)
  window.addEventListener('resize', invalidatePositions, { passive: true })
  ;(props.scrollRoot ?? window).addEventListener('scroll', schedule, { passive: true })
  for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    window.addEventListener(name, manual, { passive: true })
  }
})
// 5. 离开页面取消定位和闪现，解除全部阅读监听，避免跨路由残留更新。
onBeforeUnmount(() => {
  isDisposed = true
  navigationRevision++
  clearSmoothScrollLock()
  clearFlash()
  layoutObserver?.disconnect()
  cancelAnimationFrame(updateFrameId)
  window.removeEventListener('blog:heading-navigation', request)
  window.removeEventListener(SITE_ASSISTANT_DRAWER_EVENT, onAssistantDrawerState)
  window.removeEventListener(SITE_MOBILE_NAV_EVENT, onSiteMobileNavState)
  window.removeEventListener('resize', invalidatePositions)
  ;(props.scrollRoot ?? window).removeEventListener('scroll', schedule)
  for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    window.removeEventListener(name, manual)
  }
})
</script>

<template>
  <div ref="tocRootRef" class="blog-toc">
    <nav aria-label="文章目录" class="blog-toc-desktop">
      <p class="blog-toc-title">本篇目录</p>
      <BlogTocTree
        :links="links"
        :visible-ids="visibleIds"
        :descendant-counts="descendantCounts"
        :selected="selected"
        :minimum-depth="minimumDepth"
        :content-collapsed-ids="contentCollapsedIds"
        :toc-collapsed-ids="tocCollapsedIds"
        :touch-directory="touchDirectory"
        @navigate="click"
        @toggle="toggleToc"
      />
    </nav>
    <!-- 桌面 >= 1200px 且 AI 并排侧栏挤压主内容区 <= 960px 时保留原紧凑抽屉目录，不与 < 1200px 移动条混用 -->
    <USlideover
      v-model:open="compactOpen"
      side="left"
      title="本篇目录"
      description="选择章节直接定位正文"
      :content="{ onCloseAutoFocus: restoreCompactFocus }"
      :ui="{
        overlay: 'top-[var(--site-overlay-top)] bg-black/10 backdrop-blur-none',
        content: 'blog-toc-panel',
        body: 'flex flex-col p-4 min-h-0 overflow-hidden',
      }"
    >
      <UButton
        ref="compactTrigger"
        class="blog-toc-compact-toggle"
        color="neutral"
        variant="outline"
        icon="i-lucide-list-tree"
        aria-label="打开文章目录"
      />
      <template #body>
        <nav aria-label="文章目录" class="blog-toc-panel-tree">
          <BlogTocTree
            :links="links"
            :visible-ids="visibleIds"
            :descendant-counts="descendantCounts"
            :selected="selected"
            :minimum-depth="minimumDepth"
            :content-collapsed-ids="contentCollapsedIds"
            :toc-collapsed-ids="tocCollapsedIds"
            :touch-directory="true"
            @navigate="click"
            @toggle="toggleToc"
          />
        </nav>
      </template>
    </USlideover>
    <BlogTocMobile
      :items="items"
      :selected="selected"
      :minimum-depth="minimumDepth"
      :content-collapsed-ids="contentCollapsedIds"
      :reading-progress="readingProgress"
      :open="mobileOpen"
      :visible="mobileBarVisible"
      :style="mobileDockTop ? { '--blog-mobile-toc-top': mobileDockTop } : undefined"
      :search-open="searchOpen"
      :search-disabled="searchDisabled"
      :pet-src="petSrc"
      :route-state="mobileRouteState"
      @update:open="onMobileOpenChange"
      @navigate="click"
      @toggle-search="emit('toggleSearch')"
      @scroll-top="scrollToTop"
    />
  </div>
</template>
