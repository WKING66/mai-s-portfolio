import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { createRenderer, defineComponent, h, nextTick, reactive, ref, watch } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import type { KnowledgeDocumentIndex } from '../../../app/api/knowledgeAdmin'
import { ADMIN_PATHS } from '../../../app/constants/admin'
import { blogDeletionBlocker } from '../../../app/utils/blog/lifecycle'
import {
  claimWorkspaceInitialLoadHandled,
  computeWorkspaceActiveSection,
  isListScrollTargetClamped,
  KNOWLEDGE_WORKSPACE_SECTIONS,
  resolveWorkspaceHashSection,
  shouldScrollWorkspaceHashOnChange,
  shouldScrollWorkspaceHashOnMount,
} from '../../../app/utils/knowledge/workspaceNavigation'
import { SCROLL_SNAPSHOT_KEY } from '../../../app/utils/site/scrollPosition'

function compileSfcComponent(
  relativePath: string,
  id: string,
  extraRequires: Record<string, unknown> = {},
) {
  const sfc = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const { descriptor } = parse(sfc)
  const compiled = compileScript(descriptor, { id, inlineTemplate: true })
  const js = transpileModule(compiled.content, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  }).outputText

  const mod: { exports: { default?: Vue.Component } } = { exports: {} }
  runInNewContext(js, {
    exports: mod.exports,
    module: mod,
    require: (moduleId: string) => {
      if (moduleId === 'vue') {
        return Vue
      }
      if (moduleId in extraRequires) {
        return extraRequires[moduleId]
      }
      throw new Error(`Unexpected require: ${moduleId}`)
    },
  })
  return mod.exports.default!
}

interface HeadlessNode {
  type: string
  text?: string
  parent: HeadlessNode | null
  children: HeadlessNode[]
}

function createHeadlessNode(type: string, text?: string): HeadlessNode {
  return { type, text, parent: null, children: [] }
}

function createHeadlessRenderer() {
  return createRenderer<HeadlessNode, HeadlessNode>({
    patchProp() {},
    insert(child, parent, anchor) {
      if (child.parent) {
        const prevIndex = child.parent.children.indexOf(child)
        if (prevIndex >= 0) {
          child.parent.children.splice(prevIndex, 1)
        }
      }
      child.parent = parent
      const anchorIndex = anchor ? parent.children.indexOf(anchor) : -1
      if (anchorIndex >= 0) {
        parent.children.splice(anchorIndex, 0, child)
      } else {
        parent.children.push(child)
      }
    },
    remove(child) {
      if (!child.parent) {
        return
      }
      const index = child.parent.children.indexOf(child)
      if (index >= 0) {
        child.parent.children.splice(index, 1)
      }
      child.parent = null
    },
    createElement: (type) => createHeadlessNode(type),
    createText: (text) => createHeadlessNode('#text', text),
    createComment: (text) => createHeadlessNode('#comment', text),
    setText(node, text) {
      node.text = text
    },
    setElementText(node, text) {
      node.children = []
      node.text = text
    },
    parentNode: (node) => node.parent,
    nextSibling(node) {
      if (!node.parent) {
        return null
      }
      const index = node.parent.children.indexOf(node)
      return index >= 0 ? (node.parent.children[index + 1] ?? null) : null
    },
  })
}

function mountConfirmAction(initial: { resetKey: string; action: () => Promise<boolean> }) {
  const ConfirmAction = compileSfcComponent(
    '../../../app/components/ui/ConfirmAction.vue',
    'confirm-action-test',
  )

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

  const renderedButtons = new Map<string, { disabled: boolean; onClick?: () => unknown }>()
  const confirmRef = ref<{
    open: boolean
    error: string
    close: () => void
    confirm: () => Promise<void>
  } | null>(null)

  const { createApp } = createHeadlessRenderer()
  const app = createApp(
    defineComponent({
      setup() {
        return () => h(ConfirmAction, { ...props, ref: confirmRef })
      },
    }),
  )

  // 始终渲染 #content，模拟关闭弹层后 100ms 退场动画期间内容仍在 DOM 中。
  app.component(
    'UPopover',
    defineComponent({
      name: 'UPopover',
      inheritAttrs: false,
      props: { open: Boolean, dismissible: Boolean },
      emits: ['update:open'],
      setup(_popoverProps, { slots }) {
        return () => h('div', [slots.default?.(), slots.content?.()])
      },
    }),
  )
  app.component(
    'UButton',
    defineComponent({
      name: 'UButton',
      props: { disabled: Boolean, loading: Boolean },
      setup(btnProps, { attrs, slots }) {
        return () => {
          const text = (slots.default?.() ?? [])
            .map((vnode) => (typeof vnode.children === 'string' ? vnode.children : ''))
            .join('')
            .trim()
          const key = text || String(attrs['aria-label'] ?? '')
          renderedButtons.set(key, {
            disabled: Boolean(btnProps.disabled),
            onClick:
              typeof attrs.onClick === 'function' ? (attrs.onClick as () => unknown) : undefined,
          })
          return h('button', { disabled: btnProps.disabled })
        }
      },
    }),
  )
  app.component(
    'UAlert',
    defineComponent({
      name: 'UAlert',
      setup() {
        return () => h('div')
      },
    }),
  )

  app.mount(createHeadlessNode('root'))

  return {
    props,
    get exposed() {
      return confirmRef.value!
    },
    renderedButtons,
    unmount: () => app.unmount(),
  }
}

