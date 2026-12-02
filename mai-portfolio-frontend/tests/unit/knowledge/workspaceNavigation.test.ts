import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, transpileModule } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { nextTick, reactive, ref, watch } from 'vue'
import {
  computeWorkspaceActiveSection,
  isListScrollTargetClamped,
  KNOWLEDGE_WORKSPACE_SECTIONS,
  resolveWorkspaceHashSection,
  shouldScrollWorkspaceHashOnChange,
  shouldScrollWorkspaceHashOnMount,
} from '../../../app/utils/knowledge/workspaceNavigation'
import { SCROLL_SNAPSHOT_KEY } from '../../../app/utils/site/scrollPosition'

function mountConfirmActionScript(initial: { resetKey: string; action: () => Promise<boolean> }) {
  const sfc = readFileSync(
    new URL('../../../app/components/ui/ConfirmAction.vue', import.meta.url),
    'utf8',
  )
  const scriptSource = sfc.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
  const js = transpileModule(scriptSource, {
    compilerOptions: { module: ModuleKind.CommonJS },
  }).outputText

  const props = reactive({
    label: '删除',
    title: '删除文章？',
    description: '确认删除',
    pending: false,
    disabled: false,
    destructive: true,
    disabledReason: '',
    icon: undefined as string | undefined,
    resetKey: initial.resetKey,
    action: initial.action,
  })
  let exposed: {
    open: { value: boolean }
    error: { value: string }
    close: () => void
    confirm: () => Promise<void>
  } = null!

  runInNewContext(js, {
    exports: {},
    require: (id: string) => {
      if (id === 'vue') {
        return { ref, watch }
      }
      throw new Error(`Unexpected require: ${id}`)
    },
    withDefaults: (defined: unknown) => defined,
    defineProps: () => props,
    defineExpose: (value: typeof exposed) => {
      exposed = value
    },
  })

  return { props, exposed }
}

