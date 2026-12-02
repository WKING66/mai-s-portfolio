import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { createRenderer, defineComponent, h, nextTick, reactive, ref } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import type { KnowledgeDocumentIndex } from '../../../app/api/knowledgeAdmin'
import { ADMIN_PATHS } from '../../../app/constants/admin'
import { blogDeletionBlocker } from '../../../app/utils/blog/lifecycle'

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

describe('知识工作台精简布局与初始加载', () => {
  it('挂载后自动触发 refreshAll，且移除了冗余吸顶条与分区跳转按钮', () => {
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    const AdminKnowledgeWorkspace = compileSfcComponent(
      '../../../app/components/admin/AdminKnowledgeWorkspace.vue',
      'admin-knowledge-workspace-test',
      {
        '../../composables/useAdminKnowledge': {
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
        },
      },
    )

    const { createApp } = createHeadlessRenderer()
    const app = createApp(AdminKnowledgeWorkspace)
    for (const stubName of [
      'AdminKnowledgeOverview',
      'AdminKnowledgeList',
      'UModal',
      'BlogImportPanel',
      'BlogPropertiesDialog',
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

    app.mount(createHeadlessNode('root'))
    expect(refreshAll).toHaveBeenCalledOnce()
    app.unmount()

    const workspaceSfc = readFileSync(
      new URL('../../../app/components/admin/AdminKnowledgeWorkspace.vue', import.meta.url),
      'utf8',
    )
    const overviewSfc = readFileSync(
      new URL('../../../app/components/admin/AdminKnowledgeOverview.vue', import.meta.url),
      'utf8',
    )
    const listSfc = readFileSync(
      new URL('../../../app/components/admin/AdminKnowledgeList.vue', import.meta.url),
      'utf8',
    )
    expect(workspaceSfc).not.toContain('knowledge-sticky-bar')
    expect(workspaceSfc).not.toContain('刷新全部')
    expect(overviewSfc).not.toContain('向下滚动查看文档索引列表')
    expect(overviewSfc).not.toContain('jumpToList')
    expect(listSfc).not.toContain('返回总览')
    expect(listSfc).not.toContain('backToOverview')
    expect(listSfc).toContain('刷新')
    expect(listSfc).toContain('导入文章')
    expect(listSfc).toContain('新建文章')
  })
})
