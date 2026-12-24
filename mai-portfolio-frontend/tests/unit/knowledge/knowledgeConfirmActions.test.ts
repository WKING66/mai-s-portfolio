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
  claimKnowledgeListInitialLoadHandled,
  isKnowledgeListHash,
  shouldAlignKnowledgeListOnHashChange,
  shouldAlignKnowledgeListOnMount,
} from '../../../app/utils/knowledge/listHashAlignment'
import {
  formatKnowledgeTimestamp,
  KNOWLEDGE_DOCUMENT_STATUS_META,
  KNOWLEDGE_FAILURE_REASON_LABELS,
  KNOWLEDGE_INDEX_STATUS_FILTERS,
  KNOWLEDGE_INDEX_STATUS_META,
  KNOWLEDGE_PUBLISH_STATUS_FILTERS,
  KNOWLEDGE_VISIBILITY_FILTERS,
  KNOWLEDGE_VISIBILITY_OPTIONS,
} from '../../../app/utils/knowledge/presentation'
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
  props: Record<string, unknown>
  parent: HeadlessNode | null
  children: HeadlessNode[]
}

function createHeadlessNode(type: string, text?: string): HeadlessNode {
  return { type, text, props: {}, parent: null, children: [] }
}

function createHeadlessRenderer() {
  return createRenderer<HeadlessNode, HeadlessNode>({
    patchProp(el, key, _prev, next) {
      if (next === null || next === undefined) {
        Reflect.deleteProperty(el.props, key)
      } else {
        el.props[key] = next
      }
    },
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

function collectNodes(
  root: HeadlessNode,
  predicate: (node: HeadlessNode) => boolean,
): HeadlessNode[] {
  const matches: HeadlessNode[] = []
  function visit(node: HeadlessNode) {
    if (predicate(node)) {
      matches.push(node)
    }
    for (const child of node.children) {
      visit(child)
    }
  }
  visit(root)
  return matches
}

function collectText(node: HeadlessNode): string {
  if (node.type === '#text') {
    return node.text ?? ''
  }
  const own = node.text ?? ''
  return own + node.children.map((child) => collectText(child)).join('')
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
  onRetry?: (doc: KnowledgeDocumentIndex) => void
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
        return () => h(AdminKnowledgeActions, { ...props, onRetry: initial.onRetry })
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

  const root = createHeadlessNode('root')
  app.mount(root)

  return {
    root,
    props,
    confirmActions,
    unmount: () => app.unmount(),
  }
}

interface MockWorkspaceWindow {
  scrollY: number
  location: { pathname: string; search: string; hash: string }
  history: { state: unknown }
  performance: { getEntriesByType: () => { type: string }[] }
  sessionStorage: { getItem: (key: string) => string | null }
  addEventListener: (event: string, fn: (event?: unknown) => void) => void
  removeEventListener: (event: string, fn: (event?: unknown) => void) => void
}

function createMockWorkspaceWindow(options: {
  hash?: string
  historyState?: unknown
  navigationType?: string
  savedSnapshot?: { path: string; top: number; left: number } | null
}) {
  const listeners = new Map<string, Set<(event?: unknown) => void>>()
  const storage = new Map<string, string>()
  if (options.savedSnapshot) {
    storage.set(SCROLL_SNAPSHOT_KEY, JSON.stringify(options.savedSnapshot))
  }

  const win: MockWorkspaceWindow = {
    scrollY: 0,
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
    listeners,
    dispatch(event: string, payload?: unknown) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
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
  listTargetScrollY?: () => number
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
  const windowEnv =
    options.sharedWindow ??
    createMockWorkspaceWindow({
      hash: options.hash,
      historyState: options.historyState,
      navigationType: options.navigationType,
      savedSnapshot: options.savedSnapshot,
    })
  const { win, dispatch, listeners } = windowEnv
  if (options.hash !== undefined) {
    win.location.hash = options.hash
  }

  const listTargetScrollY = options.listTargetScrollY ?? (() => 640)
  const listHeading = { focus: vi.fn() }
  const listEl = {
    scrollIntoView: vi.fn(() => {
      win.scrollY = listTargetScrollY()
    }),
    querySelector: (selector: string) =>
      selector === '[data-section-heading="list"]' ? listHeading : null,
  }

  let mountedHook: (() => void) | undefined
  let unmountedHook: (() => void) | undefined
  const refreshAll = vi.fn(() => options.refreshAllPromise ?? Promise.resolve())

  runInNewContext(js, {
    exports: {},
    window: win,
    setTimeout,
    clearTimeout,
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
          useTemplateRef: (name: string) => ({ value: name === 'listSection' ? listEl : null }),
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
      if (id === '../../utils/knowledge/listHashAlignment') {
        return {
          claimKnowledgeListInitialLoadHandled,
          shouldAlignKnowledgeListOnHashChange,
          shouldAlignKnowledgeListOnMount,
        }
      }
      if (id === '../../utils/site/scrollPosition') {
        return { SCROLL_SNAPSHOT_KEY }
      }
      throw new Error(`Unexpected require: ${id}`)
    },
    defineExpose: vi.fn(),
  })

  mountedHook?.()

  return {
    route,
    win,
    listeners,
    listEl,
    listHeading,
    refreshAll,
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

  it('自动重试中和同步失败时都可手动重试', async () => {
    const onRetry = vi.fn()
    const doc: KnowledgeDocumentIndex = {
      id: 101,
      blogId: null,
      title: '有索引的文档',
      summary: null,
      status: 'PUBLISHED',
      revision: 4,
      slug: null,
      hasDraft: false,
      hasPublished: true,
      visibilityLevel: 'L1',
      aiIndexEnabled: true,
      indexStatus: 'RETRYING',
      failureReason: 'VENDOR',
      updatedAt: '2026-12-01T10:00:00Z',
    }
    const mounted = mountKnowledgeActions({
      doc,
      transitionBlog: vi.fn(),
      removeBlog: vi.fn(),
      onRetry,
    })
    const retryButtons = () =>
      collectNodes(mounted.root, (node) => node.props['aria-label'] === '重试：有索引的文档')

    for (const indexStatus of ['RETRYING', 'FAILED'] as const) {
      mounted.props.doc = { ...doc, indexStatus }
      await nextTick()
      expect(retryButtons()).toHaveLength(1)
      const click = retryButtons()[0]?.props.onClick
      if (typeof click === 'function') {
        click()
      }
      expect(onRetry).toHaveBeenLastCalledWith(expect.objectContaining({ indexStatus }))
    }
    mounted.props.doc = { ...doc, indexStatus: 'SYNCED', failureReason: null }
    await nextTick()
    expect(retryButtons()).toHaveLength(0)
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

describe('知识工作台精简渲染与 #knowledge-list 返回对齐', () => {
  it('真实挂载列表与工作台树：无冗余吸顶导航和跳转按钮，保留列表工具栏与可聚焦标题', () => {
    const AdminKnowledgeList = compileSfcComponent(
      '../../../app/components/admin/AdminKnowledgeList.vue',
      'admin-knowledge-list-render-test',
      {
        '../../constants/admin': { ADMIN_KEYWORD_MAX_LENGTH: 100, ADMIN_PATHS },
        '../../utils/knowledge/presentation': {
          formatKnowledgeTimestamp,
          KNOWLEDGE_DOCUMENT_STATUS_META,
          KNOWLEDGE_FAILURE_REASON_LABELS,
          KNOWLEDGE_INDEX_STATUS_FILTERS,
          KNOWLEDGE_INDEX_STATUS_META,
          KNOWLEDGE_PUBLISH_STATUS_FILTERS,
          KNOWLEDGE_VISIBILITY_FILTERS,
          KNOWLEDGE_VISIBILITY_OPTIONS,
        },
      },
    )

    const root = createHeadlessNode('root')
    const { createApp } = createHeadlessRenderer()
    const app = createApp(
      defineComponent({
        setup() {
          return () =>
            h(AdminKnowledgeList, {
              result: { page: 1, size: 10, total: 0, items: [] },
              pending: false,
              error: '',
              pageSize: 10,
              keyword: '',
              publishStatusFilter: 'ALL',
              visibilityFilter: 'ALL',
              indexStatusFilter: 'ALL',
              updatingVisibilityIds: [],
              retryingDocumentIds: [],
              mutatingBlogIds: [],
              transitionBlog: vi.fn().mockResolvedValue(true),
              removeBlog: vi.fn().mockResolvedValue(true),
            })
        },
      }),
    )

    for (const stubName of [
      'UInput',
      'USelect',
      'UTable',
      'UBadge',
      'UCard',
      'UIcon',
      'NuxtLink',
      'AdminKnowledgeActions',
      'AdminListState',
      'AdminPagination',
    ]) {
      app.component(
        stubName,
        defineComponent({
          name: stubName,
          setup() {
            return () => h('div')
          },
        }),
      )
    }
    app.component(
      'UButton',
      defineComponent({
        name: 'UButton',
        setup(_props, { slots }) {
          return () => h('button', slots.default?.())
        },
      }),
    )

    app.mount(root)
    const heading = collectNodes(root, (node) => node.props.id === 'knowledge-list-heading')[0]
    expect(heading).toBeDefined()
    expect(heading?.props['data-section-heading']).toBe('list')
    expect(heading?.props.tabindex).toBe('-1')

    const buttonLabels = collectNodes(root, (node) => node.type === 'button').map((node) =>
      collectText(node).trim(),
    )
    expect(buttonLabels).not.toContain('返回总览')
    expect(buttonLabels).toContain('刷新')
    expect(buttonLabels).toContain('导入文章')
    expect(buttonLabels).toContain('新建文章')
    app.unmount()
  })

  it('区分 #knowledge-list 站内返回、popstate 历史恢复与普通刷新快照的对齐策略', () => {
    expect(isKnowledgeListHash('#knowledge-list')).toBe(true)
    expect(isKnowledgeListHash('#knowledge-overview')).toBe(false)
    expect(isKnowledgeListHash('#%E0%A4%A')).toBe(false)

    expect(
      shouldAlignKnowledgeListOnMount({
        hash: '#knowledge-list',
        currentPath: '/admin/knowledge#knowledge-list',
        historyState: { scroll: null },
        navigationType: 'navigate',
        savedSnapshotRaw: null,
        initialLoadHandled: false,
      }),
    ).toBe(true)

    expect(
      shouldAlignKnowledgeListOnMount({
        hash: '#knowledge-list',
        currentPath: '/admin/knowledge#knowledge-list',
        historyState: { scroll: { left: 0, top: 80 } },
        navigationType: 'navigate',
        savedSnapshotRaw: null,
        initialLoadHandled: true,
      }),
    ).toBe(false)

    expect(
      shouldAlignKnowledgeListOnMount({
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

    expect(
      shouldAlignKnowledgeListOnMount({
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

    expect(shouldAlignKnowledgeListOnHashChange('#knowledge-list', { scroll: null })).toBe(true)
    expect(
      shouldAlignKnowledgeListOnHashChange('#knowledge-list', { scroll: { left: 0, top: 80 } }),
    ).toBe(false)
  })

  it('从编辑器返回 #knowledge-list 时聚焦列表标题，慢响应撑高总览后自动重对齐且不再重复抢焦', async () => {
    let resolveSlowRefresh!: () => void
    const slowRefresh = new Promise<void>((resolve) => {
      resolveSlowRefresh = resolve
    })
    let dynamicListScrollY = 640

    const workspace = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      listTargetScrollY: () => dynamicListScrollY,
      refreshAllPromise: slowRefresh,
    })

    // 1. 首次挂载定位到列表并把键盘焦点移至列表标题（preventScroll: true）
    await nextTick()
    expect(workspace.refreshAll).toHaveBeenCalledOnce()
    expect(workspace.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(workspace.listHeading.focus).toHaveBeenCalledTimes(1)
    expect(workspace.listHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(workspace.win.scrollY).toBe(640)

    // 2. 模拟慢响应返回失败清理任务列表，总览区高度增加 280px，列表实际位置下移至 920
    dynamicListScrollY = 920
    resolveSlowRefresh()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()

    expect(workspace.listEl.scrollIntoView).toHaveBeenCalledTimes(2)
    expect(workspace.win.scrollY).toBe(920)
    // 二次重对齐不重复抢占键盘焦点，且完成后自动释放临时滚动监听
    expect(workspace.listHeading.focus).toHaveBeenCalledTimes(1)
    expect(workspace.listeners.get('scroll')?.size ?? 0).toBe(0)
    workspace.unmount()
  })

  it('尊重 popstate 历史位置与刷新快照，但同窗刷新后再进编辑器返回仍正确定位聚焦', async () => {
    const popstateWorkspace = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: { left: 0, top: 120 } },
      navigationType: 'navigate',
    })
    await nextTick()
    expect(popstateWorkspace.listEl.scrollIntoView).not.toHaveBeenCalled()
    expect(popstateWorkspace.listHeading.focus).not.toHaveBeenCalled()
    popstateWorkspace.unmount()

    const sharedWindow = createMockWorkspaceWindow({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'reload',
      savedSnapshot: { path: '/admin/knowledge#knowledge-list', top: 0, left: 0 },
    })

    const initialReload = mountWorkspaceScript({ hash: '#knowledge-list', sharedWindow })
    await nextTick()
    expect(initialReload.listEl.scrollIntoView).not.toHaveBeenCalled()
    expect(initialReload.listHeading.focus).not.toHaveBeenCalled()
    initialReload.unmount()

    // 同一标签页从编辑器返回 /admin/knowledge#knowledge-list
    const returnedFromEditor = mountWorkspaceScript({ hash: '#knowledge-list', sharedWindow })
    await nextTick()
    expect(returnedFromEditor.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(returnedFromEditor.listHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    returnedFromEditor.unmount()
  })

  it('慢响应期间用户拖动滚动条、滚轮或按键滚动时取消二次重对齐，保留用户位置', async () => {
    const flushAsync = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }

    // 场景 A：用户拖动滚动条（scrollY 偏离首次对齐位置）
    let resolveA!: () => void
    const workspaceA = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      listTargetScrollY: () => 640,
      refreshAllPromise: new Promise<void>((resolve) => {
        resolveA = resolve
      }),
    })
    await nextTick()
    expect(workspaceA.listEl.scrollIntoView).toHaveBeenCalledTimes(1)

    workspaceA.win.scrollY = 200
    workspaceA.dispatch('scroll')
    resolveA()
    await flushAsync()
    expect(workspaceA.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(workspaceA.win.scrollY).toBe(200)
    workspaceA.unmount()

    // 场景 B：用户按 PageDown 主动滚动
    let resolveB!: () => void
    const workspaceB = mountWorkspaceScript({
      hash: '#knowledge-list',
      historyState: { scroll: null },
      navigationType: 'navigate',
      listTargetScrollY: () => 640,
      refreshAllPromise: new Promise<void>((resolve) => {
        resolveB = resolve
      }),
    })
    await nextTick()
    workspaceB.dispatch('keydown', { key: 'PageDown', defaultPrevented: false, target: {} })
    workspaceB.win.scrollY = 480
    resolveB()
    await flushAsync()
    expect(workspaceB.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(workspaceB.win.scrollY).toBe(480)
    workspaceB.unmount()

    // 场景 C：已挂载期间 route.hash 切到 #knowledge-list 时按历史状态决定是否对齐
    const workspaceC = mountWorkspaceScript({ hash: '' })
    await nextTick()
    workspaceC.route.hash = '#knowledge-list'
    await nextTick()
    await nextTick()
    expect(workspaceC.listEl.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(workspaceC.listHeading.focus).toHaveBeenCalledWith({ preventScroll: true })
    workspaceC.unmount()
  })
})