function mountKnowledgeActions(initial: {
  doc: KnowledgeDocumentIndex
  transitionBlog: (
    doc: KnowledgeDocumentIndex,
    action: 'publish' | 'restore' | 'unpublish',
  ) => Promise<boolean>
  removeBlog: (doc: KnowledgeDocumentIndex) => Promise<boolean>
}) {
  const AdminKnowledgeActions = compileSfcComponent(
    '../../../app/components/admin/AdminKnowledgeActions.vue',
    'admin-knowledge-actions-test',
    {
      '../../constants/admin': { ADMIN_PATHS },
      '../../utils/blog/lifecycle': { blogDeletionBlocker },
    },
  )

  const props = reactive({
    doc: initial.doc,
    pending: false,
    retrying: false,
    transitionBlog: initial.transitionBlog,
    removeBlog: initial.removeBlog,
  })

  const confirmActions = new Map<
    string,
    { resetKey?: string | number; action: () => Promise<boolean> }
  >()

  const { createApp } = createHeadlessRenderer()
  const app = createApp(
    defineComponent({
      setup() {
        return () => h(AdminKnowledgeActions, props)
      },
    }),
  )

  app.component(
    'UButton',
    defineComponent({
      name: 'UButton',
      setup() {
        return () => h('button')
      },
    }),
  )
  app.component(
    'UiConfirmAction',
    defineComponent({
      name: 'UiConfirmAction',
      props: {
        label: { type: String, required: true },
        resetKey: [String, Number],
        action: { type: Function, required: true },
      },
      setup(actionProps) {
        return () => {
          confirmActions.set(actionProps.label, {
            resetKey: actionProps.resetKey,
            action: actionProps.action as () => Promise<boolean>,
          })
          return h('div')
        }
      },
    }),
  )

  app.mount(createHeadlessNode('root'))

  return {
    props,
    confirmActions,
    unmount: () => app.unmount(),
  }
}

interface MockWorkspaceWindow {
  scrollY: number
  innerHeight: number
  location: { pathname: string; search: string; hash: string }
  history: { state: unknown }
  performance: { getEntriesByType: () => { type: string }[] }
  sessionStorage: { getItem: (key: string) => string | null }
  matchMedia: () => { matches: boolean }
  requestAnimationFrame: (callback: () => void) => number
  cancelAnimationFrame: () => void
  addEventListener: (event: string, fn: (event?: unknown) => void) => void
  removeEventListener: (event: string, fn: (event?: unknown) => void) => void
}

function createMockWorkspaceWindow(options: {
  hash?: string
  historyState?: unknown
  navigationType?: string
  savedSnapshot?: { path: string; top: number; left: number } | null
  innerHeight?: number
}) {
  const listeners = new Map<string, Set<(event?: unknown) => void>>()
  let rafQueue: (() => void)[] = []
  const storage = new Map<string, string>()
  if (options.savedSnapshot) {
    storage.set(SCROLL_SNAPSHOT_KEY, JSON.stringify(options.savedSnapshot))
  }

  const win: MockWorkspaceWindow = {
    scrollY: 0,
    innerHeight: options.innerHeight ?? 1400,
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
    addEventListener: (event: string, fn: (event?: unknown) => void) => {
      if (!listeners.has(event)) {
        listeners.set(event, new Set())
      }
      listeners.get(event)!.add(fn)
    },
    removeEventListener: (event: string, fn: (event?: unknown) => void) => {
      listeners.get(event)?.delete(fn)
    },
  }

  return {
    win,
    flushRaf() {
      const batch = rafQueue
      rafQueue = []
      for (const callback of batch) {
        callback()
      }
    },
    dispatch(event: string, payload?: unknown) {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload)
      }
    },
  }
}

