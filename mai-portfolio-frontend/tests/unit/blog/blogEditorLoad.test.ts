import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import type { BlogTag, DocumentResource } from '../../../app/api/blogs'
import { useCanvasDocument } from '../../../app/composables/useCanvasDocument'
import { ADMIN_PATHS } from '../../../app/constants/admin'
import { editableBlogProperties } from '../../../app/utils/blog/properties'
import {
  CANVAS_EDITOR_EXTENSIONS,
  CANVAS_STARTER_KIT,
} from '../../../app/utils/editor/markdown/canvasMarkdown'
import { createBlogPersistence } from '../../../app/utils/editor/session/blogPersistence'
import {
  CANVAS_LOADING,
  type CanvasLoadingProgress,
} from '../../../app/utils/editor/session/canvasLoading'
import { createCanvasResources } from '../../../app/utils/editor/session/canvasResources'
import type { CanvasMetadata, CanvasPersistence } from '../../../app/utils/editor/session/types'
import { directCanvasValidator } from '../../support/canvasValidationFixture'

vi.mock('../../../app/utils/editor/markdown/validationClient', () => ({
  createCanvasValidator: () => directCanvasValidator(),
}))

const source = readFileSync(
  new URL('../../../app/components/blog/BlogEditor.vue', import.meta.url),
  'utf8',
)
const script = compileScript(parse(source).descriptor, { id: 'blog-editor', inlineTemplate: true })
const js = transpileModule(script.content, {
  compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
}).outputText

const tag: BlogTag = { id: 1, name: '原标签', slug: 'old', kind: 'TOPIC' }
function post(id: number, revision: number | null = 1) {
  return {
    id,
    revision,
    title: '文章' + id,
    summary: null,
    allowDownload: true,
    content: '正文' + id,
    tags: [tag],
    resourcesReady: true,
    resources: [
      {
        key: '文件' + id,
        type: 'ATTACHMENT',
        status: 'READY',
        assetId: id,
        resourceUrl: null,
        originalUri: null,
      } satisfies DocumentResource,
    ],
  }
}

// 挂载完整 SFC。无 DOM 的工作台只接收组件下发的会话，用真实 PM 事务和画布保存控制器编辑。
function mountEditor(initial: number | null, failures: { resource: DocumentResource }[] = []) {
  const id = Vue.ref(initial)
  const loading = Vue.shallowRef<CanvasLoadingProgress | null>(null)
  const api = {
    get: vi.fn(async (id: number) => post(id)),
    tags: vi.fn<() => Promise<BlogTag[]>>().mockResolvedValue([]),
    create: vi.fn(),
    saveProperties: vi.fn(),
  }
  const upload = vi.fn()
  const error = vi.fn()
  const navigateTo = vi.fn(() => {
    id.value = 7
  })
  const check = vi.fn(directCanvasValidator().check)
  const modules: Record<string, unknown> = {
    vue: Vue,
    '../../api/blogs': { useBlogApi: () => api },
    '../../utils/blog/properties': { editableBlogProperties },
    '../../api/assets': { useAssetApi: () => ({ upload }) },
    '../../utils/editor/markdown/validationClient': {
      createCanvasValidator: () => ({ check, dispose: vi.fn() }),
    },
    '../../utils/editor/session/blogPersistence': { createBlogPersistence },
    '../../utils/editor/session/canvasResources': { createCanvasResources },
    '../../utils/editor/session/canvasLoading': { CANVAS_LOADING },
    '../../constants/admin': { ADMIN_PATHS },
  }
  const exports = {} as { default: Vue.Component }
  runInNewContext(js, {
    ...Vue,
    exports,
    require: (name: string) => modules[name],
    onBeforeRouteUpdate: vi.fn(),
    useFeedback: () => ({ error }),
    navigateTo,
  })
  const text: string[] = []
  // Vue 卸载 Fragment 时依次查找兄弟节点，保留最小父子结构。
  interface Host {
    parent: Host | null
    children: Host[]
  }
  const node = (): Host => ({ parent: null, children: [] })
  const renderer = Vue.createRenderer<Host, Host>({
    createElement: node,
    createText(value) {
      text.push(value)
      return node()
    },
    createComment: node,
    parentNode: (child) => child.parent,
    nextSibling(child) {
      const siblings = child.parent?.children
      return siblings?.[siblings.indexOf(child) + 1] ?? null
    },
    insert(child, parent, anchor) {
      child.parent = parent
      parent.children.splice(
        anchor ? parent.children.indexOf(anchor) : parent.children.length,
        0,
        child,
      )
    },
    remove(child) {
      const siblings = child.parent?.children
      siblings?.splice(siblings.indexOf(child), 1)
      child.parent = null
    },
    patchProp() {},
    setText() {},
    setElementText: (_, value) => {
      text.push(value)
    },
  })
  const app = renderer.createApp(() => Vue.h(exports.default, { id: id.value }))
  app.provide(CANVAS_LOADING, loading)
  for (const name of ['UCard', 'ClientOnly', 'UButton']) {
    app.component(
      name,
      Vue.defineComponent({
        setup:
          (_, { slots }) =>
          () =>
            Vue.h('div', slots.default?.()),
      }),
    )
  }
  for (const name of ['UIcon', 'UModal', 'UAlert', 'USwitch', 'EditorCanvasLoading']) {
    app.component(name, Vue.defineComponent({ inheritAttrs: false, render: () => null }))
  }
  let retryTags!: () => Promise<void>
  app.component(
    'UDropdownMenu',
    Vue.defineComponent({
      inheritAttrs: false,
      setup(_, { attrs }) {
        return () => {
          const items = attrs.items as { label: string; onSelect: () => Promise<void> }[]
          retryTags = items.find((item) => item.label === '重新读取标签目录')!.onSelect
          return null
        }
      },
    }),
  )
  let active:
    | {
        editor: Editor
        canvas: ReturnType<typeof useCanvasDocument>
        persistence: CanvasPersistence
        metadata: CanvasMetadata
        tags: BlogTag[]
        resources: DocumentResource[]
      }
    | undefined
  app.component(
    'LazyEditorImmersiveWorkbench',
    Vue.defineComponent({
      inheritAttrs: false,
      props: ['initialContent', 'metadata', 'resources', 'tags', 'persistence'],
      setup(props, { expose, slots }) {
        const persistence: CanvasPersistence = props.persistence
        const canvas = useCanvasDocument(
          props.initialContent as JSONContent,
          Vue.toRef(props, 'metadata') as Vue.Ref<CanvasMetadata>,
          props.resources,
          persistence,
        )
        const editor = new Editor({
          element: null,
          content: canvas.editorDocument,
          extensions: [StarterKit.configure(CANVAS_STARTER_KIT), ...CANVAS_EDITOR_EXTENSIONS],
        })
        canvas.attach(editor)
        active = {
          editor,
          canvas,
          persistence,
          get metadata() {
            return props.metadata
          },
          get tags() {
            return props.tags
          },
          get resources() {
            return props.resources
          },
        }
        expose({ failures, acceptResources: vi.fn(), isDirty: () => false, isSaving: () => false })
        Vue.onBeforeUnmount(() => {
          active = undefined
          canvas.dispose()
          editor.destroy()
        })
        return () =>
          slots.actions?.({
            dirty: canvas.saved.dirty.value,
            saving: canvas.saved.saving.value,
            ready: true,
          })
      },
    }),
  )
  // 允许测试先安排读取和导入的返回顺序。
  return {
    id,
    api,
    upload,
    check,
    error,
    navigateTo,
    loading,
    text,
    get active() {
      return active
    },
    retryTags: () => retryTags(),
    async start() {
      app.mount(node())
      onTestFinished(() => app.unmount())
      await setImmediate()
    },
  }
}