function mountWorkspaceScript(options: {
  hash?: string
  historyState?: unknown
  navigationType?: string
  savedSnapshot?: { path: string; top: number; left: number } | null
  innerHeight?: number
  scrollHeight?: number
  listTopAt?: (scrollY: number) => number
}) {
  const sfc = readFileSync(
    new URL('../../../app/components/admin/AdminKnowledgeWorkspace.vue', import.meta.url),
    'utf8',
  )
  const scriptSource = sfc.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
  const js = transpileModule(scriptSource, {
    compilerOptions: { module: ModuleKind.CommonJS },
  }).outputText

  const route = reactive({ hash: options.hash ?? '' })
  const innerHeight = options.innerHeight ?? 1400
  const scrollHeight = options.scrollHeight ?? 1520
  const listTopAt = options.listTopAt ?? ((scrollY: number) => 1300 - scrollY)
  const maxScrollTop = Math.max(0, scrollHeight - innerHeight)
  const listeners = new Map<string, Set<() => void>>()
  let rafQueue: (() => void)[] = []

  const overviewHeading = { focus: vi.fn() }
  const listHeading = { focus: vi.fn() }
  const overviewEl = {
    scrollIntoView: vi.fn(() => {
      win.scrollY = 0
    }),
    getBoundingClientRect: () => ({ top: -win.scrollY }),
    querySelector: (selector: string) =>
      selector === '[data-section-heading]' ? overviewHeading : null,
  }
  const listEl = {
    scrollIntoView: vi.fn(() => {
      const targetTop = Math.max(0, win.scrollY + listTopAt(win.scrollY) - 145)
      win.scrollY = Math.min(maxScrollTop, targetTop)
    }),
    getBoundingClientRect: () => ({ top: listTopAt(win.scrollY) }),
    querySelector: (selector: string) =>
      selector === '[data-section-heading]' ? listHeading : null,
  }
  const stickyEl = {
    getBoundingClientRect: () => ({ height: 56 }),
  }

  const storage = new Map<string, string>()
  if (options.savedSnapshot) {
    storage.set(SCROLL_SNAPSHOT_KEY, JSON.stringify(options.savedSnapshot))
  }

  const win = {
    scrollY: 0,
    innerHeight,
    location: {
      pathname: '/admin/knowledge',
      search: '',
      hash: options.hash ?? '',
    },
    history: {
      state: options.historyState ?? { scroll: null },
    },
    performance: {
      getEntriesByType: () => (options.navigationType ? [{ type: options.navigationType }] : []),
    },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (callback: () => void) => {
      rafQueue.push(callback)
      return rafQueue.length
    },
    cancelAnimationFrame: () => {},
    addEventListener: (event: string, fn: () => void) => {
      if (!listeners.has(event)) {
        listeners.set(event, new Set())
      }
      listeners.get(event)!.add(fn)
    },
    removeEventListener: (event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn)
    },
  }

  const doc = {
    documentElement: { scrollHeight },
  }

  let mountedHook: (() => void) | undefined
  let unmountedHook: (() => void) | undefined
  const refreshAll = vi.fn().mockResolvedValue(undefined)
  const emit = vi.fn()
  let exposed: {
    activeSection: { value: 'overview' | 'list' }
    scrollToSection: (
      section: 'overview' | 'list',
      opts?: { focusHeading?: boolean; instant?: boolean },
    ) => void
  } = null!

  const navigateExport = runInNewContext(js + '\n;({ navigateToSection })', {
    exports: {},
    window: win,
    document: doc,
    setTimeout,
    clearTimeout,
    getComputedStyle: () => ({
      getPropertyValue: () => '73px',
      scrollMarginTop: '145px',
    }),
    require: (id: string) => {
      if (id === 'vue') {
        return {
          nextTick,
          ref,
          watch,
          onMounted: (fn: () => void) => {
            mountedHook = fn
          },
          onBeforeUnmount: (fn: () => void) => {
            unmountedHook = fn
          },
          useTemplateRef: (name: string) => {
            if (name === 'overviewSection') {
              return { value: overviewEl }
            }
            if (name === 'listSection') {
              return { value: listEl }
            }
            if (name === 'stickyBar') {
              return { value: stickyEl }
            }
            return { value: null }
          },
        }
      }
      if (id === '#app') {
        return { useRoute: () => route }
      }
      if (id === '../../composables/useAdminKnowledge') {
        return {
          useAdminKnowledge: () => ({
            dashboard: ref(null),
            overviewPending: ref(false),
            overviewError: ref(''),
            vectorRefreshing: ref(false),
            vectorError: ref(''),
            failedCleanupsPage: ref(null),
            failedCleanupsPending: ref(false),
            failedCleanupsError: ref(''),
            retryingCleanupIds: ref([]),
            documentsPage: ref(null),
            listPending: ref(false),
            listError: ref(''),
            pageSize: ref(10),
            keyword: ref(''),
            publishStatusFilter: ref('ALL'),
            visibilityFilter: ref('ALL'),
            indexStatusFilter: ref('ALL'),
            updatingVisibilityIds: ref([]),
            retryingDocumentIds: ref([]),
            mutatingBlogIds: ref([]),
            syncPending: ref(null),
            lastSyncResult: ref(null),
            loadOverview: vi.fn(),
            refreshVectorSpace: vi.fn(),
            loadFailedCleanups: vi.fn(),
            loadDocuments: vi.fn(),
            refreshAll,
            search: vi.fn(),
            clearFilters: vi.fn(),
            changeSize: vi.fn(),
            updateVisibility: vi.fn(),
            retryDocument: vi.fn(),
            retryFailedCleanup: vi.fn(),
            runReconcile: vi.fn(),
            runBackfill: vi.fn(),
            transitionBlog: vi.fn(),
            removeBlog: vi.fn(),
            dismissSyncResult: vi.fn(),
          }),
        }
      }
      if (id === '../../utils/knowledge/workspaceNavigation') {
        return {
          computeWorkspaceActiveSection,
          isListScrollTargetClamped,
          KNOWLEDGE_WORKSPACE_SECTIONS,
          resolveWorkspaceHashSection,
          shouldScrollWorkspaceHashOnChange,
          shouldScrollWorkspaceHashOnMount,
        }
      }
      if (id === '../../utils/site/scrollPosition') {
        return { SCROLL_SNAPSHOT_KEY }
      }
      throw new Error(`Unexpected require: ${id}`)
    },
    defineEmits: () => emit,
    defineExpose: (value: typeof exposed) => {
      exposed = value
    },
  }) as { navigateToSection: (section: 'overview' | 'list') => void }

  function flushRaf() {
    const batch = rafQueue
    rafQueue = []
    for (const callback of batch) {
      callback()
    }
  }

  function dispatch(event: string) {
    for (const fn of listeners.get(event) ?? []) {
      fn()
    }
  }

  mountedHook?.()

  return {
    route,
    win,
    overviewEl,
    listEl,
    overviewHeading,
    listHeading,
    exposed,
    navigateToSection: navigateExport.navigateToSection,
    flushRaf,
    dispatch,
    unmount: () => unmountedHook?.(),
  }
}