function mountWorkspaceScript(options: {
  hash?: string
  historyState?: unknown
  navigationType?: string
  savedSnapshot?: { path: string; top: number; left: number } | null
  innerHeight?: number
  scrollHeight?: number
  listTopAt?: (scrollY: number) => number
  refreshAllPromise?: Promise<void>
  sharedWindow?: ReturnType<typeof createMockWorkspaceWindow>
}) {
  const sfc = readFileSync(
    new URL('../../../app/components/admin/AdminKnowledgeWorkspace.vue', import.meta.url),
    'utf8',
  )
  const scriptSource = sfc.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
  const js = transpileModule(scriptSource, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  }).outputText

  const route = reactive({ hash: options.hash ?? '' })
  const innerHeight = options.innerHeight ?? 1400
  const scrollHeight = options.scrollHeight ?? 1520
  const listTopAt = options.listTopAt ?? ((scrollY: number) => 1300 - scrollY)
  const doc = {
    documentElement: { scrollHeight },
  }

  const windowEnv =
    options.sharedWindow ??
    createMockWorkspaceWindow({
      hash: options.hash,
      historyState: options.historyState,
      navigationType: options.navigationType,
      savedSnapshot: options.savedSnapshot,
      innerHeight,
    })
  const { win, flushRaf, dispatch } = windowEnv
  if (options.hash !== undefined) {
    win.location.hash = options.hash
  }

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
      const maxScrollTop = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight)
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

  let mountedHook: (() => void) | undefined
  let unmountedHook: (() => void) | undefined
  const refreshAll = vi.fn(() => options.refreshAllPromise ?? Promise.resolve())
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
          claimWorkspaceInitialLoadHandled,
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

  mountedHook?.()

  return {
    route,
    win,
    doc,
    windowEnv,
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
    const mounted = mountConfirmAction({
      resetKey: '101:12:4',
      action,
    })

    // 1. 打开弹层并制造一次错误状态
    mounted.exposed.open = true
    mounted.exposed.error = '旧错误提示'
    await nextTick()

    // 2. 列表刷新导致同槽位 revision 变更（或换绑到另一篇文档）：立即关闭弹层并清理错误
    mounted.props.resetKey = '101:12:5'
    await nextTick()
    expect(mounted.exposed.open).toBe(false)
    expect(mounted.exposed.error).toBe('')

    // 3. 打开新修订并点击确认期间，行换绑到另一篇文章；迟到的旧失败不得写入新文章的错误区
    mounted.exposed.open = true
    await nextTick()
    const pendingConfirm = mounted.exposed.confirm()
    mounted.props.resetKey = '202:19:1'
    await nextTick()
    expect(mounted.exposed.open).toBe(false)

    rejectStale(new Error('旧文章删除失败'))
    await pendingConfirm
    expect(mounted.exposed.error).toBe('')
    mounted.unmount()
  })

  it('resetKey 关闭弹层后的退场动画期间确认按钮立即禁用，点击或调用 confirm 均不执行新回调', async () => {
    const oldAction = vi.fn().mockResolvedValue(true)
    const newAction = vi.fn().mockResolvedValue(true)
    const mounted = mountConfirmAction({
      resetKey: '101:12:4',
      action: oldAction,
    })

    // 打开弹层后确认按钮可用
    mounted.exposed.open = true
    await nextTick()
    expect(mounted.renderedButtons.get('确认删除')?.disabled).toBe(false)

    // 模拟列表刷新导致修订变更并绑定新回调：弹层关闭，退场期间 DOM 仍挂载
    mounted.props.action = newAction
    mounted.props.resetKey = '101:12:5'
    await nextTick()
    expect(mounted.exposed.open).toBe(false)

    // 退场期间确认按钮必须处于禁用态
    const confirmButton = mounted.renderedButtons.get('确认删除')
    expect(confirmButton?.disabled).toBe(true)

    // 即使在退场期间强制触发按钮点击回调或直接调用 confirm()，均不得执行新旧回调
    await confirmButton?.onClick?.()
    await mounted.exposed.confirm()
    expect(oldAction).not.toHaveBeenCalled()
    expect(newAction).not.toHaveBeenCalled()
    mounted.unmount()
  })

  it('行操作组为每个确认回调绑定目标身份与修订快照，行漂移后陈旧回调不会误操作新修订', async () => {
    const transitionBlog = vi.fn().mockResolvedValue(true)
    const removeBlog = vi.fn().mockResolvedValue(true)
    const initialDoc: KnowledgeDocumentIndex = {
      id: 101,
      blogId: 12,
      title: '初始版本',
      summary: '摘要',
      status: 'OFFLINE',
      revision: 4,
      slug: 'initial-doc',
      hasDraft: true,
      hasPublished: true,
      visibilityLevel: 'L1',
      aiIndexEnabled: true,
      indexBuildMode: 'IMMEDIATE',
      indexStatus: 'SYNCED',
      failureReason: null,
      updatedAt: '2026-12-01T10:00:00Z',
    }

    const mounted = mountKnowledgeActions({
      doc: initialDoc,
      transitionBlog,
      removeBlog,
    })

    const stalePublish = mounted.confirmActions.get('发布草稿')!.action
    const staleRemove = mounted.confirmActions.get('删除')!.action

    // 列表刷新带来同一行的新修订
    mounted.props.doc = { ...initialDoc, revision: 5 }
    await nextTick()

    expect(mounted.confirmActions.get('删除')!.resetKey).toBe('101:12:5')
    expect(await stalePublish()).toBe(false)
    expect(await staleRemove()).toBe(false)
    expect(transitionBlog).not.toHaveBeenCalled()
    expect(removeBlog).not.toHaveBeenCalled()

    // 重新确认最新修订的操作正常放行并携带修订 5
    const freshPublish = mounted.confirmActions.get('发布草稿')!.action
    expect(await freshPublish()).toBe(true)
    expect(transitionBlog).toHaveBeenCalledWith(
      expect.objectContaining({ id: 101, revision: 5 }),
      'publish',
    )
    mounted.unmount()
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

  it('带 #knowledge-list 刷新保留快照后，同窗重挂载（模拟进编辑器再返回）仍正确定位列表并聚焦标题', async () => {
    const sharedWindow = createMockWorkspaceWindow({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'reload',
      savedSnapshot: { path: '/admin/knowledge#knowledge-list', top: 0, left: 0 },
      innerHeight: 1400,
    })

    // 1. 首屏刷新带同路径快照：尊重既有恢复位置，不主动抢滚
    const initialMount = mountWorkspaceScript({
      hash: '#knowledge-list',
      sharedWindow,
    })
    await nextTick()
    expect(initialMount.listEl.scrollIntoView).not.toHaveBeenCalled()
    expect(initialMount.listHeading.focus).not.toHaveBeenCalled()
    expect(initialMount.exposed.activeSection.value).toBe('overview')
    initialMount.unmount()

    // 2. 同一窗口进入编辑器后再返回 /admin/knowledge#knowledge-list（navigationType 与快照仍在）：
    // 模块级 initialLoadHandledWindows 持久生效，必须正常定位列表并聚焦标题
    const returnedMount = mountWorkspaceScript({
      hash: '#knowledge-list',
      sharedWindow,
    })
    await nextTick()
    expect(returnedMount.listEl.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'auto',
      block: 'start',
    })
    expect(returnedMount.listHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(returnedMount.exposed.activeSection.value).toBe('list')
    returnedMount.unmount()
  })

  it('从编辑器返回 #knowledge-list 慢响应期间用户拖动滚动条或键盘滚动时，取消二次回拉且保留用户位置', async () => {
    const flushAsync = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }

    // 场景 A：用户拖动滚动条（仅触发 scroll，不触发 wheel/touch/keydown）
    let resolveSlowRefreshA!: () => void
    const slowRefreshA = new Promise<void>((resolve) => {
      resolveSlowRefreshA = resolve
    })
    const scrollbarCase = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      innerHeight: 800,
      scrollHeight: 2000,
      listTopAt: (scrollY) => 1100 - scrollY,
      refreshAllPromise: slowRefreshA,
    })

    // 首轮 nextTick 定位到列表（scrollY 移至 955）
    await nextTick()
    expect(scrollbarCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollbarCase.win.scrollY).toBe(955)

    // 浏览器异步补发的程序滚动事件（位于目标坐标 955）不应误判为用户滚动
    scrollbarCase.dispatch('scroll')
    // 随后用户拖动滚动条回到顶部（scrollY = 0）并触发 scroll
    scrollbarCase.win.scrollY = 0
    scrollbarCase.dispatch('scroll')
    scrollbarCase.flushRaf()
    expect(scrollbarCase.exposed.activeSection.value).toBe('overview')

    // 慢响应返回并撑高总览区域：绝不可把用户拉回列表
    scrollbarCase.doc.documentElement.scrollHeight = 2600
    resolveSlowRefreshA()
    await slowRefreshA
    await flushAsync()
    scrollbarCase.flushRaf()

    expect(scrollbarCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollbarCase.win.scrollY).toBe(0)
    expect(scrollbarCase.exposed.activeSection.value).toBe('overview')
    scrollbarCase.unmount()

    // 场景 B：慢响应期间用户按 PageUp / Home 滚动（输入框内按键不误取消）
    let resolveSlowRefreshB!: () => void
    const slowRefreshB = new Promise<void>((resolve) => {
      resolveSlowRefreshB = resolve
    })
    const keyboardCase = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      innerHeight: 800,
      scrollHeight: 2000,
      listTopAt: (scrollY) => 1100 - scrollY,
      refreshAllPromise: slowRefreshB,
    })

    await nextTick()
    expect(keyboardCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)

    // 输入框内的空格不取消待定位；非输入区按 PageUp 立即取消待定位
    keyboardCase.dispatch('keydown', { key: ' ', target: { tagName: 'INPUT' } })
    keyboardCase.dispatch('keydown', { key: 'PageUp', target: { tagName: 'H2' } })
    keyboardCase.win.scrollY = 120
    keyboardCase.dispatch('scroll')
    keyboardCase.flushRaf()

    resolveSlowRefreshB()
    await slowRefreshB
    await flushAsync()

    expect(keyboardCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(keyboardCase.win.scrollY).toBe(120)
    keyboardCase.unmount()

    // 场景 C：用户未主动滚动，仅触发了程序滚动自身的 scroll/scrollend；慢响应返回后正常执行二次校准
    let resolveSlowRefreshC!: () => void
    const slowRefreshC = new Promise<void>((resolve) => {
      resolveSlowRefreshC = resolve
    })
    let overviewGrowth = 0
    const undisturbedCase = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      innerHeight: 800,
      scrollHeight: 2000,
      listTopAt: (scrollY) => 1100 + overviewGrowth - scrollY,
      refreshAllPromise: slowRefreshC,
    })

    await nextTick()
    expect(undisturbedCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(undisturbedCase.win.scrollY).toBe(955)

    // 程序滚动自身产生的 scroll/scrollend 及输入框内按键不会取消二次定位
    undisturbedCase.dispatch('scroll')
    undisturbedCase.dispatch('scrollend')
    undisturbedCase.dispatch('keydown', { key: ' ', target: { tagName: 'INPUT' } })

    // 慢接口加载完后总览增高 300px，工作台应执行二次校准但不重复抢焦点
    overviewGrowth = 300
    undisturbedCase.doc.documentElement.scrollHeight = 2300
    resolveSlowRefreshC()
    await slowRefreshC
    await flushAsync()

    expect(undisturbedCase.listEl.scrollIntoView).toHaveBeenCalledTimes(2)
    expect(undisturbedCase.win.scrollY).toBe(1255)
    expect(undisturbedCase.listHeading.focus).toHaveBeenCalledTimes(1)
    undisturbedCase.unmount()

    // 场景 D：首次定位后用户改变滚动位置（如拖动滚动条或按 Ctrl+Home），但 scroll 事件尚未派发前接口先返回
    let resolveSlowRefreshD!: () => void
    const slowRefreshD = new Promise<void>((resolve) => {
      resolveSlowRefreshD = resolve
    })
    let overviewGrowthD = 0
    const preEventDriftCase = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      innerHeight: 800,
      scrollHeight: 2000,
      listTopAt: (scrollY) => 1100 + overviewGrowthD - scrollY,
      refreshAllPromise: slowRefreshD,
    })

    await nextTick()
    expect(preEventDriftCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(preEventDriftCase.win.scrollY).toBe(955)

    // 仅修改 win.scrollY，不派发 scroll / wheel / keydown 事件，随后接口先返回
    preEventDriftCase.win.scrollY = 600
    overviewGrowthD = 300
    preEventDriftCase.doc.documentElement.scrollHeight = 2300
    resolveSlowRefreshD()
    await slowRefreshD
    await flushAsync()
    preEventDriftCase.flushRaf()

    expect(preEventDriftCase.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(preEventDriftCase.win.scrollY).toBe(600)
    preEventDriftCase.unmount()
  })
})