it('旧导入在切文后完成，不能替换已装载的画布和资源', async () => {
  const page = mountEditor(1)
  const wait = Promise.withResolvers<undefined>()
  page.check.mockImplementationOnce(async (input) => {
    await wait.promise
    return directCanvasValidator().check(input)
  })
  await page.start()
  expect(page.loading.value?.phase).toBe('正在解析文章')
  page.id.value = 2
  await setImmediate()
  const current = page.active!
  expect(current.editor.getText()).toBe('正文2')
  wait.resolve(undefined)
  await setImmediate()
  expect(page.active).toBe(current)
  expect(current.resources).toEqual(post(2).resources)
  expect(page.loading.value?.phase).toBe('正在装载文章')
  expect(page.error).not.toHaveBeenCalled()
})

it('旧读取失败不结束新文章的解析，也不呈现旧错误', async () => {
  const page = mountEditor(1)
  const read = Promise.withResolvers<ReturnType<typeof post>>()
  const wait = Promise.withResolvers<undefined>()
  page.api.get.mockReturnValueOnce(read.promise)
  page.check.mockImplementationOnce(async (input) => {
    await wait.promise
    return directCanvasValidator().check(input)
  })
  await page.start()
  page.id.value = 2
  await setImmediate()
  read.reject(new Error('旧错误'))
  await setImmediate()
  expect(page.loading.value?.phase).toBe('正在解析文章')
  expect(page.text).not.toContain('旧错误')
  expect(page.active).toBeUndefined()
  wait.resolve(undefined)
  await setImmediate()
  expect(page.active?.editor.getText()).toBe('正文2')
})

