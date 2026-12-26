import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import { BLOG_MOBILE_TOC_EVENT, SITE_MOBILE_NAV_EVENT } from '../../../app/constants/navigation'
import { countTocDescendants, visibleToc } from '../../../app/utils/blog/chapters'
import { shouldShowMobileTocBar } from '../../../app/utils/blog/mobileToc'
import { computeReadingProgress } from '../../../app/utils/blog/readingProgress'
import { SITE_ASSISTANT_DRAWER_EVENT } from '../../../app/utils/site/assistantHistory'

const tocDescriptor = parse(
  readFileSync(new URL('../../../app/components/blog/BlogToc.vue', import.meta.url), 'utf8'),
).descriptor
const tocScript = transpileModule(
  tocDescriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
    .replaceAll('import.meta.client', 'true'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

function mountBlogToc({
  scrollHeight = 802,
  clientHeight = 800,
  scrollY = 0,
  reducedMotion = false,
  withScrollRoot = false,
} = {}) {
  const windowListeners = new Map<string, Set<() => void>>()
  let queuedFrame: (() => void) | undefined
  let resizeCallback: (() => void) | undefined
  const scrollIntoView = vi.fn()
  const windowScrollTo = vi.fn()
  const rootScrollTo = vi.fn()

  const state = { scrollY, scrollHeight, clientHeight }
  const h1 = {
    id: 'sec-1',
    getBoundingClientRect: () => ({ top: 100 - state.scrollY }),
    closest: () => null,
    scrollIntoView,
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    animate: vi.fn(() => ({ cancel: vi.fn(), onfinish: null })),
  }
  const h2 = {
    id: 'sec-2',
    getBoundingClientRect: () => ({ top: 500 - state.scrollY }),
    closest: () => null,
    scrollIntoView,
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    animate: vi.fn(() => ({ cancel: vi.fn(), onfinish: null })),
  }
  const headings = new Map([
    ['sec-1', h1],
    ['sec-2', h2],
  ])
  const scrollRoot = withScrollRoot
    ? {
        get scrollTop() {
          return state.scrollY
        },
        get scrollHeight() {
          return state.scrollHeight
        },
        get clientHeight() {
          return state.clientHeight
        },
        getBoundingClientRect: () => ({ top: 0 }),
        scrollTo: rootScrollTo,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }
    : undefined

  let mountedCb: (() => void) | undefined
  let unmountCb: (() => void) | undefined

  const emitMock = vi.fn()
  const propsState = reactive({
    items: [
      { id: 'sec-1', depth: 2, text: '第一章' },
      { id: 'sec-2', depth: 2, text: '第二章' },
    ],
    root: null,
    scrollRoot,
    contentReady: true,
    searchOpen: false,
  })

  const vm = runInNewContext(
    tocScript +
      '\n;({ activeHeadingId, selected, readingProgress, mobileOpen, onMobileOpenChange, descendantCounts, toggleToc, navigate, update, invalidatePositions })',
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
      defineEmits: () => emitMock,
      useMediaQuery: () => ref(false),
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
      cancelAnimationFrame: () => {
        queuedFrame = undefined
      },
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
      matchMedia: () => ({ matches: reducedMotion }),
      getComputedStyle: () => ({ scrollMarginTop: '96px' }),
      ResizeObserver: class {
        constructor(cb: () => void) {
          resizeCallback = cb
        }
        observe() {}
        disconnect() {}
      },
      window: {
        get scrollY() {
          return state.scrollY
        },
        scrollTo: windowScrollTo,
        addEventListener: (type: string, cb: () => void) => {
          if (!windowListeners.has(type)) {
            windowListeners.set(type, new Set())
          }
          windowListeners.get(type)!.add(cb)
        },
        removeEventListener: (type: string, cb: () => void) => {
          windowListeners.get(type)?.delete(cb)
        },
      },
      document: {
        getElementById: (id: string) => headings.get(id) ?? null,
        querySelector: () => null,
        scrollingElement: {
          get scrollHeight() {
            return state.scrollHeight
          },
          get clientHeight() {
            return state.clientHeight
          },
        },
      },
    },
  ) as {
    activeHeadingId: { value: string }
    readingProgress: { value: number }
    mobileOpen: { value: boolean }
    onMobileOpenChange: (open: boolean) => void
    navigate: (id: string) => Promise<void>
    update: () => void
    invalidatePositions: () => void
  }

  mountedCb?.()
  const flush = () => {
    const cb = queuedFrame
    queuedFrame = undefined
    cb?.()
  }
  const emitWindow = (type: string) => {
    for (const cb of [...(windowListeners.get(type) ?? [])]) {
      cb()
    }
  }

  return {
    vm,
    state,
    propsState,
    emitMock,
    flush,
    emitWindow,
    triggerResize: () => resizeCallback?.(),
    scrollIntoView,
    windowScrollTo,
    rootScrollTo,
    unmount: () => unmountCb?.(),
  }
}

describe('BlogToc 目录后代计数与折叠祖先回退', () => {
  it('准确统计多级目录分支后代总数，并在当前高亮章节被折叠时回退高亮可见祖先', () => {
    const tree = [
      {
        id: 'sec-root',
        depth: 1,
        text: '总览',
        children: [
          {
            id: 'sec-1',
            depth: 2,
            text: '一、基本概念',
            children: [
              { id: 'sec-1-1', depth: 3, text: '常考考点' },
              { id: 'sec-1-2', depth: 3, text: '基本术语' },
            ],
          },
          { id: 'sec-2', depth: 2, text: '二、复杂度分析' },
        ],
      },
    ]
    const counts = countTocDescendants(tree)
    expect(counts.get('sec-root')).toBe(4)
    expect(counts.get('sec-1')).toBe(2)
    expect(counts.get('sec-1-1')).toBe(0)
    expect(counts.get('sec-2')).toBe(0)

    // 折叠 sec-1 后，其子项不再出现在可见目录中，仅保留分支行本身供祖先回退高亮。
    const visibleAfterFold = visibleToc(tree, new Set(), new Set(['sec-1'])).map((item) => item.id)
    expect(visibleAfterFold).toEqual(['sec-root', 'sec-1', 'sec-2'])
  })
})

describe('BlogToc 触底高亮与平滑定位回归', () => {
  it('仅溢出 1-2px 的短文在 scrollTop === 0 时不高亮末章，正向滚到底后高亮末章', async () => {
    const toc = mountBlogToc({ scrollHeight: 802, clientHeight: 800, scrollY: 0 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    toc.flush()
    expect(toc.vm.activeHeadingId.value).toBe('sec-1')

    toc.state.scrollY = 2
    toc.vm.update()
    expect(toc.vm.activeHeadingId.value).toBe('sec-2')
    toc.unmount()
  })

  it('公开阅读页平滑滚动期间不以 instant 校正中断，scrollend 结束后再按需补正', async () => {
    const toc = mountBlogToc({ scrollHeight: 2400, clientHeight: 800, scrollY: 0 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    toc.flush()

    await toc.vm.navigate('sec-2')
    expect(toc.scrollIntoView).toHaveBeenCalledWith({
      block: 'start',
      inline: 'nearest',
      behavior: 'smooth',
    })

    // 平滑定位尚未结束时发生尺寸变化，不能用 instant 粗暴打断动画。
    toc.triggerResize()
    toc.flush()
    expect(toc.windowScrollTo).not.toHaveBeenCalled()

    // 平滑定位结束后，若此前有待校正的尺寸失效，才执行一次 instant 位置补正。
    toc.emitWindow('scrollend')
    toc.flush()
    expect(toc.windowScrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ behavior: 'instant' }),
    )
    toc.unmount()
  })

  it('长距离平滑滚动超过 800ms 且持续触发 scroll 时不提前打断，滚动停止后再执行延迟补正', async () => {
    vi.useFakeTimers()
    try {
      const toc = mountBlogToc({ scrollHeight: 4000, clientHeight: 800, scrollY: 0 })
      await vi.advanceTimersByTimeAsync(0)
      toc.flush()

      await toc.vm.navigate('sec-2')
      expect(toc.scrollIntoView).toHaveBeenCalledWith({
        block: 'start',
        inline: 'nearest',
        behavior: 'smooth',
      })

      // 模拟平滑滚动持续 1200ms（每 100ms 产生一次 scroll 事件），期间发生尺寸变化也不得触发 instant 补正。
      toc.triggerResize()
      toc.flush()
      for (let elapsed = 100; elapsed <= 1200; elapsed += 100) {
        vi.advanceTimersByTime(100)
        toc.emitWindow('scroll')
        toc.flush()
        expect(toc.windowScrollTo).not.toHaveBeenCalled()
      }

      // 滚动彻底停止超过空闲阈值（180ms）后，才释放保护并执行一次延迟 instant 补正。
      vi.advanceTimersByTime(200)
      toc.flush()
      expect(toc.windowScrollTo).toHaveBeenCalledTimes(1)
      expect(toc.windowScrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ behavior: 'instant' }),
      )
      toc.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('编辑器内部滚动与 reduced-motion 保持 instant 定位', async () => {
    const editorToc = mountBlogToc({ withScrollRoot: true, scrollHeight: 2400, clientHeight: 800 })
    await nextTick()
    editorToc.flush()
    await editorToc.vm.navigate('sec-2')
    expect(editorToc.rootScrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ behavior: 'instant' }),
    )
    editorToc.unmount()

    const reducedToc = mountBlogToc({ reducedMotion: true, scrollHeight: 2400, clientHeight: 800 })
    await nextTick()
    reducedToc.flush()
    await reducedToc.vm.navigate('sec-2')
    expect(reducedToc.scrollIntoView).toHaveBeenCalledWith({
      block: 'start',
      inline: 'nearest',
      behavior: 'instant',
    })
    reducedToc.unmount()
  })
})