describe('确认弹层行身份与修订保护', () => {
  it('行身份或 revision 变化时自动关闭已打开的确认弹层并清空陈旧错误', async () => {
    let rejectStale!: (error: Error) => void
    const action = vi.fn(
      () =>
        new Promise<boolean>((_, reject) => {
          rejectStale = reject
        }),
    )
    const { props, exposed } = mountConfirmActionScript({
      resetKey: '101:12:4',
      action,
    })

    // 1. 打开弹层并制造一次错误状态
    exposed.open.value = true
    exposed.error.value = '旧错误提示'

    // 2. 列表刷新导致同槽位 revision 变更（或换绑到另一篇文档）：立即关闭弹层并清理错误
    props.resetKey = '101:12:5'
    expect(exposed.open.value).toBe(false)
    expect(exposed.error.value).toBe('')

    // 3. 打开新修订并点击确认期间，行换绑到另一篇文章；迟到的旧失败不得写入新文章的错误区
    exposed.open.value = true
    const pendingConfirm = exposed.confirm()
    props.resetKey = '202:19:1'
    expect(exposed.open.value).toBe(false)

    rejectStale(new Error('旧文章删除失败'))
    await pendingConfirm
    expect(exposed.error.value).toBe('')
  })
})

describe('知识与索引工作台滚动高亮、锚点导航与焦点管理', () => {
  it('高视口下短列表滚动到底部时保持文档索引列表高亮，不回落到总览', () => {
    // 视口 1400px，总高 1520px（最大可滚 120px）；滚到底部后列表 top 仍在 1180px（> 80% 视口高度且远低于激活线）
    const activeAtBottom = computeWorkspaceActiveSection({
      listTop: 1180,
      stickyOffset: 129,
      scrollY: 120,
      innerHeight: 1400,
      scrollHeight: 1520,
    })
    expect(activeAtBottom).toBe('list')

    // 向上滚回顶部后自然切回总览
    const activeAtTop = computeWorkspaceActiveSection({
      listTop: 1300,
      stickyOffset: 129,
      scrollY: 0,
      innerHeight: 1400,
      scrollHeight: 1520,
    })
    expect(activeAtTop).toBe('overview')
  })

  it('整页无需滚动的高视口下默认高亮总览，点击跳转列表受 maxScrollTop 约束时保持列表激活', () => {
    expect(isListScrollTargetClamped(900, 145, 0, 1600, 1500)).toBe(true)

    expect(
      computeWorkspaceActiveSection({
        listTop: 900,
        stickyOffset: 129,
        scrollY: 0,
        innerHeight: 1600,
        scrollHeight: 1500,
        clampedSection: null,
      }),
    ).toBe('overview')

    expect(
      computeWorkspaceActiveSection({
        listTop: 900,
        stickyOffset: 129,
        scrollY: 0,
        innerHeight: 1600,
        scrollHeight: 1500,
        clampedSection: 'list',
      }),
    ).toBe('list')
  })

  it('区分站内返回 #knowledge-list、普通刷新与浏览器前进后退的哈希滚动策略', () => {
    expect(resolveWorkspaceHashSection('#knowledge-list')).toBe('list')
    expect(resolveWorkspaceHashSection('#knowledge-overview')).toBe('overview')
    expect(resolveWorkspaceHashSection('#unknown')).toBeNull()
    expect(resolveWorkspaceHashSection('#%E0%A4%A')).toBeNull()

    // 1. 从 BlogEditor 返回 /admin/knowledge#knowledge-list（无历史 scroll）-> 自动滚到列表
    expect(
      shouldScrollWorkspaceHashOnMount({
        hash: '#knowledge-list',
        currentPath: '/admin/knowledge#knowledge-list',
        historyState: { scroll: null },
        navigationType: 'navigate',
        savedSnapshotRaw: null,
        initialLoadHandled: false,
      }),
    ).toBe(true)

    // 2. 普通刷新（reload 且存在 scrollPosition.ts 同路径快照）-> 尊重恢复位置，不强制拉回列表
    expect(
      shouldScrollWorkspaceHashOnMount({
        hash: '#knowledge-list',
        currentPath: '/admin/knowledge#knowledge-list',
        historyState: { scroll: null },
        navigationType: 'reload',
        savedSnapshotRaw: JSON.stringify({
          path: '/admin/knowledge#knowledge-list',
          top: 0,
          left: 0,
        }),
        initialLoadHandled: false,
      }),
    ).toBe(false)

    // 3. 同一标签页先前刷新过，随后去编辑页再点击“返回文章列表” -> 正常滚到列表
    expect(
      shouldScrollWorkspaceHashOnMount({
        hash: '#knowledge-list',
        currentPath: '/admin/knowledge#knowledge-list',
        historyState: { scroll: null },
        navigationType: 'reload',
        savedSnapshotRaw: JSON.stringify({
          path: '/admin/knowledge#knowledge-list',
          top: 0,
          left: 0,
        }),
        initialLoadHandled: true,
      }),
    ).toBe(true)

    // 4. 浏览器前进/后退带有 history.state.scroll -> 保留浏览器/路由恢复位置
    expect(
      shouldScrollWorkspaceHashOnMount({
        hash: '#knowledge-list',
        currentPath: '/admin/knowledge#knowledge-list',
        historyState: { scroll: { left: 0, top: 80 } },
        navigationType: 'navigate',
        savedSnapshotRaw: null,
        initialLoadHandled: true,
      }),
    ).toBe(false)

    expect(shouldScrollWorkspaceHashOnChange('#knowledge-list', { scroll: null })).toBe(true)
    expect(
      shouldScrollWorkspaceHashOnChange('#knowledge-list', { scroll: { left: 0, top: 80 } }),
    ).toBe(false)
  })

  it('激活页内导航后将焦点以 preventScroll 移至目标分区标题，且高视口短列表滚底后不回落', async () => {
    const workspace = mountWorkspaceScript({
      innerHeight: 1400,
      scrollHeight: 1520,
      listTopAt: (scrollY) => 1300 - scrollY,
    })

    expect(workspace.exposed.activeSection.value).toBe('overview')

    // 点击/回车激活「文档索引列表」：滚动到列表并将焦点移至列表标题（preventScroll: true）
    workspace.navigateToSection('list')
    expect(workspace.listEl.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
    })
    expect(workspace.listHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(workspace.exposed.activeSection.value).toBe('list')

    // 滚动触底结束并刷新同步：仍保持列表高亮，不回落到总览
    workspace.dispatch('scrollend')
    workspace.flushRaf()
    expect(workspace.exposed.activeSection.value).toBe('list')

    // 点击「索引总览」：回到顶部并聚焦总览标题
    workspace.navigateToSection('overview')
    expect(workspace.overviewHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(workspace.exposed.activeSection.value).toBe('overview')

    workspace.unmount()
  })

  it('带 #knowledge-list 站内返回挂载后自动定位并高亮文档索引列表，普通刷新带快照时不被强行覆盖', async () => {
    const fromEditor = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
    })
    await nextTick()
    expect(fromEditor.exposed.activeSection.value).toBe('list')
    expect(fromEditor.listEl.scrollIntoView).toHaveBeenCalled()
    expect(fromEditor.listHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    fromEditor.unmount()

    const reloadedAtTop = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'reload',
      savedSnapshot: { path: '/admin/knowledge#knowledge-list', top: 0, left: 0 },
    })
    await nextTick()
    expect(reloadedAtTop.listEl.scrollIntoView).not.toHaveBeenCalled()
    expect(reloadedAtTop.exposed.activeSection.value).toBe('overview')
    reloadedAtTop.unmount()
  })
})
