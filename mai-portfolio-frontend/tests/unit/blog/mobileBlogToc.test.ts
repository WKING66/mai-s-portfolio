import { existsSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import type { TocLink } from 'comark/plugins/toc'
import {
  DEFAULT_TOC_PET_URL,
  MOBILE_TOC_ASSISTANT_GAP,
  MOBILE_TOC_DROPDOWN_MAX_HEIGHT,
  MOBILE_TOC_ITEM_BASE_PADDING,
  MOBILE_TOC_PET_NAV_DELAY_MS,
  MOBILE_TOC_RAIL_BASE_X,
  MOBILE_TOC_RAIL_STEP_X,
  MOBILE_TOC_RING_CIRCUMFERENCE,
  MOBILE_TOC_RING_RADIUS,
  buildMobileTocEntries,
  buildSteppedRailPath,
  buildSteppedRailVertices,
  computeMobileDropdownMaxHeight,
  computeMobileRailState,
  computeMobileTocNavDelay,
  computeMobileTocRing,
  computePetPosition,
  normalizeTocPetUrl,
  parseTransformTranslateY,
  shouldShowMobileTocBar,
  type RailVertex,
  type SteppedRailPoint,
} from '../../../app/utils/blog/mobileToc'
import { BLOG_MOBILE_TOC_EVENT, SITE_MOBILE_NAV_EVENT } from '../../../app/constants/navigation'
import { countTocDescendants, visibleToc } from '../../../app/utils/blog/chapters'
import { computeReadingProgress } from '../../../app/utils/blog/readingProgress'
import { nextTextMatch } from '../../../app/utils/search/textSearch'
import {
  ASSISTANT_MOBILE_BREAKPOINT,
  SITE_ASSISTANT_DRAWER_EVENT,
} from '../../../app/utils/site/assistantHistory'

function transpileSfcScript(relativePath: string): { source: string; script: string } {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const descriptor = parse(source).descriptor
  const script = transpileModule(
    descriptor
      .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
      .replaceAll('import.meta.client', 'true'),
    { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
  ).outputText
  return { source, script }
}

const { source: mobileTocSource, script: mobileTocScript } = transpileSfcScript(
  '../../../app/components/blog/BlogTocMobile.vue',
)
const { source: blogTocSource, script: blogTocScript } = transpileSfcScript(
  '../../../app/components/blog/BlogToc.vue',
)
const { source: documentSearchSource, script: documentSearchScript } = transpileSfcScript(
  '../../../app/components/blog/DocumentSearch.vue',
)

const SAMPLE_TREE: TocLink[] = [
  {
    id: 'sec-1',
    depth: 2,
    text: '一、系统架构',
    children: [
      {
        id: 'sec-1-1',
        depth: 3,
        text: '1.1 渐进水合策略',
        children: [{ id: 'sec-1-1-1', depth: 4, text: '1.1.1 空闲分帧' }],
      },
      { id: 'sec-1-2', depth: 3, text: '1.2 缓存一致性' },
    ],
  },
  {
    id: 'sec-2',
    depth: 2,
    text: '二、性能实测',
    children: [{ id: 'sec-2-1', depth: 3, text: '2.1 移动端首屏指标' }],
  },
]

function parseSvgPolyline(path: string): RailVertex[] {
  if (!path.trim()) {
    return []
  }
  const matches = [...path.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)]
  return matches.map((match) => ({ x: Number(match[1]), y: Number(match[2]) }))
}

function pointToSegmentDistance(p: RailVertex, a: RailVertex, b: RailVertex): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq < 1e-9) {
    return Math.hypot(p.x - a.x, p.y - a.y)
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

function distanceToPolyline(point: RailVertex, polyline: readonly RailVertex[]): number {
  let minDistance = Number.POSITIVE_INFINITY
  for (let i = 1; i < polyline.length; i++) {
    minDistance = Math.min(
      minDistance,
      pointToSegmentDistance(point, polyline[i - 1]!, polyline[i]!),
    )
  }
  return minDistance
}

function assertMonotonicDownward(vertices: readonly RailVertex[]) {
  expect(vertices.length).toBeGreaterThanOrEqual(2)
  for (let i = 1; i < vertices.length; i++) {
    const prev = vertices[i - 1]!
    const cur = vertices[i]!
    expect(cur.y).toBeGreaterThanOrEqual(prev.y)
    if (Math.abs(cur.x - prev.x) > 1e-6) {
      expect(cur.y).toBeGreaterThan(prev.y)
    }
  }
}

function assertSubpathCoincident(subPath: string, trackPath: string) {
  const track = parseSvgPolyline(trackPath)
  const sub = parseSvgPolyline(subPath)
  expect(sub.length).toBeGreaterThanOrEqual(2)
  for (const vertex of sub) {
    expect(distanceToPolyline(vertex, track)).toBeLessThan(0.15)
  }
  for (let i = 1; i < sub.length; i++) {
    const mid = {
      x: (sub[i - 1]!.x + sub[i]!.x) / 2,
      y: (sub[i - 1]!.y + sub[i]!.y) / 2,
    }
    expect(distanceToPolyline(mid, track)).toBeLessThan(0.15)
  }
}

function mountMobileTocScript({
  petSrc,
  configPetUrl = DEFAULT_TOC_PET_URL,
  open = false,
  visible = true,
  selected = 'sec-1',
  readingProgress = 0,
  searchOpen = false,
  routeState = '/blog/demo#sec-1',
  contentCollapsedIds = new Set<string>(),
  viewportHeight = 844,
  barBottom = 116,
  barTransform = 'none',
  assistantLauncherTop = null,
  reducedMotion = false,
}: {
  petSrc?: string
  configPetUrl?: string
  open?: boolean
  visible?: boolean
  selected?: string
  readingProgress?: number
  searchOpen?: boolean
  routeState?: string
  contentCollapsedIds?: Set<string>
  viewportHeight?: number
  barBottom?: number
  barTransform?: string
  assistantLauncherTop?: number | null
  reducedMotion?: boolean
} = {}) {
  const propsState = reactive({
    items: SAMPLE_TREE,
    selected,
    minimumDepth: 2,
    contentCollapsedIds,
    readingProgress,
    open,
    visible,
    searchOpen,
    searchDisabled: false,
    petSrc,
    routeState,
  })
  const emit = vi.fn((event: string, value?: unknown) => {
    if (event === 'update:open' && typeof value === 'boolean') {
      propsState.open = value
    }
  })
  const triggerFocus = vi.fn()
  const insideBlur = vi.fn()
  const windowListeners = new Map<string, Set<(event: unknown) => void>>()
  const docListeners = new Map<string, Set<(event: unknown) => void>>()
  const env = { viewportHeight, barBottom, barTransform, assistantLauncherTop, reducedMotion }
  const insideNode = { blur: insideBlur }
  const outsideNode = {}
  const activeState: { current: unknown } = { current: outsideNode }
  const barNode = { getBoundingClientRect: () => ({ bottom: env.barBottom }) }
  const wrapNode = {
    contains: (node: unknown) => node === insideNode,
    querySelector: () => barNode,
  }
  const launcherNode = {
    classList: { contains: () => false },
    getBoundingClientRect: () => ({
      top: env.assistantLauncherTop ?? 0,
      width: env.assistantLauncherTop === null ? 0 : 120,
      height: env.assistantLauncherTop === null ? 0 : 48,
    }),
  }
  let mountedCb: (() => void) | undefined
  let unmountCb: (() => void) | undefined

  const vm = runInNewContext(
    mobileTocScript +
      '\n;({ ring, activeId, committedActiveId, currentTitle, pendingTargetId, filteredEntries, isPetEnabled, resolvedPetUrl, petVisible, dropdownMaxHeight, toggleDropdown, closeAndRestoreFocus, onSearchClick, onSelectItem, onStepSection, onScrollTop, onPetError, onPetLoad, filterQuery, updateDropdownMaxHeight })',
    {
      ref,
      shallowRef,
      computed,
      watch,
      nextTick,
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
      defineProps: () => propsState,
      withDefaults: (props: unknown) => props,
      defineEmits: () => emit,
      defineExpose: () => {},
      useId: () => 'mtoc-test-dropdown',
      useRuntimeConfig: () => ({ public: { tocPetUrl: configPetUrl } }),
      useTemplateRef: (name: string) => {
        if (name === 'triggerRef') {
          return { value: { focus: triggerFocus } }
        }
        if (name === 'wrapRef') {
          return { value: wrapNode }
        }
        return { value: null }
      },
      onMounted: (cb: () => void) => {
        mountedCb = cb
      },
      onBeforeUnmount: (cb: () => void) => {
        unmountCb = cb
      },
      requestAnimationFrame: (cb: () => void) => {
        cb()
        return 1
      },
      cancelAnimationFrame: () => {},
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
      Node: Object,
      getComputedStyle: (el: unknown) =>
        el === barNode
          ? { display: 'flex', visibility: 'visible', transform: env.barTransform }
          : { display: 'block', visibility: 'visible', transform: 'none' },
      window: {
        get innerHeight() {
          return env.viewportHeight
        },
        matchMedia: () => ({ matches: env.reducedMotion }),
        visualViewport: {
          offsetTop: 0,
          get height() {
            return env.viewportHeight
          },
          addEventListener: () => {},
          removeEventListener: () => {},
        },
        addEventListener: (type: string, cb: (event: unknown) => void) => {
          if (!windowListeners.has(type)) {
            windowListeners.set(type, new Set())
          }
          windowListeners.get(type)!.add(cb)
        },
        removeEventListener: (type: string, cb: (event: unknown) => void) => {
          windowListeners.get(type)?.delete(cb)
        },
      },
      document: {
        get activeElement() {
          return activeState.current
        },
        querySelector: (selector: string) =>
          selector === '.assistant-launch' && env.assistantLauncherTop !== null
            ? launcherNode
            : null,
        addEventListener: (type: string, cb: (event: unknown) => void) => {
          if (!docListeners.has(type)) {
            docListeners.set(type, new Set())
          }
          docListeners.get(type)!.add(cb)
        },
        removeEventListener: (type: string, cb: (event: unknown) => void) => {
          docListeners.get(type)?.delete(cb)
        },
      },
    },
  ) as {
    ring: { value: { percent: number; dashOffset: number; isDone: boolean } }
    activeId: { value: string }
    committedActiveId: { value: string }
    currentTitle: { value: string }
    pendingTargetId: { value: string | null }
    filteredEntries: { value: ReturnType<typeof buildMobileTocEntries> }
    isPetEnabled: { value: boolean }
    resolvedPetUrl: { value: string }
    petVisible: { value: boolean }
    dropdownMaxHeight: { value: string | undefined }
    filterQuery: { value: string }
    toggleDropdown: () => void
    closeAndRestoreFocus: () => void
    onSearchClick: () => void
    onSelectItem: (id: string) => void
    onStepSection: (delta: -1 | 1) => void
    onScrollTop: () => void
    onPetError: () => void
    onPetLoad: () => void
    updateDropdownMaxHeight: () => void
  }

  mountedCb?.()
  return {
    vm,
    env,
    propsState,
    emit,
    triggerFocus,
    insideBlur,
    insideNode,
    outsideNode,
    setActiveElement: (node: unknown) => {
      activeState.current = node
    },
    dispatchWindowEvent: (type: string, event: unknown) => {
      for (const cb of [...(windowListeners.get(type) ?? [])]) {
        cb(event)
      }
    },
    dispatchWindowKeydown: (event: {
      key: string
      defaultPrevented?: boolean
      preventDefault: () => void
    }) => {
      for (const cb of [...(windowListeners.get('keydown') ?? [])]) {
        cb(event)
      }
    },
    dispatchDocPointerDown: (target: unknown) => {
      for (const cb of [...(docListeners.get('pointerdown') ?? [])]) {
        cb({ target })
      }
    },
    unmount: () => unmountCb?.(),
  }
}

class MockHtmlElement {
  isConnected = true
  disabled = false
  offsetHeight?: number
  style: { display: string; visibility: string; transform?: string }
  parentElement: MockHtmlElement | null
  focus = vi.fn()
  select = vi.fn()
  private rect: {
    left: number
    top: number
    right: number
    bottom: number
    width: number
    height: number
  }

  constructor(options?: {
    display?: string
    visibility?: string
    transform?: string
    offsetHeight?: number
    parent?: MockHtmlElement | null
    rect?: Partial<{
      left: number
      top: number
      right: number
      bottom: number
      width: number
      height: number
    }>
  }) {
    this.offsetHeight = options?.offsetHeight
    this.style = {
      display: options?.display ?? 'block',
      visibility: options?.visibility ?? 'visible',
      transform: options?.transform ?? 'none',
    }
    this.parentElement = options?.parent ?? null
    this.rect = {
      left: options?.rect?.left ?? 0,
      top: options?.rect?.top ?? 0,
      right: options?.rect?.right ?? 360,
      bottom: options?.rect?.bottom ?? 44,
      width: options?.rect?.width ?? 360,
      height: options?.rect?.height ?? 44,
    }
  }

  setRect(
    next: Partial<{
      left: number
      top: number
      right: number
      bottom: number
      width: number
      height: number
    }>,
  ) {
    this.rect = { ...this.rect, ...next }
  }

  getBoundingClientRect() {
    return this.rect
  }

  closest() {
    return null
  }

  contains(node: unknown) {
    return node === this
  }
}

function mountDocumentSearchScript({
  innerWidth = 390,
  innerHeight = 844,
  visualViewportHeight,
  headerBottom = 72,
  mobileAnchor,
  fallbackFocus,
  adapterFocus,
  closeOnAssistantOpen = false,
}: {
  innerWidth?: number
  innerHeight?: number
  visualViewportHeight?: number
  headerBottom?: number
  mobileAnchor?: () => MockHtmlElement | null
  fallbackFocus?: () => MockHtmlElement | null
  adapterFocus?: (index: number) => void
  closeOnAssistantOpen?: boolean
} = {}) {
  const env = {
    innerWidth,
    innerHeight,
    visualViewportHeight: visualViewportHeight ?? null,
    headerBottom,
  }
  const body = new MockHtmlElement()
  const activeState: { current: MockHtmlElement } = { current: body }
  const panelEl = new MockHtmlElement({ rect: { left: 0, top: 172, width: 390, height: 140 } })
  const searchInputEl = new MockHtmlElement()
  const windowListeners = new Map<string, Set<(event: unknown) => void>>()
  const emit = vi.fn()
  const activeObservers = new Set<number>()
  let nextObserverId = 0
  let observeCalls = 0
  let disconnectCalls = 0
  const propsState = reactive({
    adapter: {
      find: () => 0,
      activate: async () => {},
      observe: () => {
        const id = ++nextObserverId
        observeCalls++
        activeObservers.add(id)
        return () => {
          disconnectCalls++
          activeObservers.delete(id)
        }
      },
      clear: () => {},
      ...(adapterFocus ? { focus: adapterFocus } : {}),
    },
    replaceable: false,
    disabled: false,
    mobileTop: 'calc(var(--site-header-height, 4.5rem) + var(--blog-mobile-toc-height, 2.75rem))',
    mobileAnchor,
    fallbackFocus,
    closeOnAssistantOpen,
  })
  let mountedCb: (() => void) | undefined
  let unmountCb: (() => void) | undefined

  const vm = runInNewContext(
    documentSearchScript +
      '\n;({ opened, panelPosition, panelStyle, open, close, toggle, placePanel, movePanel, syncMobileAnchorTop })',
    {
      ref,
      computed,
      watch,
      nextTick,
      nextTextMatch,
      ASSISTANT_MOBILE_BREAKPOINT,
      SITE_ASSISTANT_DRAWER_EVENT,
      defineProps: () => propsState,
      withDefaults: (props: unknown) => props,
      defineEmits: () => emit,
      defineExpose: () => {},
      useTemplateRef: (name: string) => {
        if (name === 'panel') {
          return { value: panelEl }
        }
        if (name === 'searchInput') {
          return { value: searchInputEl }
        }
        return { value: null }
      },
      onMounted: (cb: () => void) => {
        mountedCb = cb
      },
      onBeforeUnmount: (cb: () => void) => {
        unmountCb = cb
      },
      setTimeout,
      clearTimeout,
      HTMLElement: MockHtmlElement,
      Element: MockHtmlElement,
      HTMLInputElement: MockHtmlElement,
      getComputedStyle: (el: MockHtmlElement) => el.style,
      window: {
        get innerWidth() {
          return env.innerWidth
        },
        get innerHeight() {
          return env.innerHeight
        },
        visualViewport: {
          get height() {
            return env.visualViewportHeight ?? env.innerHeight
          },
          offsetTop: 0,
          addEventListener: () => {},
          removeEventListener: () => {},
        },
        addEventListener: (type: string, cb: (event: unknown) => void) => {
          if (!windowListeners.has(type)) {
            windowListeners.set(type, new Set())
          }
          windowListeners.get(type)!.add(cb)
        },
        removeEventListener: (type: string, cb: (event: unknown) => void) => {
          windowListeners.get(type)?.delete(cb)
        },
      },
      document: {
        body,
        get activeElement() {
          return activeState.current
        },
        querySelector: (selector: string) =>
          selector === '.site-header'
            ? { getBoundingClientRect: () => ({ bottom: env.headerBottom }) }
            : null,
      },
    },
  ) as {
    opened: { value: boolean }
    panelPosition: { value: { x: number; y: number } | null }
    panelStyle: { value: Record<string, string> | undefined }
    open: (replace?: boolean) => Promise<void>
    close: (focus?: boolean) => void
    toggle: (replace?: boolean) => void
    placePanel: (x: number, y: number) => void
    movePanel: (event: {
      key: string
      target: unknown
      currentTarget: unknown
      shiftKey?: boolean
      preventDefault: () => void
    }) => void
    syncMobileAnchorTop: () => void
  }

  mountedCb?.()
  return {
    vm,
    env,
    emit,
    panelEl,
    searchInputEl,
    body,
    getObserverStats: () => ({
      observeCalls,
      disconnectCalls,
      activeCount: activeObservers.size,
    }),
    setActiveElement: (el: MockHtmlElement) => {
      activeState.current = el
    },
    dispatchWindowEvent: (type: string, event: unknown) => {
      for (const cb of [...(windowListeners.get(type) ?? [])]) {
        cb(event)
      }
    },
    unmount: () => unmountCb?.(),
  }
}

describe('移动端目录 45° 阶梯折线轨道计算', () => {
  it('空列表与单节点返回预期 SVG 路径与圆点坐标', () => {
    expect(buildSteppedRailPath([])).toBe('')
    expect(computeMobileRailState([], 'sec-1')).toEqual({
      trackPath: '',
      readPath: '',
      activePath: '',
      dot: null,
    })

    const single: SteppedRailPoint[] = [{ id: 'sec-1', x: 8, yTop: 4, yMid: 16, yBot: 28 }]
    const state = computeMobileRailState(single, 'sec-1')
    expect(state.trackPath).toBe('M 8 4.0 L 8 28.0')
    expect(state.readPath).toBe('')
    expect(state.activePath).toBe('M 8 4.0 L 8 28.0')
    expect(state.dot).toEqual({ x: 8, y: 16 })
  })

  it('在 H2/H3/H4 层级切换时严格 45° 单调向下，且已读段与激活段与底轨严格重合', () => {
    const points: SteppedRailPoint[] = [
      { id: 'sec-1', x: 8, yTop: 4, yMid: 16, yBot: 28 },
      { id: 'sec-1-1', x: 20, yTop: 36, yMid: 48, yBot: 60 },
      { id: 'sec-1-1-1', x: 32, yTop: 68, yMid: 80, yBot: 92 },
      { id: 'sec-2', x: 8, yTop: 100, yMid: 112, yBot: 124 },
    ]
    const state = computeMobileRailState(points, 'sec-1-1-1')
    const trackVertices = parseSvgPolyline(state.trackPath)
    assertMonotonicDownward(trackVertices)

    // 常规 1~2 级切换每段斜线严格满足 45°（|Δy| === |Δx|）
    for (let i = 1; i < trackVertices.length; i++) {
      const dx = Math.abs(trackVertices[i]!.x - trackVertices[i - 1]!.x)
      const dy = trackVertices[i]!.y - trackVertices[i - 1]!.y
      if (dx > 0) {
        expect(dy).toBeCloseTo(dx, 5)
      }
    }

    // 精确核对统一几何轨迹以及从中切片的已读段与激活段
    expect(state.trackPath).toBe(
      'M 8 4.0 L 8 26.0 L 20 38.0 L 20 58.0 L 32 70.0 L 32 84.0 L 8 108.0 L 8 124.0',
    )
    expect(state.readPath).toBe('M 8 4.0 L 8 26.0 L 20 38.0 L 20 58.0 L 32 70.0 L 32 80.0')
    expect(state.activePath).toBe('M 30 68.0 L 32 70.0 L 32 84.0 L 24 92.0')
    expect(state.dot).toEqual({ x: 32, y: 80 })
    assertSubpathCoincident(state.readPath, state.trackPath)
    assertSubpathCoincident(state.activePath, state.trackPath)
    expect(distanceToPolyline(state.dot!, trackVertices)).toBeLessThan(0.05)
  })

  it('连续跨多级（H2→H5→H2、H2→H6→H2）全程单调向下无向上回折，且所有节点的圆点、已读段与激活段严格重合底轨', () => {
    const cases: SteppedRailPoint[][] = [
      // H2 -> H5 -> H2 (dx = 36)
      [
        { id: 'h2-a', x: 8, yTop: 4, yMid: 16, yBot: 28 },
        { id: 'h5', x: 44, yTop: 36, yMid: 48, yBot: 60 },
        { id: 'h2-b', x: 8, yTop: 68, yMid: 80, yBot: 92 },
      ],
      // H2 -> H6 -> H2 (dx = 48)
      [
        { id: 'h2-a', x: 8, yTop: 4, yMid: 16, yBot: 28 },
        { id: 'h6', x: 56, yTop: 36, yMid: 48, yBot: 60 },
        { id: 'h2-b', x: 8, yTop: 68, yMid: 80, yBot: 92 },
      ],
      // 连续多峰锯齿 H2 -> H6 -> H3 -> H5 -> H2
      [
        { id: 'a', x: 8, yTop: 4, yMid: 16, yBot: 28 },
        { id: 'b', x: 56, yTop: 36, yMid: 48, yBot: 60 },
        { id: 'c', x: 20, yTop: 68, yMid: 80, yBot: 92 },
        { id: 'd', x: 44, yTop: 100, yMid: 112, yBot: 124 },
        { id: 'e', x: 8, yTop: 132, yMid: 144, yBot: 156 },
      ],
    ]

    for (const points of cases) {
      const vertices = buildSteppedRailVertices(points)
      assertMonotonicDownward(vertices)

      for (let i = 0; i < points.length; i++) {
        const state = computeMobileRailState(points, points[i]!.id)
        const track = parseSvgPolyline(state.trackPath)
        assertMonotonicDownward(track)
        expect(state.dot).not.toBeNull()
        expect(distanceToPolyline(state.dot!, track)).toBeLessThan(0.05)
        assertSubpathCoincident(state.activePath, state.trackPath)
        if (i > 0) {
          assertSubpathCoincident(state.readPath, state.trackPath)
        } else {
          expect(state.readPath).toBe('')
        }
      }
    }
  })
})

describe('移动端目录短视口高度上限与防遮挡 AI 悬浮按钮', () => {
  it('短横屏视口（320px/360px）自然收缩且与右下角 AI 按钮保持安全间隙，不再强行撑到 180px 重叠', () => {
    // 320px 横屏：目录条底边 116px，AI 按钮顶边 256px（bottom:16 + height:48）
    const landscape320 = computeMobileDropdownMaxHeight({
      viewportHeight: 320,
      barBottom: 116,
      assistantTop: 256,
    })
    expect(landscape320).toBe(128)
    expect(landscape320).toBeLessThan(180)
    expect(116 + landscape320).toBeLessThanOrEqual(256 - MOBILE_TOC_ASSISTANT_GAP)

    // 360px 横屏：目录条未吸顶（底边 152px），AI 按钮顶边 286px（bottom:24 + height:50）
    const landscape360Unstuck = computeMobileDropdownMaxHeight({
      viewportHeight: 360,
      barBottom: 152,
      assistantTop: 286,
    })
    expect(landscape360Unstuck).toBe(122)
    expect(152 + landscape360Unstuck).toBeLessThanOrEqual(286 - MOBILE_TOC_ASSISTANT_GAP)

    // 常规竖屏（844px）受 416px 上限封顶；极端压缩视口安全归零不为负
    expect(
      computeMobileDropdownMaxHeight({ viewportHeight: 844, barBottom: 116, assistantTop: 760 }),
    ).toBe(MOBILE_TOC_DROPDOWN_MAX_HEIGHT)
    expect(
      computeMobileDropdownMaxHeight({ viewportHeight: 240, barBottom: 220, assistantTop: 180 }),
    ).toBe(0)
  })

  it('BlogTocMobile 打开时按实测 AI 按钮与可见视口写入内联 maxHeight，并在滚动/缩窗时实时重算', async () => {
    const toc = mountMobileTocScript({
      open: false,
      viewportHeight: 320,
      barBottom: 116,
      assistantLauncherTop: 256,
    })
    toc.vm.toggleDropdown()
    await nextTick()
    await nextTick()
    expect(toc.vm.dropdownMaxHeight.value).toBe('128px')

    // 滚动使目录条未吸顶时底边下移，浮层最大高度同步收缩不压 AI 按钮
    toc.env.barBottom = 156
    toc.dispatchWindowEvent('scroll', {})
    expect(toc.vm.dropdownMaxHeight.value).toBe('88px')

    toc.unmount()
  })
})

describe('移动端环形阅读进度与百分比计算', () => {
  it('准确换算百分比、圆环偏移并在 98% 以上切换为完读状态', () => {
    const start = computeMobileTocRing(0)
    expect(start.percent).toBe(0)
    expect(start.dashOffset).toBeCloseTo(MOBILE_TOC_RING_CIRCUMFERENCE, 1)
    expect(start.isDone).toBe(false)

    const half = computeMobileTocRing(0.5)
    expect(half.percent).toBe(50)
    expect(half.dashOffset).toBeCloseTo(MOBILE_TOC_RING_CIRCUMFERENCE / 2, 1)
    expect(half.isDone).toBe(false)

    expect(computeMobileTocRing(0.974).isDone).toBe(false)
    expect(computeMobileTocRing(0.98).isDone).toBe(true)

    const done = computeMobileTocRing(1.2)
    expect(done.percent).toBe(100)
    expect(done.dashOffset).toBe(0)
    expect(done.isDone).toBe(true)

    expect(computeMobileTocRing(Number.NaN).percent).toBe(0)
    expect(computeMobileTocRing(-0.5).percent).toBe(0)
  })
})

describe('移动端目录条目、折叠联动与桌宠资源解析', () => {
  it('保留折叠章及其后代节点供自动展开跳转，并支持关键词筛选', () => {
    const entries = buildMobileTocEntries(SAMPLE_TREE, new Set(['sec-1']), 2)
    expect(entries.map((item) => item.id)).toEqual([
      'sec-1',
      'sec-1-1',
      'sec-1-1-1',
      'sec-1-2',
      'sec-2',
      'sec-2-1',
    ])
    expect(entries[0]).toMatchObject({
      indentLevel: 0,
      isChapterCollapsed: true,
      isFoldedDescendant: false,
    })
    expect(entries[1]).toMatchObject({
      indentLevel: 1,
      isChapterCollapsed: false,
      isFoldedDescendant: true,
    })
    expect(entries[2]).toMatchObject({
      indentLevel: 2,
      isFoldedDescendant: true,
    })
    expect(entries[4]).toMatchObject({
      indentLevel: 0,
      isChapterCollapsed: false,
      isFoldedDescendant: false,
    })

    const filtered = buildMobileTocEntries(SAMPLE_TREE, new Set(), 2, '缓存')
    expect(filtered.map((item) => item.id)).toEqual(['sec-1-2'])
  })

  it('按 prop > runtimeConfig > 默认静态地址 解析桌宠资源，空值与异常时安全归空', () => {
    expect(normalizeTocPetUrl(undefined, undefined)).toBe('/images/toc-pet.svg')
    expect(normalizeTocPetUrl(undefined, '/images/toc-pet-christmas.svg')).toBe(
      '/images/toc-pet-christmas.svg',
    )
    expect(normalizeTocPetUrl('/images/custom-pet.svg', '/images/toc-pet-christmas.svg')).toBe(
      '/images/custom-pet.svg',
    )
    expect(normalizeTocPetUrl('', '/images/toc-pet.svg')).toBe('')
    expect(normalizeTocPetUrl('   ', '/images/toc-pet.svg')).toBe('')
    expect(normalizeTocPetUrl(undefined, '')).toBe('')
  })

  it('桌宠定位坐标钳制在容器边界内，长标题不越界且不遮挡文字', () => {
    const shortTitlePos = computePetPosition({
      itemTop: 64,
      itemHeight: 32,
      buttonRight: 140,
      containerWidth: 340,
      petWidth: 36,
      petHeight: 30,
    })
    expect(shortTitlePos).toEqual({ x: 145, y: 65 })

    const longTitlePos = computePetPosition({
      itemTop: 96,
      itemHeight: 32,
      buttonRight: 330,
      containerWidth: 340,
      petWidth: 36,
      petHeight: 30,
    })
    expect(longTitlePos).toEqual({ x: 302, y: 97 })
  })
})

describe('BlogTocMobile 交互、互斥关闭、键盘回焦与桌宠降级', () => {
  it('支持展开/收起、Esc/遮罩/键盘回顶关闭后均恢复焦点到触发按钮，以及与篇内查找互斥', async () => {
    const toc = mountMobileTocScript({ open: false, selected: 'sec-1-2', readingProgress: 0.42 })
    expect(toc.vm.currentTitle.value).toBe('1.2 缓存一致性')
    expect(toc.vm.ring.value.percent).toBe(42)

    // 展开目录浮层
    toc.vm.toggleDropdown()
    expect(toc.emit).toHaveBeenCalledWith('update:open', true)
    expect(toc.propsState.open).toBe(true)

    // 按 Esc 关闭并恢复焦点到目录触发按钮
    const preventDefault = vi.fn()
    toc.dispatchWindowKeydown({ key: 'Escape', defaultPrevented: false, preventDefault })
    await nextTick()
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(toc.propsState.open).toBe(false)
    expect(toc.triggerFocus).toHaveBeenCalledWith({ preventScroll: true })

    // 再次展开后键盘触发「回顶」：收起浮层、触发 scrollTop 且稳定回焦到可见触发按钮
    toc.vm.toggleDropdown()
    toc.triggerFocus.mockClear()
    toc.vm.onScrollTop()
    await nextTick()
    expect(toc.propsState.open).toBe(false)
    expect(toc.emit).toHaveBeenCalledWith('scrollTop')
    expect(toc.triggerFocus).toHaveBeenCalledWith({ preventScroll: true })

    // 再次展开后点击查找按钮：先关闭目录浮层，再切换篇内查找（严格互斥）
    toc.vm.toggleDropdown()
    expect(toc.propsState.open).toBe(true)
    toc.vm.onSearchClick()
    expect(toc.propsState.open).toBe(false)
    expect(toc.emit).toHaveBeenCalledWith('toggleSearch')

    // 点击遮罩关闭并恢复焦点
    toc.vm.toggleDropdown()
    toc.triggerFocus.mockClear()
    toc.vm.closeAndRestoreFocus()
    await nextTick()
    expect(toc.propsState.open).toBe(false)
    expect(toc.triggerFocus).toHaveBeenCalledOnce()

    // 点击浮层外部（如顶栏或 AI 悬浮球）关闭浮层但不抢夺焦点
    toc.vm.toggleDropdown()
    toc.triggerFocus.mockClear()
    toc.dispatchDocPointerDown(toc.insideNode)
    expect(toc.propsState.open).toBe(true)
    toc.dispatchDocPointerDown(toc.outsideNode)
    expect(toc.propsState.open).toBe(false)
    expect(toc.triggerFocus).not.toHaveBeenCalled()

    // 上一节 / 下一节 / 点击条目事件联动
    toc.vm.onStepSection(-1)
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-1-1-1')
    toc.vm.onStepSection(1)
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-2')
    toc.vm.onSelectItem('sec-2-1')
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-2-1')

    toc.unmount()
  })

  it('桌宠静态资源默认启用，加载失败或地址为空时静默隐藏', () => {
    const defaultPet = mountMobileTocScript()
    expect(defaultPet.vm.resolvedPetUrl.value).toBe('/images/toc-pet.svg')
    expect(defaultPet.vm.isPetEnabled.value).toBe(true)

    defaultPet.vm.onPetError()
    expect(defaultPet.vm.isPetEnabled.value).toBe(false)
    expect(defaultPet.vm.petVisible.value).toBe(false)
    defaultPet.unmount()

    const emptyPet = mountMobileTocScript({ petSrc: '' })
    expect(emptyPet.vm.resolvedPetUrl.value).toBe('')
    expect(emptyPet.vm.isPetEnabled.value).toBe(false)
    emptyPet.unmount()
  })
})

describe('DocumentSearch 移动锚点定位、拖拽下限保护与目录→查找焦点恢复', () => {
  it('目录未吸顶时查找面板紧贴目录条底边不遮挡，拖拽/方向键受目录条底边下限保护，桌面 >= 1200px 零回归', async () => {
    const tocBar = new MockHtmlElement({ rect: { top: 128, bottom: 172, width: 390, height: 44 } })
    const search = mountDocumentSearchScript({
      innerWidth: 390,
      innerHeight: 844,
      headerBottom: 72,
      mobileAnchor: () => tocBar,
    })

    // 目录未吸顶（bottom=172）时打开查找，面板直接定位到 172px 下方
    await search.vm.open(false)
    expect(search.vm.panelStyle.value?.top).toBe('172px')

    // 尝试拖拽或方向键上移到目录条之上（y=90），被钳制在 172px 不遮挡目录条
    search.vm.placePanel(0, 90)
    expect(search.vm.panelPosition.value?.y).toBe(172)

    const headingTarget = {}
    search.panelEl.setRect({ left: 0, top: 172, width: 390, height: 140 })
    const preventDefault = vi.fn()
    search.vm.movePanel({
      key: 'ArrowUp',
      target: headingTarget,
      currentTarget: headingTarget,
      preventDefault,
    })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(search.vm.panelPosition.value?.y).toBe(172)

    // 滚动使目录条吸顶（bottom=116）后，未手动定位时面板同步跟到 116px
    search.vm.close(false)
    tocBar.setRect({ top: 72, bottom: 116 })
    await search.vm.open(false)
    expect(search.vm.panelStyle.value?.top).toBe('116px')

    // 切换到桌面 >= 1200px：清除移动锚点 top 覆盖，下限恢复为仅看 .site-header（72 + 8 = 80）
    search.env.innerWidth = 1280
    search.dispatchWindowEvent('resize', {})
    expect(search.vm.panelStyle.value?.top).toBeUndefined()
    search.vm.placePanel(200, 40)
    expect(search.vm.panelPosition.value).toEqual({ x: 200, y: 80 })

    search.unmount()
  })

  it('目录筛选框内按 Ctrl/⌘+F 打开查找导致目录浮层互斥隐藏后，按 Esc 焦点稳定回退到可见查找触发按钮', async () => {
    const dropdown = new MockHtmlElement({ display: 'block' })
    const filterInput = new MockHtmlElement({ parent: dropdown })
    const visibleFindBtn = new MockHtmlElement({ display: 'grid' })
    const search = mountDocumentSearchScript({
      innerWidth: 390,
      innerHeight: 844,
      fallbackFocus: () => visibleFindBtn,
    })

    // 1. 当前焦点位于已展开的移动目录筛选框内
    search.setActiveElement(filterInput)

    // 2. 派发真实 Ctrl+F 打开查找，并模拟 BlogToc 互斥隐藏目录浮层（display: none）
    const openPrevent = vi.fn()
    search.dispatchWindowEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
      target: filterInput,
      preventDefault: openPrevent,
    })
    await nextTick()
    expect(openPrevent).toHaveBeenCalledOnce()
    expect(search.vm.opened.value).toBe(true)
    dropdown.style.display = 'none'

    // 3. 派发真实 Esc 关闭查找：因原筛选框已隐藏，焦点不能丢失，稳定回到可见查找触发按钮
    const closePrevent = vi.fn()
    search.dispatchWindowEvent('keydown', {
      key: 'Escape',
      isComposing: false,
      defaultPrevented: false,
      target: filterInput,
      preventDefault: closePrevent,
    })
    expect(closePrevent).toHaveBeenCalledOnce()
    expect(search.vm.opened.value).toBe(false)
    expect(filterInput.focus).not.toHaveBeenCalled()
    expect(visibleFindBtn.focus).toHaveBeenCalledWith({ preventScroll: true })

    // 4. 若打开前聚焦元素保持可见（如桌面按钮或移动查找图标），Esc 仍恢复到原按钮
    const desktopTrigger = new MockHtmlElement({ display: 'inline-flex' })
    search.setActiveElement(desktopTrigger)
    await search.vm.open(false)
    visibleFindBtn.focus.mockClear()
    search.vm.close(true)
    expect(desktopTrigger.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(visibleFindBtn.focus).not.toHaveBeenCalled()

    search.unmount()
  })

  it('管理端编辑器提供 adapter.focus 时关闭查找仍优先恢复编辑器选区，零回归', async () => {
    const editorFocus = vi.fn()
    const fallbackBtn = new MockHtmlElement()
    const search = mountDocumentSearchScript({
      innerWidth: 1440,
      fallbackFocus: () => fallbackBtn,
      adapterFocus: editorFocus,
    })
    await search.vm.open(false)
    search.vm.close(true)
    expect(editorFocus).toHaveBeenCalledWith(-1)
    expect(fallbackBtn.focus).not.toHaveBeenCalled()
    search.unmount()
  })

  it('短视口首屏长导语将目录条挤出视口下方或底边窄缝时，Ctrl/⌘+F 打开的查找面板仍留在可见视口内；滚入吸顶后恢复贴靠目录条底边', async () => {
    // 场景 1：320px 短横屏首屏未滚动，文章导语将目录条挤到视口外（top=380, bottom=424）
    const tocBar = new MockHtmlElement({ rect: { top: 380, bottom: 424, width: 568, height: 44 } })
    const search = mountDocumentSearchScript({
      innerWidth: 568,
      innerHeight: 320,
      headerBottom: 72,
      mobileAnchor: () => tocBar,
    })

    const preventDefault = vi.fn()
    search.dispatchWindowEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
      target: search.body,
      preventDefault,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(search.vm.opened.value).toBe(true)
    // 不得贴到视口外的 424px，而是回落到顶栏下方可见区（72 + 8 = 80px），并保留可用高度
    expect(search.vm.panelStyle.value?.top).toBe('80px')
    expect(search.vm.panelStyle.value?.maxHeight).toContain('232px')
    expect(search.searchInputEl.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(search.searchInputEl.select).toHaveBeenCalledOnce()

    // 拖拽保护下限同样为当前可见顶部安全区（80px），不会把面板钳制到视口外
    search.vm.placePanel(0, 40)
    expect(search.vm.panelPosition.value?.y).toBe(80)
    search.vm.close(false)

    // 场景 2：目录条紧贴视口底边（bottom=284，下方仅剩 28px 窄缝）同样回落到可见顶部安全区
    tocBar.setRect({ top: 240, bottom: 284 })
    await search.vm.open(false)
    expect(search.vm.panelStyle.value?.top).toBe('80px')

    // 场景 3：向下滚动后目录条吸顶（top=72, bottom=116，下方剩 196px >= 160px），面板实时贴靠目录条底边不遮挡
    tocBar.setRect({ top: 72, bottom: 116 })
    search.dispatchWindowEvent('scroll', {})
    expect(search.vm.panelStyle.value?.top).toBe('116px')
    expect(search.vm.panelStyle.value?.maxHeight).toContain('196px')

    // 场景 4：极端矮 visualViewport（如软键盘弹出仅剩 140px）仍确保面板顶边与最大高度留在可见区内
    search.env.visualViewportHeight = 140
    search.dispatchWindowEvent('resize', {})
    expect(search.vm.panelStyle.value?.top).toBe('44px')
    expect(search.vm.panelStyle.value?.maxHeight).toContain('88px')

    search.unmount()
    expect(search.getObserverStats().activeCount).toBe(0)
  })

  it('开启 closeOnAssistantOpen 后：<900px 覆盖 AI 抽屉互斥关闭且绝不泄漏观察器，900–1199px 并排 AI 侧栏查找保持可用', async () => {
    const visibleFindBtn = new MockHtmlElement({ display: 'grid' })
    const search = mountDocumentSearchScript({
      innerWidth: 390,
      innerHeight: 844,
      fallbackFocus: () => visibleFindBtn,
      closeOnAssistantOpen: true,
    })

    // 1. <900px 移动端覆盖抽屉：打开 AI 主动关闭查找、不抢焦点且清理观察器
    await search.vm.open(false)
    expect(search.vm.opened.value).toBe(true)
    expect(search.getObserverStats().activeCount).toBe(1)
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: true, mobile: true },
    })
    expect(search.vm.opened.value).toBe(false)
    expect(visibleFindBtn.focus).not.toHaveBeenCalled()
    expect(search.getObserverStats().activeCount).toBe(0)

    // <900px AI 覆盖抽屉打开期间反复点击查找或按 Ctrl+F：保持关闭、不注册新观察器、不抢焦点
    const beforeBlockedCalls = search.getObserverStats().observeCalls
    search.searchInputEl.focus.mockClear()
    await search.vm.open(false)
    await search.vm.open(false)
    const blockedPrevent = vi.fn()
    search.dispatchWindowEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
      target: search.body,
      preventDefault: blockedPrevent,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(search.vm.opened.value).toBe(false)
    expect(blockedPrevent).not.toHaveBeenCalled()
    expect(search.searchInputEl.focus).not.toHaveBeenCalled()
    expect(search.getObserverStats().observeCalls).toBe(beforeBlockedCalls)
    expect(search.getObserverStats().activeCount).toBe(0)

    // 边界检查：未携带 mobile 字段时按 ASSISTANT_MOBILE_BREAKPOINT(900) 精确区分 899px 与 900px
    search.env.innerWidth = 899
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, { detail: { open: true } })
    await search.vm.open(false)
    expect(search.vm.opened.value).toBe(false)
    expect(search.getObserverStats().activeCount).toBe(0)

    search.env.innerWidth = 900
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, { detail: { open: true } })
    await search.vm.open(false)
    expect(search.vm.opened.value).toBe(true)
    expect(search.getObserverStats().activeCount).toBe(1)
    search.vm.close(false)
    expect(search.getObserverStats().activeCount).toBe(0)

    // 关闭 AI 后恢复正常打开与卸载清理
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: false, mobile: true },
    })
    await search.vm.open(false)
    expect(search.vm.opened.value).toBe(true)
    expect(search.getObserverStats().activeCount).toBe(1)
    search.vm.close(false)
    expect(search.getObserverStats().activeCount).toBe(0)

    // 2. 900–1199px 平板/窄屏并排 AI 侧栏：打开 AI 后查找按钮仍可正常打开、不重复注册观察器、关闭彻底清理
    search.env.innerWidth = 1024
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: true, mobile: false },
    })
    search.searchInputEl.focus.mockClear()
    await search.vm.open(false)
    expect(search.vm.opened.value).toBe(true)
    expect(search.searchInputEl.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(search.getObserverStats().activeCount).toBe(1)

    // 已打开状态下再次 open() 不重复创建观察器
    const observeBeforeReopen = search.getObserverStats().observeCalls
    await search.vm.open(false)
    expect(search.getObserverStats().observeCalls).toBe(observeBeforeReopen)
    expect(search.getObserverStats().activeCount).toBe(1)

    // 900–1199px 与并排 AI 同屏打开查找时，若窗口缩窄至 <900px 切换为覆盖抽屉，立即关闭查找并释放观察器
    search.env.innerWidth = 860
    search.dispatchWindowEvent('resize', {})
    expect(search.vm.opened.value).toBe(false)
    expect(search.getObserverStats().activeCount).toBe(0)

    // 3. 竞态防护：open() 进入 await nextTick() 前 AI 覆盖抽屉打开 -> 不残留观察器也不回抢输入框焦点
    search.env.innerWidth = 390
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: false, mobile: true },
    })
    search.searchInputEl.focus.mockClear()
    const pendingOpen = search.vm.open(false)
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: true, mobile: true },
    })
    await pendingOpen
    expect(search.vm.opened.value).toBe(false)
    expect(search.searchInputEl.focus).not.toHaveBeenCalled()
    expect(search.getObserverStats().activeCount).toBe(0)

    // 4. 桌面 >= 1200px：打开 AI 并排侧栏不影响桌面端查找面板
    search.env.innerWidth = 1280
    search.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: true, mobile: false },
    })
    await search.vm.open(false)
    expect(search.vm.opened.value).toBe(true)
    expect(search.getObserverStats().activeCount).toBe(1)
    search.unmount()
    expect(search.getObserverStats().activeCount).toBe(0)

    // 5. 管理端编辑器（closeOnAssistantOpen=false）：不受站点 AI 事件影响
    const editorSearch = mountDocumentSearchScript({
      innerWidth: 390,
      closeOnAssistantOpen: false,
    })
    await editorSearch.vm.open(false)
    expect(editorSearch.getObserverStats().activeCount).toBe(1)
    editorSearch.dispatchWindowEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open: true, mobile: true },
    })
    expect(editorSearch.vm.opened.value).toBe(true)
    expect(editorSearch.getObserverStats().activeCount).toBe(1)
    editorSearch.unmount()
    expect(editorSearch.getObserverStats().activeCount).toBe(0)
  })
})