it('切文释放旧预览，迟到上传不能登记到新画布，新上传仍可转换', async () => {
  const page = mountEditor(1)
  await page.start()
  const local = page.active!.persistence.resources
  const file = new File(['image'], '图.png', { type: 'image/png' })
  const image = local.add(file)
  const wait = Promise.withResolvers<{ id: number }>()
  page.upload.mockReturnValueOnce(wait.promise)
  const pending = local.prepare(image)
  expect(local.preview(image.attrs!.src)).toBeTruthy()
  page.id.value = 2
  await setImmediate()
  expect(local.preview(image.attrs!.src)).toBeUndefined()
  wait.resolve({ id: 8 })
  await expect(pending).rejects.toThrow('编辑会话已经关闭')
  expect(page.active!.resources).toEqual(post(2).resources)
  expect(page.active!.editor.getText()).toBe('正文2')
  expect(page.error).not.toHaveBeenCalled()
  const next = page.active!.persistence.resources
  page.upload.mockResolvedValueOnce({
    id: 9,
    resourceUrl: '/api/v1/media/private/9',
    contentType: file.type,
  })
  const result = await next.prepare(next.add(file))
  expect(result.document.attrs!.src).toBe('asset://9')
  expect(page.active!.resources).toEqual([
    ...post(2).resources,
    expect.objectContaining({
      key: 'pending-asset-9',
      type: 'IMAGE',
      filename: file.name,
      resourceUrl: '/api/v1/media/private/9',
    }),
  ])
})

it.each([null, 0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  '拒绝无效修订号 %s，导入前提示重读',
  async (revision) => {
    const page = mountEditor(1)
    page.api.get.mockResolvedValueOnce(post(1, revision))
    await page.start()
    expect(page.check).not.toHaveBeenCalled()
    expect(page.active).toBeUndefined()
    expect(page.loading.value).toBeNull()
    expect(page.text).toContain('管理修订信息缺失，无法安全保存。请重新读取。')
  },
)

it('目录失败保留已有标签，菜单重试按 id 合并', async () => {
  const page = mountEditor(1)
  const failure = new Error('目录离线')
  page.api.tags.mockRejectedValueOnce(failure)
  await page.start()
  expect(page.error).toHaveBeenCalledWith(failure)
  expect(page.active!.tags).toEqual([tag])
  const tags = [
    { ...tag, name: '更新' },
    { ...tag, id: 2, name: '新增' },
  ]
  page.api.tags.mockResolvedValueOnce(tags)
  await page.retryTags()
  await Vue.nextTick()
  expect(page.active!.tags).toEqual(tags)
  expect(page.active!.editor.getText()).toBe('正文1')
})

it('无摘要草稿保存属性后仍向工作台提供空字符串，重复保存不再提交', async () => {
  const page = mountEditor(1)
  await page.start()
  const current = page.active!
  expect(current.metadata.summary).toBe('')
  page.api.saveProperties.mockResolvedValueOnce({ ...post(1, 2), title: '新标题' })
  await current.persistence.saveProperties({ ...current.metadata, title: '新标题' })
  await Vue.nextTick()
  expect(current.metadata).toMatchObject({ title: '新标题', summary: '' })
  await current.persistence.saveProperties(current.metadata)
  expect(page.api.saveProperties).toHaveBeenCalledExactlyOnceWith(
    1,
    expect.objectContaining({ revision: 1, title: '新标题', summary: '' }),
  )
  expect(current.editor.getText()).toBe('正文1')
})

it('首建回包替换 URL 后沿用原画布，保留后续输入和 dirty', async () => {
  const page = mountEditor(null)
  const created = Promise.withResolvers<ReturnType<typeof post>>()
  page.api.create.mockReturnValueOnce(created.promise)
  await page.start()
  const current = page.active!
  current.editor.view.dispatch(current.editor.state.tr.insertText('第一版'))
  const saving = current.canvas.saved.save()
  await setImmediate()
  expect(page.api.create).toHaveBeenCalledWith(expect.objectContaining({ content: '第一版' }))
  current.editor.view.dispatch(current.editor.state.tr.insertText('继续输入'))
  created.resolve({ ...post(7), content: '第一版' })
  expect(await saving).toBe(true)
  await setImmediate()
  expect(page.navigateTo).toHaveBeenCalledExactlyOnceWith('/admin/blogs/7', { replace: true })
  expect(page.api.get).not.toHaveBeenCalled()
  expect(page.active).toBe(current)
  expect(current.editor.getText()).toBe('第一版继续输入')
  expect(current.canvas.saved.dirty.value).toBe(true)
})

it('已保存草稿仍有未就绪资源且没有可定位行时说明发布限制，不提供隐式保存入口', async () => {
  const page = mountEditor(1)
  page.api.get.mockResolvedValueOnce({ ...post(1), resourcesReady: false })
  await page.start()
  expect(page.text.join('')).toContain('暂时无法发布')
  expect(page.text.join('')).not.toContain('重试资源处理')
})

it('Windows 路径缺少文件名时标题仅显示末段', async () => {
  const originalUri = String.raw`D:\desktop\arch-diagram.png`
  const page = mountEditor(1, [
    {
      resource: {
        key: 'pic',
        originalUri,
        type: 'IMAGE',
        status: 'INVALID',
        assetId: null,
        resourceUrl: null,
      },
    },
  ])
  await page.start()
  expect(page.text).toContain('arch-diagram.png')
  expect(page.text.filter((value) => value === originalUri)).toHaveLength(1)
})
