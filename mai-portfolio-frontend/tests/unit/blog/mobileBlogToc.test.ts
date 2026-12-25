import { existsSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import type { TocLink } from 'comark/plugins/toc'
import {
  DEFAULT_TOC_PET_URL,
  MOBILE_TOC_ITEM_BASE_PADDING,
  MOBILE_TOC_RAIL_BASE_X,
  MOBILE_TOC_RAIL_STEP_X,
  MOBILE_TOC_RING_CIRCUMFERENCE,
  MOBILE_TOC_RING_RADIUS,
  buildMobileTocEntries,
  buildSteppedRailPath,
  computeMobileRailState,
  computeMobileTocRing,
  computePetPosition,
  normalizeTocPetUrl,
  type SteppedRailPoint,
} from '../../../app/utils/blog/mobileToc'
import { countTocDescendants, visibleToc } from '../../../app/utils/blog/chapters'
import { computeReadingProgress } from '../../../app/utils/blog/readingProgress'

const mobileTocSource = readFileSync(
  new URL('../../../app/components/blog/BlogTocMobile.vue', import.meta.url),
  'utf8',
)
const mobileTocDescriptor = parse(mobileTocSource).descriptor
const mobileTocScript = transpileModule(
  mobileTocDescriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
    .replaceAll('import.meta.client', 'true'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

const blogTocSource = readFileSync(
  new URL('../../../app/components/blog/BlogToc.vue', import.meta.url),
  'utf8',
)
const blogTocDescriptor = parse(blogTocSource).descriptor
const blogTocScript = transpileModule(
  blogTocDescriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
    .replaceAll('import.meta.client', 'true'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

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

function mountMobileTocScript({
  petSrc,
  configPetUrl = DEFAULT_TOC_PET_URL,
  open = false,
  selected = 'sec-1',
  readingProgress = 0,
  searchOpen = false,
  contentCollapsedIds = new Set<string>(),
}: {
  petSrc?: string
  configPetUrl?: string
  open?: boolean
  selected?: string
  readingProgress?: number
  searchOpen?: boolean
  contentCollapsedIds?: Set<string>
} = {}) {
  const propsState = reactive({
    items: SAMPLE_TREE,
    selected,
    minimumDepth: 2,
    contentCollapsedIds,
    readingProgress,
    open,
    searchOpen,
    searchDisabled: false,
    petSrc,
  })
  const emit = vi.fn((event: string, value?: unknown) => {
    if (event === 'update:open' && typeof value === 'boolean') {
      propsState.open = value
    }
  })
  const triggerFocus = vi.fn()
  const windowListeners = new Map<string, Set<(event: unknown) => void>>()
  const docListeners = new Map<string, Set<(event: unknown) => void>>()
  const wrapNode = {
    contains: (node: unknown) => node === insideNode,
    querySelector: () => ({ getBoundingClientRect: () => ({ bottom: 116 }) }),
  }
  const insideNode = {}
  const outsideNode = {}
  let mountedCb: (() => void) | undefined
  let unmountCb: (() => void) | undefined

  const vm = runInNewContext(
    mobileTocScript +
      '\n;({ ring, currentTitle, filteredEntries, isPetEnabled, resolvedPetUrl, petVisible, toggleDropdown, closeAndRestoreFocus, onSearchClick, onSelectItem, onStepSection, onScrollTop, onPetError, onPetLoad, filterQuery })',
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
      computeMobileRailState,
      computeMobileTocRing,
      computePetPosition,
      normalizeTocPetUrl,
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
      setTimeout,
      clearTimeout,
      Node: Object,
      getComputedStyle: () => ({ display: 'block' }),
      window: {
        innerHeight: 844,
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
    currentTitle: { value: string }
    filteredEntries: { value: ReturnType<typeof buildMobileTocEntries> }
    isPetEnabled: { value: boolean }
    resolvedPetUrl: { value: string }
    petVisible: { value: boolean }
    filterQuery: { value: string }
    toggleDropdown: () => void
    closeAndRestoreFocus: () => void
    onSearchClick: () => void
    onSelectItem: (id: string) => void
    onStepSection: (delta: -1 | 1) => void
    onScrollTop: () => void
    onPetError: () => void
    onPetLoad: () => void
  }

  mountedCb?.()
  return {
    vm,
    propsState,
    emit,
    triggerFocus,
    insideNode,
    outsideNode,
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

  it('在 H2/H3/H4 层级切换时生成严格 45° 斜角折线并正确切分已读与激活轨道', () => {
    const points: SteppedRailPoint[] = [
      { id: 'sec-1', x: 8, yTop: 4, yMid: 16, yBot: 28 },
      { id: 'sec-1-1', x: 20, yTop: 36, yMid: 48, yBot: 60 },
      { id: 'sec-1-1-1', x: 32, yTop: 68, yMid: 80, yBot: 92 },
      { id: 'sec-2', x: 8, yTop: 100, yMid: 112, yBot: 124 },
    ]
    const state = computeMobileRailState(points, 'sec-1-1-1')
    // 路径全程严格单调向下无回折，且每段缩进/回退严格满足 45° 斜角（|Δy| === |Δx|）
    expect(state.trackPath).toBe(
      'M 8 4.0 L 8 26.0 L 20 38.0 L 20 58.0 L 32 70.0 L 32 87.0 L 8 111.0 L 8 124.0',
    )
    // 已读路径仅覆盖至当前激活节点，不包含后续未读章节
    expect(state.readPath).toBe('M 8 4.0 L 8 26.0 L 20 38.0 L 20 58.0 L 32 70.0 L 32 92.0')
    expect(state.activePath).toBe('M 32 68.0 L 32 92.0')
    expect(state.dot).toEqual({ x: 32, y: 80 })

    // 跨四级骤缩（dx=48 超出单行高度）时自动钳制在安全纵坐标范围内，不越界不回折
    const deepJump = buildSteppedRailPath([
      { id: 'h6', x: 56, yTop: 4, yMid: 16, yBot: 28 },
      { id: 'h2', x: 8, yTop: 36, yMid: 48, yBot: 60 },
    ])
    expect(deepJump).toBe('M 56 4.0 L 56 6.0 L 8 48.0 L 8 60.0')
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

describe('BlogTocMobile 交互、互斥关闭、焦点恢复与桌宠降级', () => {
  it('支持展开/收起、Esc 与遮罩关闭恢复焦点、外部点击关闭以及与篇内查找互斥', async () => {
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

    // 上一节 / 下一节 / 点击条目 / 回顶事件联动
    toc.vm.onStepSection(-1)
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-1-1-1')
    toc.vm.onStepSection(1)
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-2')
    toc.vm.onSelectItem('sec-2-1')
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'sec-2-1')
    toc.vm.onScrollTop()
    expect(toc.emit).toHaveBeenCalledWith('scrollTop')

    toc.unmount()
  })

  it('桌宠静态资源默认启用，加载失败或地址为空时静默隐藏', () => {
    const defaultPet = mountMobileTocScript()
    expect(defaultPet.vm.resolvedPetUrl.value).toBe('/images/toc-pet.svg')
    expect(defaultPet.vm.isPetEnabled.value).toBe(true)

    // 模拟图片加载失败（404 / 网络断开）后静默隐藏，不显示破图
    defaultPet.vm.onPetError()
    expect(defaultPet.vm.isPetEnabled.value).toBe(false)
    expect(defaultPet.vm.petVisible.value).toBe(false)
    defaultPet.unmount()

    // 显式置空地址时从初始即隐藏桌宠槽位
    const emptyPet = mountMobileTocScript({ petSrc: '' })
    expect(emptyPet.vm.resolvedPetUrl.value).toBe('')
    expect(emptyPet.vm.isPetEnabled.value).toBe(false)
    emptyPet.unmount()
  })
})

describe('BlogToc 与搜索互斥、阅读进度同步及模板/样式红线回归', () => {
  it('BlogToc 展开移动目录时通知关闭搜索，搜索打开时自动收起移动目录并同步阅读进度', async () => {
    const emit = vi.fn()
    const propsState = reactive({
      items: SAMPLE_TREE,
      root: null,
      scrollRoot: undefined,
      contentReady: true,
      searchOpen: false,
    })
    let queuedFrame: (() => void) | undefined
    let mountedCb: (() => void) | undefined
    let unmountCb: (() => void) | undefined
    const scrollState = { scrollY: 600, scrollHeight: 2000, clientHeight: 800 }

    const vm = runInNewContext(
      blogTocScript + '\n;({ mobileOpen, readingProgress, onMobileOpenChange, update })',
      {
        ref,
        computed,
        watch,
        nextTick,
        countTocDescendants,
        visibleToc,
        computeReadingProgress,
        defineProps: () => propsState,
        defineEmits: () => emit,
        useMediaQuery: () => ref(true),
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
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ scrollMarginTop: '96px' }),
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        window: {
          get scrollY() {
            return scrollState.scrollY
          },
          scrollTo: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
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

    propsState.searchOpen = true
    await nextTick()
    expect(vm.mobileOpen.value).toBe(false)
    unmountCb?.()
  })

  it('严格满足产品红线：替换旧 USlideover、无 # / 问 AI 按钮、无边框激活项、静态像素桌宠带灵动动效且桌面端 >= 1200px 不回归', () => {
    const rendererSource = readFileSync(
      new URL('../../../app/components/blog/BlogRenderer.vue', import.meta.url),
      'utf8',
    )
    const readingCss = readFileSync(
      new URL('../../../app/assets/css/blog-reading.css', import.meta.url),
      'utf8',
    )
    const petSvgPath = new URL('../../../public/images/toc-pet.svg', import.meta.url)

    // 1. 替换旧 USlideover，保留桌面端 BlogTocTree 不变
    expect(blogTocSource).not.toContain('USlideover')
    expect(blogTocSource).toContain('<BlogTocMobile')
    expect(blogTocSource).toContain('<nav aria-label="文章目录" class="blog-toc-desktop">')
    expect(blogTocSource).toContain('<BlogTocTree')

    // 2. 移动端目录浮层严禁出现 # 复制锚点按钮、问 AI 按钮与激活项方框/边框
    expect(mobileTocSource).not.toContain('问 AI')
    expect(mobileTocSource).not.toContain('复制锚点')
    expect(mobileTocSource).toMatch(
      /\.mtoc-item\s*\{[\s\S]*?background:\s*transparent;[\s\S]*?border:\s*0;/,
    )

    // 3. BlogRenderer 接管搜索与目录互斥，且 < 1200px 隐藏重复悬浮搜索触发器，桌面端 >= 1200px 样式完整保留
    expect(rendererSource).toContain('@toggle-search="toggleDocumentSearch"')
    expect(rendererSource).toContain('@close-search="closeDocumentSearch"')
    expect(readingCss).toMatch(
      /@media\s*\(max-width:\s*1199px\)[\s\S]*?\.blog-reading-layout\s*>\s*\.blog-renderer\s*>\s*\.blog-reading-find\s*\{\s*display:\s*none;\s*\}/,
    )
    expect(readingCss).toMatch(
      /@media\s*\(min-width:\s*1200px\)[\s\S]*?grid-template-columns:\s*var\(--blog-toc-width,\s*18rem\)/,
    )
    expect(readingCss).toMatch(
      /@media\s*\(min-width:\s*1200px\)[\s\S]*?\.blog-reading-layout\.blog-reading-toc-right/,
    )

    // 4. 静态像素桌宠资源存在、严格像素网格并内建灵动动画与 reduced-motion 降级
    expect(existsSync(petSvgPath)).toBe(true)
    const petSvg = readFileSync(petSvgPath, 'utf8')
    expect(petSvg).toContain('shape-rendering="crispEdges"')
    expect(petSvg).toContain('@keyframes')
    expect(petSvg).toContain('@media (prefers-reduced-motion: reduce)')
  })
})