describe('BlogToc 视口隔离、AI 抽屉互斥与阅读进度回归', () => {
  it('BlogToc 展开移动目录时通知关闭搜索，AI 抽屉在 < 1200px 打开时收起移动目录，切换桌面时自动清空移动态', async () => {
    const emit = vi.fn()
    const compactMedia = ref(true)
    const propsState = reactive({
      items: SAMPLE_TREE,
      root: null,
      scrollRoot: undefined,
      contentReady: true,
      searchOpen: false,
    })
    const windowListeners = new Map<string, Set<(event: unknown) => void>>()
    let queuedFrame: (() => void) | undefined
    let mountedCb: (() => void) | undefined
    let unmountCb: (() => void) | undefined
    const scrollState = { scrollY: 600, scrollHeight: 2000, clientHeight: 800 }
    const env = { innerWidth: 390 }

    const vm = runInNewContext(
      blogTocScript +
        '\n;({ mobileOpen, mobileBarVisible, compactOpen, readingProgress, onMobileOpenChange, update, measureStickyHeaderOffset })',
      {
        ref,
        computed,
        watch,
        nextTick,
        countTocDescendants,
        visibleToc,
        shouldShowMobileTocBar,
        computeReadingProgress,
        BLOG_MOBILE_TOC_EVENT,
        SITE_MOBILE_NAV_EVENT,
        SITE_ASSISTANT_DRAWER_EVENT,
        CustomEvent: class {
          type: string
          detail: unknown
          constructor(type: string, init?: { detail?: unknown }) {
            this.type = type
            this.detail = init?.detail
          }
        },
        defineProps: () => propsState,
        defineEmits: () => emit,
        useMediaQuery: (query: string) => (query.includes('1199') ? compactMedia : ref(false)),
        useTemplateRef: () => ({ value: null }),
        useRouter: () => ({ currentRoute: ref({ hash: '' }), push: vi.fn() }),
        onMounted: (cb: () => void) => {
          mountedCb = cb
        },
        onBeforeUnmount: (cb: () => void) => {
          unmountCb = cb
        },
        requestAnimationFrame: (cb: () => void) => {
          queuedFrame = cb
          return 1
        },
        cancelAnimationFrame: () => {},
        setTimeout,
        clearTimeout,
        CSS: { escape: (value: string) => value },
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ scrollMarginTop: '96px' }),
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        window: {
          get innerWidth() {
            return env.innerWidth
          },
          get scrollY() {
            return scrollState.scrollY
          },
          scrollTo: vi.fn(),
          dispatchEvent: vi.fn(),
          addEventListener: (type: string, cb: (event: unknown) => void) => {
            if (!windowListeners.has(type)) {
              windowListeners.set(type, new Set())
            }
            windowListeners.get(type)!.add(cb)
          },
          removeEventListener: (type: string, cb: (event: unknown) => void) => {
            windowListeners.get(type)?.delete(cb)
          },
        },
        document: {
          getElementById: () => null,
          querySelector: () => null,
          scrollingElement: {
            get scrollHeight() {
              return scrollState.scrollHeight
            },
            get clientHeight() {
              return scrollState.clientHeight
            },
          },
        },
      },
    ) as {
      mobileOpen: { value: boolean }
      compactOpen: { value: boolean }
      readingProgress: { value: number }
      onMobileOpenChange: (open: boolean) => void
      update: () => void
    }

    mountedCb?.()
    queuedFrame?.()
    vm.update()
    expect(vm.readingProgress.value).toBe(0.5)

    vm.onMobileOpenChange(true)
    expect(vm.mobileOpen.value).toBe(true)
    expect(emit).toHaveBeenCalledWith('closeSearch')

    // 移动端 AI 抽屉打开事件主动收起已展开的移动目录
    for (const cb of [...(windowListeners.get(SITE_ASSISTANT_DRAWER_EVENT) ?? [])]) {
      cb({ detail: { open: true } })
    }
    expect(vm.mobileOpen.value).toBe(false)

    // 搜索打开时自动收起移动目录
    vm.onMobileOpenChange(true)
    propsState.searchOpen = true
    await nextTick()
    expect(vm.mobileOpen.value).toBe(false)

    // 视口切换回桌面 >= 1200px 时关闭 mobileOpen；切回 < 1200px 时关闭 compactOpen
    vm.mobileOpen.value = true
    compactMedia.value = false
    await nextTick()
    expect(vm.mobileOpen.value).toBe(false)

    vm.compactOpen.value = true
    compactMedia.value = true
    await nextTick()
    expect(vm.compactOpen.value).toBe(false)

    unmountCb?.()
  })

  it('严格满足视口隔离、AI 抽屉关闭查找联动与产品视觉红线', () => {
    const rendererSource = readFileSync(
      new URL('../../../app/components/blog/BlogRenderer.vue', import.meta.url),
      'utf8',
    )
    const assistantSource = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const readingCss = readFileSync(
      new URL('../../../app/assets/css/blog-reading.css', import.meta.url),
      'utf8',
    )
    const slugSource = readFileSync(
      new URL('../../../app/pages/blog/[slug].vue', import.meta.url),
      'utf8',
    )
    const petSvgPath = new URL('../../../public/images/toc-pet.svg', import.meta.url)

    // 1. 严格守住 < 1200px 视口隔离：@container site (max-width: 960px) 仅在 @media (min-width: 1200px) 内生效，
    //    恢复桌面紧凑按钮（.blog-toc-compact-toggle）与独立查找，绝不误显 .blog-toc-mobile 或隐藏 .blog-reading-find。
    const containerBlock = readingCss.match(
      /@media\s*\(min-width:\s*1200px\)\s*\{[\s\S]*?@container\s+site\s*\(max-width:\s*960px\)\s*\{([\s\S]*?)\n\s*\}\n\}/,
    )
    expect(containerBlock).not.toBeNull()
    const desktopCompactCss = containerBlock![1]!
    expect(desktopCompactCss).toContain('.blog-toc-compact-toggle')
    expect(desktopCompactCss).toContain('display: inline-flex;')
    expect(desktopCompactCss).toMatch(/\.blog-toc-mobile\s*\{\s*display:\s*none;\s*\}/)
    expect(desktopCompactCss).not.toMatch(/\.blog-reading-find\s*\{\s*display:\s*none;\s*\}/)
    expect(desktopCompactCss).not.toContain('scroll-margin-top')

    // 2. < 1200px 独占固定吸顶移动目录条（零文档流占位）、收纳查找入口，并按策略 3A 隐藏顶沿 2px 线性进度条
    expect(readingCss).toMatch(
      /@media\s*\(max-width:\s*1199px\)[\s\S]*?\.blog-toc-mobile\s*\{[\s\S]*?display:\s*block;[\s\S]*?position:\s*fixed;[\s\S]*?left:\s*0;[\s\S]*?right:\s*var\(--site-assistant-offset,\s*0px\);[\s\S]*?\.blog-reading-toc\s*\{[\s\S]*?height:\s*0;[\s\S]*?\.blog-reading-layout\s*>\s*\.blog-renderer\s*>\s*\.blog-reading-find\s*\{\s*display:\s*none;\s*\}[\s\S]*?\.blog-editorial-canvas:has\(\.blog-toc-mobile\)\s*\.blog-reading-meter\s*\{\s*display:\s*none;\s*\}/,
    )
    expect(slugSource).toMatch(
      /@media\s*\(max-width:\s*1199px\)\s*\{\s*\.blog-reading-meter\.is-mobile-toc-active\s*\{\s*display:\s*none;\s*\}\s*\}/,
    )
    expect(blogTocSource).toContain('<BlogTocMobile')
    expect(blogTocSource).toContain('class="blog-toc-compact-toggle"')
    expect(blogTocSource).toContain('<nav aria-label="文章目录" class="blog-toc-desktop">')

    // 3. HomeAssistant 与 DocumentSearch/BlogRenderer 通过受控事件在移动端覆盖抽屉开启时主动关闭查找，
    //    且 DocumentSearch 在 900–1199px / 桌面端遵守 --site-assistant-offset 避让并排 AI 侧栏
    expect(assistantSource).toContain('SITE_ASSISTANT_DRAWER_EVENT')
    expect(documentSearchSource).toContain('ASSISTANT_MOBILE_BREAKPOINT')
    expect(documentSearchSource).toContain('var(--site-assistant-offset, 0px)')
    expect(rendererSource).toContain('close-on-assistant-open')
    expect(rendererSource).toContain(':mobile-anchor=')
    expect(rendererSource).toContain(':fallback-focus=')
    expect(rendererSource).toContain('@toggle-search="toggleDocumentSearch"')
    expect(rendererSource).toContain('@close-search="closeDocumentSearch"')
    expect(rendererSource).toContain('@mobile-bar-visibility-change="onMobileBarVisibilityChange"')
    expect(rendererSource).toContain(".querySelector<HTMLElement>('.blog-toc-mobile.is-visible')")

    // 4. 移动端目录浮层严禁出现 # 复制锚点按钮、问 AI 按钮与激活项方框/边框
    expect(mobileTocSource).not.toContain('问 AI')
    expect(mobileTocSource).not.toContain('复制锚点')
    expect(mobileTocSource).toMatch(
      /\.mtoc-item\s*\{[\s\S]*?background:\s*transparent;[\s\S]*?border:\s*0;/,
    )

    // 5. 静态像素桌宠资源存在、严格像素网格并内建灵动动画与 reduced-motion 降级
    expect(existsSync(petSvgPath)).toBe(true)
    const petSvg = readFileSync(petSvgPath, 'utf8')
    expect(petSvg).toContain('shape-rendering="crispEdges"')
    expect(petSvg).toContain('@keyframes')
    expect(petSvg).toContain('@media (prefers-reduced-motion: reduce)')
  })
})

describe('移动端目录滚动触发显隐与文章头部避让', () => {
  it('shouldShowMobileTocBar 在首屏及文章头部区域返回 false，滚过头部进入正文后返回 true', () => {
    // 顶部未滚动始终隐藏
    expect(
      shouldShowMobileTocBar({ scrollOffset: 0, anchorTop: 72, introBottom: 380, bodyTop: 412 }),
    ).toBe(false)
    expect(
      shouldShowMobileTocBar({ scrollOffset: 0, anchorTop: 72, introBottom: 40, bodyTop: 72 }),
    ).toBe(false)

    // 仍在阅读文章头部（introBottom > anchorTop）保持隐藏
    expect(
      shouldShowMobileTocBar({ scrollOffset: 160, anchorTop: 72, introBottom: 220, bodyTop: 252 }),
    ).toBe(false)

    // 刚越过文章头部进入正文（introBottom <= anchorTop）立即显现
    expect(
      shouldShowMobileTocBar({ scrollOffset: 310, anchorTop: 72, introBottom: 72, bodyTop: 104 }),
    ).toBe(true)
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 520,
        anchorTop: 72,
        introBottom: -138,
        bodyTop: -106,
      }),
    ).toBe(true)

    // 无独立 .article-intro 时以正文容器顶边触达锚线为准
    expect(
      shouldShowMobileTocBar({ scrollOffset: 120, anchorTop: 72, introBottom: null, bodyTop: 110 }),
    ).toBe(false)
    expect(
      shouldShowMobileTocBar({ scrollOffset: 240, anchorTop: 72, introBottom: null, bodyTop: 72 }),
    ).toBe(true)
  })

  it('BlogToc 随滚动进入/离开文章头部自动显隐移动目录条、收起浮层并同步吸顶偏移与顶栏菜单互斥', async () => {
    const emit = vi.fn()
    const compactMedia = ref(true)
    const scrollState = { scrollY: 0, scrollHeight: 2400, clientHeight: 800, introBottom: 360 }
    const introNode = { getBoundingClientRect: () => ({ bottom: scrollState.introBottom }) }
    const rootNode = {
      getBoundingClientRect: () => ({ top: scrollState.introBottom + 32 }),
      closest: (selector: string) =>
        selector === 'article' ? { querySelector: () => introNode } : null,
      querySelector: () => null,
      parentElement: null,
    }
    const propsState = reactive({
      items: SAMPLE_TREE,
      root: rootNode,
      scrollRoot: undefined,
      contentReady: true,
      searchOpen: false,
    })
    const windowListeners = new Map<string, Set<(event: unknown) => void>>()
    const dispatchedEvents: Array<{ type: string; detail: unknown }> = []
    let queuedFrame: (() => void) | undefined
    let mountedCb: (() => void) | undefined
    let unmountCb: (() => void) | undefined

    const vm = runInNewContext(
      blogTocScript +
        '\n;({ mobileOpen, mobileBarVisible, onMobileOpenChange, update, measureStickyHeaderOffset })',
      {
        ref,
        computed,
        watch,
        nextTick,
        countTocDescendants,
        visibleToc,
        shouldShowMobileTocBar,
        computeReadingProgress,
        BLOG_MOBILE_TOC_EVENT,
        SITE_MOBILE_NAV_EVENT,
        SITE_ASSISTANT_DRAWER_EVENT,
        CustomEvent: class {
          type: string
          detail: unknown
          constructor(type: string, init?: { detail?: unknown }) {
            this.type = type
            this.detail = init?.detail
          }
        },
        defineProps: () => propsState,
        defineEmits: () => emit,
        useMediaQuery: (query: string) => (query.includes('1199') ? compactMedia : ref(false)),
        useTemplateRef: () => ({ value: null }),
        useRouter: () => ({ currentRoute: ref({ hash: '' }), push: vi.fn() }),
        onMounted: (cb: () => void) => {
          mountedCb = cb
        },
        onBeforeUnmount: (cb: () => void) => {
          unmountCb = cb
        },
        requestAnimationFrame: (cb: () => void) => {
          queuedFrame = cb
          return 1
        },
        cancelAnimationFrame: () => {},
        setTimeout,
        clearTimeout,
        CSS: { escape: (value: string) => value },
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ scrollMarginTop: '96px' }),
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        window: {
          innerWidth: 390,
          get scrollY() {
            return scrollState.scrollY
          },
          scrollTo: vi.fn(),
          dispatchEvent: (event: { type: string; detail: unknown }) => {
            dispatchedEvents.push(event)
          },
          addEventListener: (type: string, cb: (event: unknown) => void) => {
            if (!windowListeners.has(type)) {
              windowListeners.set(type, new Set())
            }
            windowListeners.get(type)!.add(cb)
          },
          removeEventListener: (type: string, cb: (event: unknown) => void) => {
            windowListeners.get(type)?.delete(cb)
          },
        },
        document: {
          getElementById: () => null,
          querySelector: (selector: string) => {
            if (selector === '.site-header') {
              return { getBoundingClientRect: () => ({ height: 72, bottom: 72 }) }
            }
            if (selector === '.blog-toc-mobile.is-visible .mtoc-bar-row') {
              return { getBoundingClientRect: () => ({ height: 44 }) }
            }
            return null
          },
          scrollingElement: {
            get scrollHeight() {
              return scrollState.scrollHeight
            },
            get clientHeight() {
              return scrollState.clientHeight
            },
          },
        },
      },
    ) as {
      mobileOpen: { value: boolean }
      mobileBarVisible: { value: boolean }
      onMobileOpenChange: (open: boolean) => void
      update: () => void
      measureStickyHeaderOffset: () => number
    }

    mountedCb?.()
    queuedFrame?.()
    vm.update()

    // 1. 首屏文章头部阶段：目录条隐藏，吸顶偏移仅含 .site-header（72px）
    expect(vm.mobileBarVisible.value).toBe(false)
    expect(vm.measureStickyHeaderOffset()).toBe(72)

    // 2. 向下滚过文章头部进入正文：目录条吸附显现，吸顶偏移补偿为 72 + 44 = 116px
    scrollState.scrollY = 320
    scrollState.introBottom = 40
    vm.update()
    expect(vm.mobileBarVisible.value).toBe(true)
    expect(vm.measureStickyHeaderOffset()).toBe(116)

    // 3. 展开移动目录时广播事件以互斥关闭顶栏导航菜单；顶栏菜单打开事件亦关闭移动目录
    vm.onMobileOpenChange(true)
    expect(vm.mobileOpen.value).toBe(true)
    expect(dispatchedEvents.at(-1)).toMatchObject({
      type: BLOG_MOBILE_TOC_EVENT,
      detail: { open: true },
    })
    for (const cb of [...(windowListeners.get(SITE_MOBILE_NAV_EVENT) ?? [])]) {
      cb({ detail: { open: true } })
    }
    expect(vm.mobileOpen.value).toBe(false)

    // 4. 展开态滚回文章头部：自动收起下拉浮层并隐藏移动目录条
    vm.onMobileOpenChange(true)
    expect(vm.mobileOpen.value).toBe(true)
    scrollState.scrollY = 40
    scrollState.introBottom = 320
    vm.update()
    expect(vm.mobileBarVisible.value).toBe(false)
    expect(vm.mobileOpen.value).toBe(false)
    expect(vm.measureStickyHeaderOffset()).toBe(72)

    unmountCb?.()
  })
})

describe('移动端目录桌宠过渡延迟跳转与竞态取消', () => {
  it('computeMobileTocNavDelay 仅在浮层展开、桌宠启用、目标可见且非 reduced-motion 且切换章节时延迟', () => {
    expect(
      computeMobileTocNavDelay({
        isOpen: true,
        isPetEnabled: true,
        targetVisibleInList: true,
        prefersReducedMotion: false,
        targetId: 'sec-2',
        currentActiveId: 'sec-1',
      }),
    ).toBe(MOBILE_TOC_PET_NAV_DELAY_MS)

    // 减少动态效果、桌宠禁用、点击当前已激活项或目标被筛选隐藏时直接 0ms
    expect(
      computeMobileTocNavDelay({
        isOpen: true,
        isPetEnabled: true,
        targetVisibleInList: true,
        prefersReducedMotion: true,
        targetId: 'sec-2',
        currentActiveId: 'sec-1',
      }),
    ).toBe(0)
    expect(
      computeMobileTocNavDelay({
        isOpen: true,
        isPetEnabled: false,
        targetVisibleInList: true,
        prefersReducedMotion: false,
        targetId: 'sec-2',
        currentActiveId: 'sec-1',
      }),
    ).toBe(0)
    expect(
      computeMobileTocNavDelay({
        isOpen: true,
        isPetEnabled: true,
        targetVisibleInList: true,
        prefersReducedMotion: false,
        targetId: 'sec-1',
        currentActiveId: 'sec-1',
      }),
    ).toBe(0)
    expect(
      computeMobileTocNavDelay({
        isOpen: true,
        isPetEnabled: true,
        targetVisibleInList: false,
        prefersReducedMotion: false,
        targetId: 'sec-2',
        currentActiveId: 'sec-1',
      }),
    ).toBe(0)
  })

  it('展开目录点击标题与上/下一节先切换预览高亮让桌宠落位再跳转，连续点击与中途关闭绝不产生幽灵跳转', async () => {
    vi.useFakeTimers()
    try {
      const toc = mountMobileTocScript({ open: true, visible: true, selected: 'sec-1' })

      // 1. 点击标题：立即切换预览高亮与当前标题，延迟结束前不提前触发 navigate
      toc.vm.onSelectItem('sec-2')
      expect(toc.vm.pendingTargetId.value).toBe('sec-2')
      expect(toc.vm.activeId.value).toBe('sec-2')
      expect(toc.vm.currentTitle.value).toBe('二、性能实测')
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      // 2. 延迟期间连续点击另一标题：取消前一次待执行跳转，只跳最后一次点击
      vi.advanceTimersByTime(150)
      toc.vm.onSelectItem('sec-1-2')
      expect(toc.vm.activeId.value).toBe('sec-1-2')
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS - 50)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())
      vi.advanceTimersByTime(50)
      expect(toc.emit).toHaveBeenCalledTimes(1)
      expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-1-2')
      expect(toc.vm.pendingTargetId.value).toBeNull()

      // 3. 点击底部「下一节」同样先等待桌宠完成过渡动画再跳转
      toc.emit.mockClear()
      toc.vm.onStepSection(1)
      expect(toc.vm.activeId.value).toBe('sec-1-1')
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS)
      expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-1-1')

      // 4. 延迟期间按 Esc 关闭目录：立即取消待执行跳转，推进时间也不发生幽灵跳转
      toc.emit.mockClear()
      toc.vm.onSelectItem('sec-2-1')
      expect(toc.vm.pendingTargetId.value).toBe('sec-2-1')
      toc.dispatchWindowKeydown({ key: 'Escape', defaultPrevented: false, preventDefault: vi.fn() })
      await nextTick()
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())
      expect(toc.vm.pendingTargetId.value).toBeNull()

      // 5. 延迟期间点击外部或滚回文章头部隐藏目录条：取消待执行跳转并在隐藏时移除内部失焦焦点
      toc.vm.toggleDropdown()
      toc.emit.mockClear()
      toc.vm.onSelectItem('sec-2')
      toc.dispatchDocPointerDown(toc.outsideNode)
      await nextTick()
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      toc.vm.toggleDropdown()
      toc.setActiveElement(toc.insideNode)
      toc.emit.mockClear()
      toc.vm.onSelectItem('sec-2')
      toc.propsState.visible = false
      await nextTick()
      expect(toc.propsState.open).toBe(false)
      expect(toc.insideBlur).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      toc.unmount()

      // 6. reduced-motion 或桌宠禁用时直接 0ms 跳转，不空等
      const reducedToc = mountMobileTocScript({
        open: true,
        visible: true,
        selected: 'sec-1',
        reducedMotion: true,
      })
      reducedToc.vm.onSelectItem('sec-2')
      expect(reducedToc.emit).toHaveBeenCalledWith('navigate', 'sec-2')
      reducedToc.unmount()

      const noPetToc = mountMobileTocScript({
        open: true,
        visible: true,
        selected: 'sec-1',
        petSrc: '',
      })
      noPetToc.vm.onSelectItem('sec-2')
      expect(noPetToc.emit).toHaveBeenCalledWith('navigate', 'sec-2')
      noPetToc.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('High 2 回归：380ms 延迟期间路由 hash 变更/清空或浏览器历史导航立即取消待执行跳转，不覆盖历史恢复', async () => {
    vi.useFakeTimers()
    try {
      const toc = mountMobileTocScript({
        open: true,
        visible: true,
        selected: 'sec-1',
        routeState: '/blog/demo#sec-1',
      })

      // 1. 点击另一节进入 380ms 桌宠过渡，在延迟内模拟浏览器后退清空 hash（'/blog/demo#sec-1' -> '/blog/demo'）
      toc.vm.onSelectItem('sec-2')
      expect(toc.vm.pendingTargetId.value).toBe('sec-2')
      vi.advanceTimersByTime(150)
      toc.propsState.routeState = '/blog/demo'
      await nextTick()
      expect(toc.vm.pendingTargetId.value).toBeNull()
      expect(toc.vm.activeId.value).toBe('sec-1')
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      // 2. 延迟内切换至其它 hash（历史前进/站内锚点）同样立即取消待执行跳转
      toc.vm.onSelectItem('sec-2-1')
      expect(toc.vm.pendingTargetId.value).toBe('sec-2-1')
      vi.advanceTimersByTime(120)
      toc.propsState.routeState = '/blog/demo#sec-1-2'
      await nextTick()
      expect(toc.vm.pendingTargetId.value).toBeNull()
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      // 3. popstate / hashchange / blog:heading-navigation 外部导航事件亦立即取消待执行 timer
      for (const eventName of ['popstate', 'hashchange', 'blog:heading-navigation']) {
        toc.vm.onSelectItem('sec-2')
        expect(toc.vm.pendingTargetId.value).toBe('sec-2')
        vi.advanceTimersByTime(100)
        toc.dispatchWindowEvent(eventName, {})
        expect(toc.vm.pendingTargetId.value).toBeNull()
        vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
        expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())
      }

      toc.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('Medium 1 回归：快速双击同一未激活标题保留原 timer 不提前打断桌宠跳跃，点回正文当前选中项则立即响应', () => {
    vi.useFakeTimers()
    try {
      const toc = mountMobileTocScript({ open: true, visible: true, selected: 'sec-1' })

      // 1. 第一次点击未激活标题 sec-2：进入 380ms 预览过渡，committedActiveId 仍保持正文实际选中项 sec-1
      toc.vm.onSelectItem('sec-2')
      expect(toc.vm.committedActiveId.value).toBe('sec-1')
      expect(toc.vm.pendingTargetId.value).toBe('sec-2')
      expect(toc.vm.activeId.value).toBe('sec-2')
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      // 2. 在 120ms 时再次点击同一待跳转标题 sec-2（双击）：绝不走 0ms 提前结束动画，也不断开原 timer
      vi.advanceTimersByTime(120)
      toc.vm.onSelectItem('sec-2')
      expect(toc.vm.pendingTargetId.value).toBe('sec-2')
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())

      // 3. 推进至 379ms 仍未提前触发，满 380ms 时原 timer 按时触发唯一一次 navigate('sec-2')
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS - 121)
      expect(toc.emit).not.toHaveBeenCalledWith('navigate', expect.anything())
      vi.advanceTimersByTime(1)
      expect(toc.emit).toHaveBeenCalledTimes(1)
      expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-2')
      expect(toc.vm.pendingTargetId.value).toBeNull()

      // 4. 点击未激活项 sec-2 后，在延迟内点回正文当前实际所在章节 sec-1：按 props.selected 判定为当前项立即 0ms 跳转
      toc.emit.mockClear()
      toc.vm.onSelectItem('sec-2')
      vi.advanceTimersByTime(100)
      toc.vm.onSelectItem('sec-1')
      expect(toc.vm.pendingTargetId.value).toBeNull()
      expect(toc.emit).toHaveBeenCalledTimes(1)
      expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-1')
      vi.advanceTimersByTime(MOBILE_TOC_PET_NAV_DELAY_MS * 2)
      expect(toc.emit).toHaveBeenCalledTimes(1)

      toc.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('High 1 与 Medium 2 回归：短文阈值不可达兜底、首帧 DOM 提交重算与入场 transform 稳定测量', () => {
  it('High 1：shouldShowMobileTocBar 在短文不可达阈值、触底与零滚动余量时显露目录条，长文首屏保持隐藏', () => {
    // 1. 长文（maxScroll=1600 >= needed=308）：首屏及文章头部区域严格保持隐藏，滚过头部后才显现
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 0,
        anchorTop: 72,
        introBottom: 380,
        bodyTop: 412,
        maxScroll: 1600,
      }),
    ).toBe(false)
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 160,
        anchorTop: 72,
        introBottom: 220,
        bodyTop: 252,
        maxScroll: 1600,
      }),
    ).toBe(false)
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 308,
        anchorTop: 72,
        introBottom: 72,
        bodyTop: 104,
        maxScroll: 1600,
      }),
    ).toBe(true)

    // 2. 零滚动余量短文（maxScroll=0，整篇正文完全落在较高视口内不可滚动）：立即显现移动目录条
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 0,
        anchorTop: 72,
        introBottom: 380,
        bodyTop: 412,
        maxScroll: 0,
      }),
    ).toBe(true)

    // 3. 仅可轻微滚动但阈值不可达短文（maxScroll=120 < needed=308）：顶部、滚动中与触底均保留目录/查找/唯一进度指示
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 0,
        anchorTop: 72,
        introBottom: 380,
        bodyTop: 412,
        maxScroll: 120,
      }),
    ).toBe(true)
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 120,
        anchorTop: 72,
        introBottom: 260,
        bodyTop: 292,
        maxScroll: 120,
      }),
    ).toBe(true)

    // 4. 临界可达短文（maxScroll=308 === needed=308）：首屏保持隐藏，滚至触底容差内（scrollOffset=306）立即显现
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 0,
        anchorTop: 72,
        introBottom: 380,
        bodyTop: 412,
        maxScroll: 308,
      }),
    ).toBe(false)
    expect(
      shouldShowMobileTocBar({
        scrollOffset: 306,
        anchorTop: 72,
        introBottom: 74,
        bodyTop: 106,
        maxScroll: 308,
      }),
    ).toBe(true)
  })

  it('High 1 + Medium 2：单次滚过阈值停住后在 DOM 提交首帧自动补齐章节 44px 偏移并同步已打开查找面板，短文零滚动余量同样自动显现', async () => {
    const scrollState = {
      scrollY: 0,
      scrollHeight: 2400,
      clientHeight: 844,
      introBottom: 360,
    }
    // 模拟真实 Vue 渲染：只有当 mobileBarVisible 提交到 DOM 后，.blog-toc-mobile.is-visible 才可被查询
    let domHasVisibleBar = false
    const barElement = new MockHtmlElement({
      offsetHeight: 44,
      transform: 'matrix(1, 0, 0, 1, 0, -44)',
      rect: { top: 28, bottom: 72, width: 390, height: 44 },
    })
    const search = mountDocumentSearchScript({
      innerWidth: 390,
      innerHeight: 844,
      headerBottom: 72,
      mobileAnchor: () => (domHasVisibleBar ? barElement : null),
    })

    // 预先在首屏打开查找面板：此时移动目录条尚未出现，查找面板停在顶栏下方 80px
    await search.vm.open(false)
    expect(search.vm.panelStyle.value?.top).toBe('80px')

    const introNode = { getBoundingClientRect: () => ({ bottom: scrollState.introBottom }) }
    const headingTops = new Map<string, number>([
      ['sec-1', 400],
      ['sec-2', 450],
    ])
    const makeHeading = (id: string) => ({
      id,
      getBoundingClientRect: () => ({ top: headingTops.get(id)! - scrollState.scrollY }),
      closest: () => null,
    })
    const headings = new Map([
      ['sec-1', makeHeading('sec-1')],
      ['sec-2', makeHeading('sec-2')],
    ])
    const rootNode = {
      getBoundingClientRect: () => ({ top: scrollState.introBottom + 32 }),
      closest: (selector: string) =>
        selector === 'article' ? { querySelector: () => introNode } : null,
      querySelector: (selector: string) => headings.get(selector.replace(/^#/, '')) ?? null,
      parentElement: null,
    }
    const routeRef = ref({ fullPath: '/blog/demo#sec-1', path: '/blog/demo', hash: '#sec-1' })
    const emit = vi.fn((event: string) => {
      if (event === 'mobileBarVisibilityChange') {
        search.vm.syncMobileAnchorTop()
      }
    })
    const propsState = reactive({
      items: [
        { id: 'sec-1', depth: 2, text: '第一章' },
        { id: 'sec-2', depth: 2, text: '第二章' },
      ],
      root: rootNode,
      scrollRoot: undefined,
      contentReady: true,
      searchOpen: true,
    })
    let queuedFrame: (() => void) | undefined
    let mountedCb: (() => void) | undefined
    let unmountCb: (() => void) | undefined

    const vm = runInNewContext(
      blogTocScript +
        '\n;({ activeHeadingId, mobileBarVisible, mobileRouteState, update, measureStickyHeaderOffset })',
      {
        ref,
        computed,
        watch,
        nextTick,
        countTocDescendants,
        visibleToc,
        shouldShowMobileTocBar,
        computeReadingProgress,
        BLOG_MOBILE_TOC_EVENT,
        SITE_MOBILE_NAV_EVENT,
        SITE_ASSISTANT_DRAWER_EVENT,
        defineProps: () => propsState,
        defineEmits: () => emit,
        useMediaQuery: () => ref(true),
        useTemplateRef: () => ({ value: null }),
        useRouter: () => ({ currentRoute: routeRef, push: vi.fn() }),
        onMounted: (cb: () => void) => {
          mountedCb = cb
        },
        onBeforeUnmount: (cb: () => void) => {
          unmountCb = cb
        },
        requestAnimationFrame: (cb: () => void) => {
          queuedFrame = cb
          return 1
        },
        cancelAnimationFrame: () => {
          queuedFrame = undefined
        },
        setTimeout,
        clearTimeout,
        CSS: { escape: (value: string) => value },
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ scrollMarginTop: '96px' }),
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        window: {
          innerWidth: 390,
          get scrollY() {
            return scrollState.scrollY
          },
          scrollTo: vi.fn(),
          dispatchEvent: vi.fn(),
          addEventListener: () => {},
          removeEventListener: () => {},
        },
        document: {
          getElementById: (id: string) => headings.get(id) ?? null,
          querySelector: (selector: string) => {
            if (selector === '.site-header') {
              return { getBoundingClientRect: () => ({ height: 72, bottom: 72 }) }
            }
            if (selector.includes('.blog-toc-mobile.is-visible')) {
              return domHasVisibleBar ? barElement : null
            }
            return null
          },
          scrollingElement: {
            get scrollHeight() {
              return scrollState.scrollHeight
            },
            get clientHeight() {
              return scrollState.clientHeight
            },
          },
        },
      },
    ) as {
      activeHeadingId: { value: string }
      mobileBarVisible: { value: boolean }
      mobileRouteState: { value: string }
      update: () => void
      measureStickyHeaderOffset: () => number
    }

    // 同步模拟 Vue 在 pre-flush 渲染阶段把 :class="{ 'is-visible': mobileBarVisible }" 写入 DOM
    watch(
      () => vm.mobileBarVisible.value,
      (visible) => {
        domHasVisibleBar = visible
      },
      { flush: 'pre' },
    )

    mountedCb?.()
    await nextTick()
    queuedFrame?.()
    expect(vm.mobileBarVisible.value).toBe(false)
    expect(vm.activeHeadingId.value).toBe('')

    // 单次滚动跨过文章头部阈值后停住（不再触发第二次 scroll）
    // scrollY=320 时：旧偏移 72+36 -> boundary=428（错停 sec-1@400）；含目录条 116+36 -> boundary=472（正确命中 sec-2@450）
    scrollState.scrollY = 320
    scrollState.introBottom = 40
    vm.update()
    // 同步帧内 DOM 尚未刷新，mobileBarVisible 已置 true，此时尚未拿到目录条高度（暂落 sec-1）
    expect(vm.mobileBarVisible.value).toBe(true)
    expect(vm.activeHeadingId.value).toBe('sec-1')

    // Vue 刷新 DOM 后（nextTick），无需第二次滚动事件，post-flush 自动重算偏移并同步查找面板到最终落位 116px
    await nextTick()
    expect(vm.measureStickyHeaderOffset()).toBe(116)
    expect(vm.activeHeadingId.value).toBe('sec-2')
    expect(emit).toHaveBeenCalledWith('mobileBarVisibilityChange', true)
    expect(search.vm.panelStyle.value?.top).toBe('116px')

    // 路由后退清空 hash 时，mobileRouteState 同步变化供 BlogTocMobile 立即取消待执行 timer
    const beforeRouteState = vm.mobileRouteState.value
    routeRef.value = { fullPath: '/blog/demo', path: '/blog/demo', hash: '' }
    await nextTick()
    expect(vm.mobileRouteState.value).not.toBe(beforeRouteState)

    // 切换为零滚动余量短文回到顶部（scrollY=0, scrollHeight=760 <= clientHeight=844）：目录条保持显现不丢失入口
    scrollState.scrollY = 0
    scrollState.scrollHeight = 760
    scrollState.introBottom = 360
    vm.update()
    await nextTick()
    expect(vm.mobileBarVisible.value).toBe(true)

    unmountCb?.()
    search.unmount()
  })

  it('Medium 2：入场 translateY 动画期间（matrix / matrix3d），DocumentSearch 与 BlogTocMobile 均按最终落位底边稳定定位', async () => {
    expect(parseTransformTranslateY('none')).toBe(0)
    expect(parseTransformTranslateY('matrix(1, 0, 0, 1, 0, -44)')).toBe(-44)
    expect(
      parseTransformTranslateY('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -22, 0, 1)'),
    ).toBe(-22)

    // 1. DocumentSearch：锚点处于入场 translateY(-44px) 首帧时，rect.bottom=72，但还原后最终底边为 116px
    const animatingBar = new MockHtmlElement({
      offsetHeight: 44,
      transform: 'matrix(1, 0, 0, 1, 0, -44)',
      rect: { top: 28, bottom: 72, width: 390, height: 44 },
    })
    const search = mountDocumentSearchScript({
      innerWidth: 390,
      innerHeight: 844,
      headerBottom: 72,
      mobileAnchor: () => animatingBar,
    })
    await search.vm.open(false)
    expect(search.vm.panelStyle.value?.top).toBe('116px')

    // 拖拽上移下限同样受最终落位 116px 保护，不覆盖正在滑入的目录条
    search.vm.placePanel(0, 80)
    expect(search.vm.panelPosition.value?.y).toBe(116)

    // 动画中段 matrix3d(-22px) 时依然稳定为 116px
    animatingBar.style.transform = 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -22, 0, 1)'
    animatingBar.setRect({ top: 50, bottom: 94 })
    search.vm.syncMobileAnchorTop()
    expect(search.vm.panelStyle.value?.y).toBeUndefined()
    expect(search.vm.panelPosition.value?.y).toBe(116)
    search.unmount()

    // 2. BlogTocMobile：目录条入场位移期间打开浮层，dropdownMaxHeight 按最终落位底边 116px 计算而非失真的 72px
    const toc = mountMobileTocScript({
      open: false,
      viewportHeight: 320,
      barBottom: 72,
      barTransform: 'matrix(1, 0, 0, 1, 0, -44)',
      assistantLauncherTop: 256,
    })
    toc.vm.toggleDropdown()
    await nextTick()
    await nextTick()
    expect(toc.vm.dropdownMaxHeight.value).toBe('128px')
    toc.unmount()
  })
})
