<script setup lang="ts">
import { validateBlogProperties } from '../../utils/blog/properties'
import DocumentSearch from '../blog/DocumentSearch.vue'
import BlogArticle from '../blog/BlogArticle.vue'
import BlogArticleIntro from '../blog/BlogArticleIntro.vue'
import { createCanvasSearch } from '../../utils/editor/interaction/documentSearch'
import { CanvasSearchHistory } from '../../utils/editor/interaction/canvasSearchHistory'
import {
  ImmersiveMarkdownGuard,
  type ImmersiveRejection,
} from '../../utils/editor/interaction/immersiveCapabilities'
import { Extension, type JSONContent, type Node as TiptapNode } from '@tiptap/core'
import {
  ImmersiveChapters,
  immersiveChapters,
  revealImmersivePosition,
  IMMERSIVE_CHAPTER_KEY,
} from '../../utils/editor/interaction/immersiveChapters'
import { visibleToc } from '../../utils/blog/chapters'
import { NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state'
import type { EditorProps } from '@tiptap/pm/view'
import type { EditorToolbarItem } from '@nuxt/ui'
import {
  CanvasNodePositions,
  canvasNodeViewRenderer,
} from '../../utils/editor/session/canvasNodePositions'
import { useMediaQuery, useElementSize } from '@vueuse/core'
import { PreservedCodeBlock } from '../../utils/editor/markdown/markdownExtensions'
import { Markdown } from '@tiptap/markdown'
import {
  CANVAS_EDITOR_EXTENSIONS,
  CANVAS_STARTER_KIT,
  createCanvasMarkdownOptions,
} from '../../utils/editor/markdown/canvasMarkdown'
import {
  collectEditorHeadings,
  editorHeadingTree,
  type EditorHeading,
} from '../../utils/editor/interaction/editorOutline'
import ImmersiveCode from './ImmersiveCode.vue'
import EditorPerformance from './EditorPerformance.vue'
import ImmersiveMath from './ImmersiveMath.vue'
import ImmersiveImage from './ImmersiveImage.vue'
import { nodeInputRule } from '@tiptap/core'
import { openImmersiveLink } from '../../utils/editor/interaction/immersiveLinks'
import { openImmersiveMenu } from '../../utils/editor/interaction/immersiveCommands'
import {
  ImmersiveParagraphInput,
  ImmersiveTabBoundary,
  continueImmersiveDocument,
} from '../../utils/editor/interaction/immersiveParagraphInput'
import { ImmersiveSelection } from '../../utils/editor/interaction/immersiveSelection'
import { highlightImmersivePosition } from '../../utils/editor/interaction/immersivePositionHighlight'
import { ImmersiveDecorations } from '../../utils/editor/interaction/immersiveDecorations'
import { BLOG_RESOURCES } from '../../utils/blog/resources'
import type { BlogTag, DocumentResource } from '../../api/blogs'
import type { CanvasMetadata, CanvasPersistence } from '../../utils/editor/session/types'
import {
  normalizeCanvasResources,
  CANVAS_RESOURCE_PREVIEW,
  insertCanvasFiles,
} from '../../utils/editor/session/canvasResources'
import { BLOG_DOWNLOAD_URL_RELEASE_DELAY_MS } from '../../constants/blogs'
import { useCanvasDocument } from '../../composables/useCanvasDocument'
import {
  IMMERSIVE_CODE_THEMES,
  IMMERSIVE_EDITABLE,
  IMMERSIVE_MATH_PREVIEWS,
  IMMERSIVE_MATH_LAYOUT,
  IMMERSIVE_OVERLAY_HOST,
  stopImmersiveControlEvent,
} from '../../utils/editor/session/immersiveContext'
import { createMathPreviewQueue } from '../../utils/editor/math/mathPreviewQueue'
import { createMathLayoutObserver } from '../../utils/editor/math/mathLayout'
import { canvasInitializationGuard } from '../../utils/editor/session/canvasInitialization'
import { ImmersiveDragScroll } from '../../utils/editor/interaction/immersiveDragScroll'
import { canvasMarkdownClipboard } from '../../utils/editor/interaction/canvasClipboard'
import { CANVAS_LOADING } from '../../utils/editor/session/canvasLoading'
import { CANVAS_CODE_INPUT, canvasCodeInputRenderer } from '../../utils/editor/code/canvasCodeInput'
import { CanvasCodeSelection } from '../../utils/editor/code/canvasCodeSelection'
import { mountCanvasCodeMirror } from '../../utils/editor/code/canvasCodeMirror'

import {
  recoveryKey,
  recoveryPlugin,
  REPAIR_UPLOAD,
  type Failure,
} from '../../utils/editor/session/resourceRecovery'
const props = defineProps<{
  initialContent: string | JSONContent
  resources?: DocumentResource[]
  persistence: CanvasPersistence
  unsaved?: boolean
  stateLabel?: string
  slugLocked?: boolean
  tags?: BlogTag[]
  publishedAt?: string | null
  updatedAt?: string | null
}>()
const metadata = defineModel<CanvasMetadata>('metadata', { required: true })
const editorLoading = inject(CANVAS_LOADING, undefined)
const hasLoadingHost = editorLoading !== undefined
provide(
  BLOG_RESOURCES,
  computed(() => props.resources ?? []),
)
provide(IMMERSIVE_CODE_THEMES, reactive(new Map()))
const mathPreviews = createMathPreviewQueue()
provide(IMMERSIVE_MATH_PREVIEWS, mathPreviews)
const mathLayout = createMathLayoutObserver()
provide(IMMERSIVE_MATH_LAYOUT, mathLayout)
onBeforeUnmount(() => mathLayout.dispose())
const overlayHost = useTemplateRef<HTMLElement>('overlayHost')
provide(IMMERSIVE_OVERLAY_HOST, overlayHost)
const canvas = useCanvasDocument(
  props.initialContent,
  metadata,
  props.resources ?? [],
  props.persistence,
)
provide(REPAIR_UPLOAD, canvas.localResources.upload)
provide(CANVAS_RESOURCE_PREVIEW, canvas.localResources.preview)
const {
  editorDocument,
  editor,
  status: saveStatus,
  ready,
  loading,
  initializationError,
  loadedBlocks,
  totalBlocks,
} = canvas
const failures = shallowRef<Failure[]>([])
watch([ready, () => props.resources], () => {
  const current = editor.value
  if (current && ready.value) {
    current.view.dispatch(current.state.tr.setMeta(recoveryKey, true))
  }
})
const { dirty, saving } = canvas.saved
const pastePending = ref(false)
function waitForPaste() {
  if (!pastePending.value) {
    return false
  }
  toast.add({ title: '正在解析粘贴内容，请稍候', color: 'neutral' })
  return true
}
const painted = ref(false)
watch(
  [painted, initializationError, loading, loadedBlocks],
  () => {
    if (editorLoading) {
      editorLoading.value =
        painted.value || initializationError.value
          ? null
          : {
              phase: loading.value ? '正在装载文章' : '正在排版正文',
              loaded: totalBlocks ? loadedBlocks.value : undefined,
              total: totalBlocks || undefined,
            }
    }
  },
  { immediate: true, flush: 'post' },
)
let paintFrame = 0
watch(
  [ready, editor],
  async ([complete, instance], _, cleanup) => {
    painted.value = false
    let cancelled = false
    cleanup(() => {
      cancelled = true
      cancelAnimationFrame(paintFrame)
    })
    if (!complete || !instance) {
      return
    }
    await nextTick()
    // 客户端组件就绪不等于正文已经落到页面；保留占位直到画布经过一次绘制。
    if (!cancelled) {
      paintFrame = requestAnimationFrame(() => {
        paintFrame = requestAnimationFrame(() => {
          painted.value = true
        })
      })
    }
  },
  { flush: 'post' },
)
function continueAtEnd() {
  if (ready.value && isEditing.value && editor.value) {
    editor.value.commands.command(continueImmersiveDocument)
    editor.value.view.focus()
  }
}
const title = computed({
  get: () => metadata.value.title,
  set: (title) => {
    metadata.value = { ...metadata.value, title }
  },
})
const summary = computed({
  get: () => metadata.value.summary,
  set: (summary) => {
    metadata.value = { ...metadata.value, summary }
  },
})
const isEditing = ref(true)
const preparingReading = ref(false)
const readingMarkdown = shallowRef('')
let editingScrollTop = 0
provide(
  IMMERSIVE_EDITABLE,
  computed(() => isEditing.value && ready.value),
)
const settingsOpen = ref(false)
const settingsForm = useTemplateRef('settingsForm')
const tocOpen = ref(false)
const compact = useMediaQuery('(max-width: 1199px)')
const canvasPane = useTemplateRef<HTMLElement>('canvasPane')
const { width: canvasWidth, height: canvasHeight } = useElementSize(canvasPane)
const desktopTocVisible = computed(() => !compact.value && canvasWidth.value >= 1050)
watch(desktopTocVisible, (visible) => {
  if (visible) {
    tocOpen.value = false
  }
})
const splitRoot = useTemplateRef<HTMLElement>('splitRoot')
const actionBar = useTemplateRef<HTMLElement>('actionBar')
function richPointer(event: PointerEvent) {
  if (
    event.target instanceof Element &&
    editor.value?.view.dom.contains(event.target) &&
    !event.target.closest('[data-editor-controls]')
  ) {
    const current = editor.value
    const nativeSelection = current?.view.dom.ownerDocument.getSelection()
    if (
      current &&
      event.target.closest('code[data-node-view-content]') &&
      nativeSelection?.anchorNode &&
      nativeSelection.focusNode &&
      current.view.dom.contains(nativeSelection.anchorNode) &&
      current.view.dom.contains(nativeSelection.focusNode)
    ) {
      // NodeView 的原生光标可能先于 selectionchange；先同步真实选区，避免定位元事务恢复旧光标。
      const anchor = current.view.posAtDOM(nativeSelection.anchorNode, nativeSelection.anchorOffset)
      const head = current.view.posAtDOM(nativeSelection.focusNode, nativeSelection.focusOffset)
      const selection = TextSelection.between(
        current.view.state.doc.resolve(anchor),
        current.view.state.doc.resolve(head),
      )
      if (!selection.eq(current.view.state.selection)) {
        current.view.dispatch(current.view.state.tr.setSelection(selection))
      }
    }
  }
}
const settingsDraft = reactive({ ...metadata.value })
const propertiesSaving = ref(false)
const propertiesError = ref('')
function sameProperties(left: CanvasMetadata, right: CanvasMetadata) {
  return (
    left.title === right.title &&
    left.slug === right.slug &&
    left.summary === right.summary &&
    left.allowDownload === right.allowDownload &&
    JSON.stringify([...(left.tagIds ?? [])].sort()) ===
      JSON.stringify([...(right.tagIds ?? [])].sort())
  )
}
function copyProperties(value: CanvasMetadata) {
  return { ...value, tagIds: Array.from(value.tagIds ?? []) }
}
let propertiesBaseline = copyProperties(metadata.value)
const propertiesDirty = computed(() => !sameProperties(settingsDraft, metadata.value))
const remoteRights = computed({
  get: () => metadata.value.remoteRightsConfirmed,
  set: (value: boolean) => {
    metadata.value = { ...metadata.value, remoteRightsConfirmed: value }
  },
})
function cancelSettings() {
  if (propertiesSaving.value) {
    return
  }
  Object.assign(settingsDraft, copyProperties(metadata.value))
  propertiesError.value = ''
  settingsOpen.value = false
}
const toast = useToast()
const fileInput = useTemplateRef<HTMLInputElement>('fileInput')
function insertFiles(files: File[]) {
  const current = editor.value
  if (!current || !files.length) {
    return false
  }
  try {
    if (!insertCanvasFiles(current, canvas.localResources, files)) {
      throw new Error('当前位置无法插入文件，请在正文段落中重试。')
    }
    current.view.focus()
  } catch (cause) {
    toast.add({
      title: '无法插入文件',
      description: cause instanceof Error ? cause.message : '请重试。',
      color: 'error',
    })
  }
  return true
}
function chooseFiles(event: Event) {
  const input = event.target as HTMLInputElement
  insertFiles(Array.from(input.files ?? []))
  input.value = ''
}
let barObserver: ResizeObserver | undefined
// 保存当前正文草稿：未就绪或正在解析粘贴时拦截；无实质改动时跳过提示。
async function saveDraft() {
  if (!ready.value || waitForPaste()) {
    return false
  }
  // 新建空页本身不算修改；只有明确保存时才创建空草稿。
  if (props.unsaved && !dirty.value && !canvas.saved.savedRevision.value) {
    canvas.saved.changed(false)
  }
  if (!dirty.value) {
    return true
  }
  // 发起正文保存：服务端判定无实质改动时静默返回，否则按结果与保存期间的新脏状态给出提示。
  const success = await canvas.saved.save()
  if (success && canvas.saved.outcome.value === 'unchanged') {
    return true
  }
  const savedTitle = '本次正文已保存'
  toast.add({
    id: 'canvas-save',
    title: success ? savedTitle : '当前内容未保存',
    description: success && dirty.value ? '保存期间的新正文修改仍未保存。' : saveStatus.value,
    color: success ? 'success' : 'error',
  })
  return success
}
async function retryResources() {
  if (!ready.value || waitForPaste()) {
    return false
  }
  canvas.saved.changed(false)
  return saveDraft()
}
function workbenchKeydown(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's' || event.altKey) {
    return
  }
  const target = event.target
  if (settingsOpen.value) {
    event.preventDefault()
    void settingsForm.value?.submit()
    return
  }
  if (!ready.value) {
    event.preventDefault()
    return
  }
  if (
    target instanceof Element &&
    (splitRoot.value?.contains(target) || target.closest('[data-immersive-overlay]'))
  ) {
    event.preventDefault()
    saveDraft()
  }
}
async function previewDraft() {
  // 只在用户离开编辑时导出当前草稿；不保存服务器，也不销毁编辑器的撤销记录。
  const currentEditor = editor.value
  const document = currentEditor?.state.doc
  // 导出完成后复核编辑器实例仍存活且文档未在异步期间被改写，避免用过期快照进入预览。
  const markdown = await canvas.exportMarkdown()
  if (!currentEditor || currentEditor.isDestroyed || currentEditor !== editor.value) {
    return
  }
  if (currentEditor.state.doc !== document) {
    throw new Error('准备预览期间正文又有修改，请再次点击预览草稿以查看最新内容。')
  }
  // 冻结编辑态并记录当前滚动偏移，随后切至只读预览并将画布滚回顶部。
  readingMarkdown.value = markdown
  editingScrollTop = canvasPane.value ? canvasPane.value.scrollTop : 0
  tocOpen.value = false
  currentEditor.setEditable(false, false)
  isEditing.value = false
  await nextTick()
  canvasPane.value?.scrollTo({ top: 0, behavior: 'instant' })
}
async function resumeEditing() {
  // 返回编辑态并恢复离开预览前保存的画布滚动位置。
  isEditing.value = true
  editor.value?.setEditable(true, false)
  await nextTick()
  canvasPane.value?.scrollTo({ top: editingScrollTop, behavior: 'instant' })
}
// 在沉浸编辑与阅读预览间切换：离开编辑前导出当前快照并核对文档未在异步导出期间变动，保留原滚动位置与撤销栈。
async function toggleEditing() {
  if (!ready.value || waitForPaste() || preparingReading.value) {
    return
  }
  if (isEditing.value) {
    preparingReading.value = true
    try {
      await previewDraft()
    } catch (cause) {
      toast.add({
        title: '暂时无法打开阅读预览',
        description: cause instanceof Error ? cause.message : '当前编辑内容已保留，请重试。',
        color: 'error',
      })
    } finally {
      preparingReading.value = false
    }
  } else {
    await resumeEditing()
  }
}
function validateMetadata(state: typeof settingsDraft) {
  return validateBlogProperties({ ...state, tagIds: state.tagIds ?? [] }, metadata.value.slug)
}
// 提交文章属性表单：仅当保存期间表单未被继续修改时才回填服务端结果并关闭设置抽屉。
async function applySettings() {
  if (propertiesSaving.value) {
    return
  }
  if (!propertiesDirty.value) {
    settingsOpen.value = false
    return
  }
  // 冻结本次提交快照，避免异步保存期间表单继续输入污染提交载荷。
  const submitted = copyProperties(settingsDraft)
  propertiesSaving.value = true
  propertiesError.value = ''
  try {
    await props.persistence.saveProperties(submitted)
    await nextTick()
    // 仅当保存期间用户未继续改动表单时，才用服务端回填结果同步并关闭抽屉。
    if (sameProperties(settingsDraft, submitted)) {
      Object.assign(settingsDraft, copyProperties(metadata.value))
      settingsOpen.value = false
    }
    toast.add({
      title: '文章属性已保存',
      description: propertiesDirty.value ? '保存期间的新属性修改仍未保存。' : undefined,
      color: 'success',
    })
  } catch (cause) {
    propertiesError.value = cause instanceof Error ? cause.message : '文章属性未保存，请重试。'
  } finally {
    propertiesSaving.value = false
  }
}

watch(settingsOpen, (open) => {
  if (open && !propertiesDirty.value) {
    Object.assign(settingsDraft, copyProperties(metadata.value))
  }
})
// 外部 metadata 变更时，仅在设置草稿尚未偏离上次基线时同步，避免覆盖用户未保存的表单输入。
watch(
  metadata,
  (value) => {
    if (sameProperties(settingsDraft, propertiesBaseline)) {
      Object.assign(settingsDraft, copyProperties(value))
    }
    propertiesBaseline = copyProperties(value)
  },
  { deep: true },
)

const richEditor = useTemplateRef('richEditor')
const headings = shallowRef<EditorHeading[]>([])
let headingPositions: EditorHeading[] = []
const activeId = ref('')
const contentCollapsedIds = shallowRef(new Set<string>())
const tocCollapsedIds = shallowRef(new Set<string>())
const headingTree = computed<ReturnType<typeof editorHeadingTree>>((previous) =>
  editorHeadingTree(headings.value, previous),
)
const links = computed(() => visibleToc(headingTree.value, new Set(), new Set()))
const visibleIds = computed(
  () =>
    new Set(
      visibleToc(headingTree.value, contentCollapsedIds.value, tocCollapsedIds.value).map(
        (link) => link.id,
      ),
    ),
)
function toggleToc(id: string) {
  const next = new Set(tocCollapsedIds.value)
  if (next.has(id)) {
    next.delete(id)
  } else {
    next.add(id)
  }
  tocCollapsedIds.value = next
}
const minimumDepth = computed(() => Math.min(6, ...headings.value.map((heading) => heading.depth)))
provide(CANVAS_CODE_INPUT, mountCanvasCodeMirror)
const markdownOptions = createCanvasMarkdownOptions()
const extensions = CANVAS_EDITOR_EXTENSIONS.map((extension) => {
  if (extension === PreservedCodeBlock) {
    return PreservedCodeBlock.extend({
      addNodeView() {
        const native = canvasNodeViewRenderer(ImmersiveCode, {
          stopEvent: stopImmersiveControlEvent,
        })
        return canvasCodeInputRenderer(native)
      },
    })
  }
  if (extension.name === 'image') {
    return (extension as TiptapNode).extend({
      addNodeView: () =>
        canvasNodeViewRenderer(ImmersiveImage, { stopEvent: stopImmersiveControlEvent }),
    })
  }
  if (extension.name === 'preservedMathBlock' || extension.name === 'preservedMathInline') {
    return (extension as TiptapNode).extend({
      draggable: false,
      addInputRules() {
        return this.type.isInline
          ? [
              nodeInputRule({
                find: /(?<![\\$])\$(?!\$)(?:\\.|[^$\n])+?\$(?!\$)$/,
                type: this.type,
                getAttributes: (match) => ({ source: match[0] }),
              }),
            ]
          : []
      },
      addNodeView: () =>
        canvasNodeViewRenderer(ImmersiveMath, { stopEvent: stopImmersiveControlEvent }),
    })
  }
  return extension
})
const rejection = shallowRef<ImmersiveRejection>()
let lastRejection = ''
// Markdown 结构护栏拒绝非法编辑时按原因去重弹出错误提示，并提供跳转定位，不改写原文。
function rejectEdit(failure: ImmersiveRejection) {
  rejection.value = failure
  if (failure.reason !== lastRejection) {
    toast.add({
      id: 'immersive-edit-rejection',
      duration: 4500,
      actions: [{ label: '定位内容', onClick: inspectRejection }],
      title: '无法完成本次编辑',
      description: failure.reason + ' 操作已取消，原文未被修改。',
      color: 'error',
    })
    lastRejection = failure.reason
  }
}
function clearRejection() {
  toast.remove('immersive-edit-rejection')
  rejection.value = undefined
  lastRejection = ''
}
function inspectRejection() {
  void navigatePosition(rejection.value?.position ?? 1)
}
const editorExtensions = [
  CanvasNodePositions,
  Extension.create({
    name: 'canvasMarkdownClipboard',
    priority: 1100,
    addProseMirrorPlugins() {
      return [
        canvasMarkdownClipboard(this.editor, {
          resources: () => props.resources ?? [],
          pendingChanged: (pending) => {
            pastePending.value = pending
          },
          notice: (description) =>
            toast.add({ title: 'Markdown 粘贴未完成', description, color: 'warning' }),
        }),
      ]
    },
  }),
  Extension.create({
    name: 'canvasInitialization',
    addProseMirrorPlugins: () => [
      canvasInitializationGuard(() => !ready.value),
      recoveryPlugin(() => (ready.value ? (props.resources ?? []) : [])),
    ],
  }),
  Markdown.configure(markdownOptions),
  ...extensions,
  ImmersiveChapters.configure({
    notice: (description) => toast.add({ title: '章节未折叠', description, color: 'warning' }),
  }),
  ImmersiveDecorations.configure({ ready: () => false }),
  CanvasCodeSelection,
  ImmersiveSelection,
  CanvasSearchHistory.configure({ scrollRoot: () => canvasPane.value }),
  ImmersiveDragScroll,
  ImmersiveParagraphInput.configure({
    notice: (description) =>
      toast.add({ title: 'Markdown 格式限制', description, color: 'warning' }),
  }),
  ImmersiveTabBoundary,
  ImmersiveMarkdownGuard.configure({ reject: rejectEdit, roundtrip: false }),
]
let identity = 0
let frame = 0
const toolbarItems: EditorToolbarItem[][] = [
  [
    { kind: 'mark', mark: 'bold', icon: 'i-lucide-bold', tooltip: { text: '加粗' } },
    { kind: 'mark', mark: 'italic', icon: 'i-lucide-italic', tooltip: { text: '斜体' } },
    { kind: 'mark', mark: 'strike', icon: 'i-lucide-strikethrough', tooltip: { text: '删除线' } },
    {
      icon: 'i-lucide-link',
      tooltip: { text: '链接' },
      onClick: () => {
        if (editor.value) {
          openImmersiveLink(editor.value)
        }
      },
    },
    { kind: 'mark', mark: 'code', icon: 'i-lucide-code', tooltip: { text: '行内代码' } },
  ],
  [
    {
      icon: 'i-lucide-heading',
      items: [1, 2, 3, 4, 5, 6].map((level) => ({
        kind: 'heading' as const,
        level: level as 1 | 2 | 3 | 4 | 5 | 6,
        label: '标题 ' + level,
      })),
    },
  ],
  [
    { kind: 'bulletList', icon: 'i-lucide-list' },
    { kind: 'blockquote', icon: 'i-lucide-quote' },
    { kind: 'undo', icon: 'i-lucide-undo-2' },
    { kind: 'redo', icon: 'i-lucide-redo-2' },
  ],
]
function insertTouchBlock() {
  if (!editor.value?.isEditable) {
    return
  }
  const resolved = editor.value.state.selection.$from
  openImmersiveMenu(editor.value, resolved.depth ? resolved.before(1) : 0)
}

// 1. 目录读取编辑器现有文档，不为标题另外解析 Markdown；普通输入不更新目录树。
function updateHeadings({ transaction }: { transaction?: Transaction } = {}) {
  if (
    !editor.value ||
    !ready.value ||
    (transaction && !transaction.docChanged && !transaction.getMeta(IMMERSIVE_CHAPTER_KEY))
  ) {
    return
  }
  const chapterState = immersiveChapters(editor.value.state)
  if (chapterState && contentCollapsedIds.value !== chapterState.collapsed) {
    contentCollapsedIds.value = chapterState.collapsed
  }
  const next =
    chapterState?.chapters ??
    collectEditorHeadings(
      editor.value.state.doc,
      headingPositions,
      transaction?.mapping,
      () => 'editor-heading-' + ++identity,
    )
  headingPositions = next
  if (transaction?.getMeta(IMMERSIVE_CHAPTER_KEY)) {
    followPage()
  }
  presentOutline(transaction)
}
let outlineTimer: ReturnType<typeof setTimeout> | undefined
function presentOutline(transaction?: Transaction) {
  clearTimeout(outlineTimer)
  // 输入阶段只同步正确的位置；目录文字和高亮等用户暂未操作的界面，等短暂停顿再更新。
  // 点击、选区、格式命令和章节折叠仍立即反馈，不延迟 PM 文档、选区或撤销事务。
  if (transaction?.docChanged && transaction.getMeta('immersive-plain-text')) {
    outlineTimer = setTimeout(renderOutline, 160)
  } else {
    renderOutline()
  }
}
function renderOutline() {
  outlineTimer = undefined
  const next = headingPositions
  if (
    next.length !== headings.value.length ||
    next.some((heading, index) => {
      const previous = headings.value[index]
      return (
        heading.id !== previous?.id ||
        heading.text !== previous.text ||
        heading.depth !== previous.depth
      )
    })
  ) {
    headings.value = next
  }
  const position = editor.value?.state.selection.from ?? 0
  activeId.value = headingPositions.findLast((heading) => heading.position <= position)?.id ?? ''
}
function selectHeading({ transaction }: { transaction?: Transaction } = {}) {
  // 内容事务已由 updateHeadings 安排一次呈现，不再因同次 selectionUpdate 重复安排。
  if (!transaction?.docChanged) {
    presentOutline(transaction)
  }
}
onBeforeUnmount(() => clearTimeout(outlineTimer))
watch(
  () => richEditor.value?.editor,
  (instance, _, cleanup) => {
    clearTimeout(outlineTimer)
    canvas.attach(instance ? markRaw(instance) : null)
    if (!editor.value) {
      return
    }
    const current = editor.value
    if (current.isEditable !== isEditing.value) {
      current.setEditable(isEditing.value, false)
    }
    updateHeadings()
    selectHeading()
    const recoverRejection = ({ transaction }: { transaction: Transaction }) => {
      if (rejection.value && (transaction.docChanged || transaction.selectionSet)) {
        clearRejection()
      }
    }
    function syncFailures() {
      failures.value = recoveryKey.getState(current.state)?.rows ?? []
    }
    syncFailures()
    current.on('transaction', syncFailures)
    current.on('transaction', recoverRejection)
    current.on('transaction', updateHeadings)
    current.on('selectionUpdate', selectHeading)
    cleanup(() => {
      current.off('transaction', syncFailures)
      current.off('transaction', recoverRejection)
      current.off('transaction', updateHeadings)
      current.off('selectionUpdate', selectHeading)
    })
  },
)
watch(ready, (value) => {
  if (value) {
    updateHeadings()
    selectHeading()
    followPage()
  }
})
let navigationHighlight: Animation | undefined
// 公式点击直接建立节点选区并由 NodeView 打开输入；不先聚焦长正文又立即转入弹层。
const selectFormula: NonNullable<EditorProps['handleClickOn']> = (
  view,
  _pos,
  node,
  position,
  event,
  direct,
) => {
  if (
    !direct ||
    !view.editable ||
    !node.type.name.startsWith('preservedMath') ||
    event.ctrlKey ||
    event.metaKey
  ) {
    return false
  }
  view.dispatch(
    view.state.tr
      .setSelection(NodeSelection.create(view.state.doc, position))
      .setMeta('pointer', true),
  )
  return true
}
function preserveTocFocus(event: MouseEvent) {
  // 鼠标导航保留正文焦点，避免长文先失焦再恢复光标；键盘导航仍可正常聚焦目录。
  if (event.button === 0 && event.target instanceof Element && event.target.closest('a')) {
    event.preventDefault()
  }
}
function alignNavigation(element: Node | null) {
  if (element instanceof HTMLElement && canvasPane.value) {
    const offset =
      element.getBoundingClientRect().top - canvasPane.value.getBoundingClientRect().top - 24
    if (Math.abs(offset) > 1) {
      canvasPane.value.scrollTop += offset
    }
  }
}
async function navigatePosition(position: number) {
  const current = editor.value
  if (!current || !ready.value) {
    return
  }
  navigationHighlight?.cancel()
  // 展开祖先和定位共用一次选区事务；没有折叠祖先时不另外派发空事务。
  current.commands.command((props) => {
    revealImmersivePosition(position)(props)
    props.tr.setSelection(
      TextSelection.near(props.tr.doc.resolve(Math.min(position, props.tr.doc.content.size))),
    )
    return true
  })
  await nextTick()
  const block = current.state.selection.$from.depth ? current.state.selection.$from.before(1) : 0
  const element = current.view.nodeDOM(block)
  alignNavigation(element)
  current.view.focus()
  if (element instanceof HTMLElement) {
    navigationHighlight = highlightImmersivePosition(element)
  }
}
async function navigate(id: string) {
  tocOpen.value = false
  await nextTick()
  const heading = headingPositions.find((item) => item.id === id)
  if (!heading || !editor.value) {
    return
  }
  const currentHeading = headingPositions.find((item) => item.id === id)
  if (!currentHeading) {
    return
  }
  await navigatePosition(currentHeading.position + 1)
  activeId.value = id
}
// 2. 所有模式只监听内部画布；根据实际可见标题更新目录，卸载时释放监听。
function followPage() {
  // 用户转去观察或滚动时，先完成待呈现的目录，再以可见章节决定高亮。
  // 避免输入结束的延时任务随后把高亮拉回旧光标所在章节。
  if (outlineTimer !== undefined) {
    clearTimeout(outlineTimer)
    renderOutline()
  }
  if (frame) {
    return
  }
  frame = requestAnimationFrame(() => {
    frame = 0
    if (!editor.value || !headingPositions.length) {
      return
    }
    const headerHeight = canvasPane.value?.getBoundingClientRect().top ?? 0
    const chapters = immersiveChapters(editor.value.state)
    const visibleHeadings = headingPositions.filter(
      (heading) =>
        !chapters?.chapters.some(
          (chapter) =>
            chapters.collapsed.has(chapter.id) &&
            heading.position >= chapter.bodyFrom &&
            heading.position < chapter.end,
        ),
    )
    if (!visibleHeadings.length) {
      return
    }
    // 按画布顶部偏移二分查找当前最靠下的可见标题，更新目录高亮。
    let low = 0
    let high = visibleHeadings.length - 1
    let current = visibleHeadings[0]!.id
    while (low <= high) {
      const middle = (low + high) >>> 1
      const heading = visibleHeadings[middle]!
      const element = editor.value.view.nodeDOM(heading.position)
      if (
        element instanceof HTMLElement &&
        element.getBoundingClientRect().top <= headerHeight + 32
      ) {
        current = heading.id
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    activeId.value = current
  })
}
watch(
  canvasPane,
  (_, __, cleanup) => {
    const scrollTarget = canvasPane.value
    scrollTarget?.addEventListener('scroll', followPage, { passive: true })
    cleanup(() => scrollTarget?.removeEventListener('scroll', followPage))
  },
  { immediate: true, flush: 'post' },
)
onMounted(() => {
  document.addEventListener('keydown', workbenchKeydown)
  window.addEventListener('beforeunload', beforeUnload)
  barObserver = new ResizeObserver(([entry]) => {
    if (entry && splitRoot.value) {
      splitRoot.value.style.setProperty(
        '--workbench-bar-height',
        entry.borderBoxSize[0]?.blockSize + 'px',
      )
    }
  })
  if (actionBar.value) {
    barObserver.observe(actionBar.value)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', beforeUnload)
  document.removeEventListener('keydown', workbenchKeydown)
  canvas.dispose()
  mathPreviews.dispose()
  navigationHighlight?.cancel()
  barObserver?.disconnect()
  cancelAnimationFrame(frame)
  finishLeave(false)
})
const leaveOpen = ref(false)
let resolveLeave: ((allow: boolean) => void) | undefined
// 路由离开守卫：属性保存或粘贴解析中直接阻止；存在未保存正文或属性改动时弹出确认弹窗并挂起导航。
function requestLeave(): Promise<boolean> {
  // 1. 属性保存或粘贴解析进行中直接拦截，防止半途丢失异步状态。
  if (propertiesSaving.value) {
    toast.add({ title: '正在保存文章属性，请稍候', color: 'neutral' })
    return Promise.resolve(false)
  }
  if (waitForPaste()) {
    return Promise.resolve(false)
  }
  // 2. 正文与属性均无未保存改动时直接放行；已有待确认弹窗时拒绝重复打开。
  if (!dirty.value && !propertiesDirty.value) {
    return Promise.resolve(true)
  }
  if (resolveLeave) {
    return Promise.resolve(false)
  }
  leaveOpen.value = true
  return new Promise((resolve) => {
    resolveLeave = resolve
  })
}
function finishLeave(allow: boolean) {
  leaveOpen.value = false
  resolveLeave?.(allow)
  resolveLeave = undefined
}
// 弹窗选择“保存并离开”：依次保存未保存的属性与正文，两项均落地且无新改动后才放行离开。
async function saveAndLeave() {
  const pendingLeave = resolveLeave
  if (propertiesDirty.value) {
    await applySettings()
  }
  if (propertiesDirty.value) {
    return
  }
  if ((await saveDraft()) && !dirty.value && resolveLeave === pendingLeave) {
    finishLeave(true)
  }
}
onBeforeRouteLeave(requestLeave)
function beforeUnload(event: BeforeUnloadEvent) {
  if (dirty.value || propertiesDirty.value || pastePending.value) {
    event.preventDefault()
    event.returnValue = ''
  }
}
async function exportMarkdown() {
  if (waitForPaste()) {
    return
  }
  try {
    const markdown = await canvas.exportMarkdown()
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = metadata.value.slug.replace(/[^\w-]/g, '-') + '.md'
    anchor.hidden = true
    document.body.append(anchor)
    try {
      anchor.click()
    } finally {
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), BLOG_DOWNLOAD_URL_RELEASE_DELAY_MS)
    }
  } catch (cause) {
    toast.add({
      title: '无法导出',
      description: cause instanceof Error ? cause.message : '转换失败，正文未改变。',
      color: 'error',
    })
  }
}
function acceptResources(resources: DocumentResource[]) {
  if (editor.value) {
    normalizeCanvasResources(
      editor.value,
      new Map(
        resources
          .filter((r) => r.assetId !== null)
          .map((r) => ['asset://' + r.assetId, 'resource://' + r.key]),
      ),
    )
  }
}
const documentSearch = createCanvasSearch({
  editor: () => editor.value,
  scrollRoot: () => canvasPane.value,
  reveal: async (position) => {
    editor.value?.commands.command(revealImmersivePosition(position))
    await nextTick()
  },
})
function failureTarget(node: Node | null, image: boolean) {
  return image ? node : node?.parentElement?.closest('[data-editor-resource-link]')
}
async function locateFailure({ position, image }: Failure) {
  const current = editor.value
  if (!current || !ready.value) {
    return
  }
  if (!isEditing.value) {
    await resumeEditing()
  }
  current.commands.command(revealImmersivePosition(position))
  current.commands.setTextSelection(position)
  await nextTick()
  const target = failureTarget(current.view.nodeDOM(position), image)
  if (!(target instanceof HTMLElement)) {
    return
  }
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  target.animate(
    [{ backgroundColor: 'var(--ui-warning)' }, { backgroundColor: 'transparent' }],
    1100,
  )
  if (image) {
    target.querySelector('button')?.focus({ preventScroll: true })
  } else {
    openImmersiveLink(current)
  }
}
defineExpose({
  failures,
  locateFailure,
  requestLeave,
  retryResources,
  getRevision: () => canvas.saved.revision.value,
  isDirty: () => dirty.value || propertiesDirty.value || pastePending.value,
  isSaving: () => saving.value || propertiesSaving.value || pastePending.value,
  save: saveDraft,
  acceptResources,
})
</script>
<template>
  <main ref="splitRoot" class="site-container site-page blog-reading-page immersive-workbench">
    <div ref="overlayHost" class="workbench-overlays" />
    <div ref="actionBar" class="workbench-actions">
      <div class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <UIcon name="i-lucide-file-pen-line" class="size-4" />
        <span class="font-medium">沉浸写作</span>
        <UBadge color="neutral" variant="subtle" size="sm">{{ stateLabel || '服务器草稿' }}</UBadge>
        <span class="hidden text-xs text-muted sm:inline" role="status">{{
          pastePending ? '正在解析粘贴内容…' : saveStatus
        }}</span>
        <UBadge v-if="dirty" color="warning" variant="subtle" size="sm">正文未保存</UBadge>
        <UBadge v-if="propertiesDirty" color="warning" variant="subtle" size="sm"
          >属性未保存</UBadge
        >
      </div>
      <div
        class="flex flex-wrap items-center gap-1"
        :inert="!ready"
        :class="{ 'opacity-50': !ready }"
      >
        <DocumentSearch
          v-if="isEditing"
          :adapter="documentSearch"
          :replaceable="isEditing"
          :disabled="!ready || pastePending"
        />
        <EditorPerformance v-if="editor" :editor="editor" />
        <input
          ref="fileInput"
          type="file"
          multiple
          hidden
          aria-label="选择本地图片或附件"
          @change="chooseFiles"
        />
        <UButton
          v-if="isEditing"
          icon="i-lucide-paperclip"
          color="neutral"
          variant="ghost"
          aria-label="插入图片或附件"
          @mousedown.prevent
          @click="fileInput?.click()"
        />
        <UButton
          icon="i-lucide-save"
          color="neutral"
          variant="ghost"
          aria-label="保存正文"
          :disabled="!ready || (!dirty && !unsaved)"
          :loading="saving"
          @click="saveDraft"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-download"
          aria-label="导出 Markdown"
          @click="exportMarkdown"
        />
        <UButton
          v-if="compact && isEditing"
          icon="i-lucide-plus"
          color="neutral"
          variant="ghost"
          aria-label="插入内容"
          @click="insertTouchBlock"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-settings-2"
          aria-label="文章设置"
          @click="settingsOpen = true"
        />
        <UButton
          :icon="isEditing ? 'i-lucide-eye' : 'i-lucide-pencil'"
          :loading="preparingReading"
          size="sm"
          @click="toggleEditing"
          >{{ isEditing ? '预览草稿' : '返回编辑' }}</UButton
        >
        <slot
          name="actions"
          :dirty="dirty || propertiesDirty"
          :saving="saving || propertiesSaving"
          :ready="ready && !pastePending"
        />
      </div>
    </div>
    <div class="workbench-panes">
      <div class="canvas-stage">
        <div
          v-if="initializationError || (!hasLoadingHost && !painted)"
          class="canvas-loading-overlay absolute inset-0 z-30 overflow-auto"
          :role="initializationError ? 'alert' : 'status'"
          aria-live="polite"
        >
          <div v-if="initializationError" class="p-6 space-y-4">
            <p>{{ initializationError }}</p>
            <UButton @click="canvas.initialize()">重新加载文档</UButton>
          </div>
          <EditorCanvasLoading
            v-else
            :loaded="loading ? loadedBlocks : undefined"
            :total="loading ? totalBlocks : undefined"
            :phase="loading ? '正在装载文章' : '正在排版正文'"
          />
        </div>
        <section
          ref="canvasPane"
          class="canvas-pane"
          :style="{ '--immersive-canvas-height': canvasHeight + 'px' }"
          aria-label="沉浸正文画布"
          @pointerup="richPointer"
        >
          <BlogArticle
            v-if="!isEditing"
            :title="title || '未命名草稿'"
            :summary="summary"
            :published-at="publishedAt"
            :updated-at="updatedAt"
            :markdown="readingMarkdown"
            :resources="resources"
            :scroll-root="canvasPane"
            :shareable="false"
          />
          <article
            v-show="isEditing"
            :inert="!ready"
            :aria-busy="loading"
            class="blog-reading-layout blog-reading-with-header blog-reading-toc-right blog-reading-article blog-article workbench-article"
            :class="{ 'has-desktop-toc': desktopTocVisible }"
          >
            <BlogArticleIntro
              class="blog-reading-title min-w-0"
              :title="title || '未命名草稿'"
              :summary="summary"
              :published-at="publishedAt"
              :updated-at="updatedAt"
              :shareable="false"
            />
            <aside v-if="desktopTocVisible" class="blog-reading-toc">
              <BlogTocResizeHandle side="right" />
              <h2 class="blog-toc-title">本篇目录</h2>
              <BlogTocTree
                :links="links"
                :selected="activeId"
                :minimum-depth="minimumDepth"
                :toc-collapsed-ids="tocCollapsedIds"
                :content-collapsed-ids="contentCollapsedIds"
                :visible-ids="visibleIds"
                :touch-directory="false"
                @toggle="toggleToc"
                @navigate="navigate"
                @mousedown="preserveTocFocus"
              />
            </aside>
            <div class="blog-renderer workbench-body min-w-0">
              <UEditor
                ref="richEditor"
                v-slot="{ editor: currentEditor }"
                v-memo="[isEditing, ready]"
                :model-value="editorDocument"
                content-type="json"
                v-bind="{ injectCSS: false }"
                placeholder="从这里开始写作，输入 / 插入内容"
                :markdown="markdownOptions"
                :starter-kit="CANVAS_STARTER_KIT"
                :extensions="editorExtensions"
                :editable="isEditing"
                :image="false"
                :mention="false"
                :editor-props="{
                  attributes: {
                    'aria-label': '直接编辑文章正文',
                    spellcheck: 'false',
                    writingsuggestions: 'false',
                  },
                  handleClickOn: selectFormula,
                  handlePaste: (_view, event) => {
                    const files = Array.from(event.clipboardData?.files ?? [])
                    if (!files.length) {
                      return false
                    }
                    event.preventDefault()
                    return insertFiles(files)
                  },
                  handleDrop: (view, event, moved) => {
                    const files = Array.from(event.dataTransfer?.files ?? [])
                    if (moved || view.dragging || !files.length) {
                      return false
                    }
                    event.preventDefault()
                    const position = view.posAtCoords({ left: event.clientX, top: event.clientY })
                    if (position) {
                      view.dispatch(
                        view.state.tr.setSelection(
                          TextSelection.near(view.state.doc.resolve(position.pos)),
                        ),
                      )
                    }
                    return insertFiles(files)
                  },
                }"
                :ui="{
                  root: 'immersive-editor-root',
                  content: 'min-w-0',
                  base: 'blog-renderer min-h-80 focus:outline-none',
                }"
              >
                <EditorImmersiveTools
                  :editor="currentEditor"
                  :enabled="isEditing && ready"
                  :toolbar-items="toolbarItems"
                />
              </UEditor>
              <button
                v-if="isEditing && ready"
                type="button"
                class="canvas-tail"
                aria-label="在文末继续输入"
                @click="continueAtEnd"
              />
              <p class="workbench-end text-xs text-muted">
                {{ pastePending ? '正在解析粘贴内容…' : saveStatus }}
              </p>
            </div>
          </article>
        </section>
        <UButton
          v-if="isEditing && !desktopTocVisible"
          class="workbench-mobile-toc"
          icon="i-lucide-list-tree"
          color="neutral"
          variant="outline"
          aria-label="打开文章目录"
          @click="tocOpen = true"
        />
        <USlideover
          v-model:open="tocOpen"
          :portal="false"
          :modal="false"
          :overlay="false"
          :transition="false"
          side="left"
          title="本篇目录"
          :content="{
            onCloseAutoFocus: (event: Event) => event.preventDefault(),
          }"
          :ui="{ content: 'immersive-local-toc z-30 shadow-lg', body: 'min-h-0 overflow-auto' }"
        >
          <template #body
            ><BlogTocTree
              :links="links"
              :selected="activeId"
              :minimum-depth="minimumDepth"
              :toc-collapsed-ids="tocCollapsedIds"
              :content-collapsed-ids="contentCollapsedIds"
              :visible-ids="visibleIds"
              :touch-directory="false"
              @toggle="toggleToc"
              @navigate="navigate"
              @mousedown="preserveTocFocus"
          /></template>
        </USlideover>
      </div>
    </div>

    <UModal
      v-model:open="settingsOpen"
      title="文章设置"
      description="文章属性单独保存，不会提交或转换正在编辑的正文。"
      :ui="{ content: 'sm:max-w-2xl' }"
    >
      <template #body>
        <UForm
          ref="settingsForm"
          :state="settingsDraft"
          :validate="validateMetadata"
          class="space-y-5"
          @submit="applySettings"
        >
          <UAlert
            v-if="propertiesError"
            color="error"
            title="文章属性未保存"
            :description="propertiesError"
          />
          <div class="flex items-center justify-between">
            <span class="text-sm text-muted">文章状态</span
            ><UBadge color="neutral" variant="subtle">{{ stateLabel || '服务器草稿' }}</UBadge>
          </div>
          <BlogPropertiesFields
            :model-value="{ ...settingsDraft, tagIds: settingsDraft.tagIds ?? [] }"
            :tags="tags ?? []"
            :slug-locked="slugLocked"
            :disabled="propertiesSaving"
            @update:model-value="Object.assign(settingsDraft, $event)"
          />
          <div class="space-y-3 border-t border-default pt-4">
            <UCheckbox
              v-model="remoteRights"
              label="已确认远程图片与附件的使用权"
              description="用于正文保存时处理远程资源，不作为文章属性提交。"
            />
          </div>
          <div class="flex justify-end gap-2 border-t border-default pt-4">
            <UButton
              type="button"
              color="neutral"
              variant="ghost"
              :disabled="propertiesSaving"
              @click="cancelSettings"
              >取消</UButton
            ><UButton type="submit" :loading="propertiesSaving" :disabled="!propertiesDirty"
              >保存属性</UButton
            >
          </div>
        </UForm>
      </template>
    </UModal>
    <UModal
      :open="leaveOpen"
      title="有未保存修改"
      description="离开前可以保存当前草稿，或明确放弃未保存修改。"
      :dismissible="false"
      @update:open="
        (open) => {
          if (!open) {
            finishLeave(false)
          }
        }
      "
    >
      <template v-if="propertiesError" #body>
        <UAlert color="error" title="文章属性未保存" :description="propertiesError" />
      </template>
      <template #footer>
        <UButton :disabled="saving || propertiesSaving" @click="saveAndLeave">保存并离开</UButton>
        <UButton
          color="error"
          variant="soft"
          :disabled="saving || propertiesSaving"
          @click="finishLeave(true)"
          >放弃并离开</UButton
        >
        <UButton color="neutral" variant="ghost" @click="finishLeave(false)">取消</UButton>
      </template>
    </UModal>
  </main>
</template>
<style scoped>
.canvas-loading-overlay {
  background: var(--site-bg);
}
.workbench-body :deep(.immersive-chapter-toggle) {
  display: inline-flex;
  vertical-align: middle;
  margin-inline-start: 0.25rem;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  opacity: 0;
  pointer-events: none;
  user-select: none;
  padding: 0.25rem;
  border: 0;
  border-radius: 0.375rem;
  color: var(--ui-text-muted);
  background: transparent;
  cursor: pointer;
}
.workbench-body :deep(:is(h1, h2, h3, h4, h5, h6):hover .immersive-chapter-toggle),
.workbench-body :deep(:is(h1, h2, h3, h4, h5, h6):focus-within .immersive-chapter-toggle) {
  opacity: 1;
  pointer-events: auto;
}
@media (hover: none) {
  .workbench-body :deep(.immersive-chapter-toggle) {
    opacity: 1;
    pointer-events: auto;
  }
}
.workbench-body :deep(.canvas-alert) {
  margin-block: 1.25rem;
  padding: 0.75rem 1rem;
  border-inline-start: 3px solid var(--ui-primary);
  background: color-mix(in srgb, var(--ui-primary) 6%, transparent);
}
.workbench-body :deep(.canvas-alert::before) {
  content: attr(data-canvas-alert);
  display: block;
  margin-bottom: 0.5rem;
  color: var(--ui-primary);
  font-weight: 600;
  font-size: 0.875rem;
}
.workbench-body :deep(.canvas-alert[data-canvas-alert='WARNING']),
.workbench-body :deep(.canvas-alert[data-canvas-alert='CAUTION']) {
  border-inline-start-color: var(--ui-warning);
}
.workbench-body :deep(.immersive-chapter-toggle:hover) {
  background: var(--ui-bg-elevated);
  color: var(--ui-text);
}
.workbench-body :deep(.immersive-chapter-toggle:focus-visible) {
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}
.workbench-body :deep(.immersive-chapter-toggle svg) {
  width: 1rem;
  height: 1rem;
}

.canvas-stage :deep(.immersive-local-toc) {
  position: absolute !important;
  inset: 0 auto 0 0 !important;
  width: min(22rem, 100%) !important;
}
.canvas-stage {
  position: relative;
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.workbench-body :deep(.immersive-selected-block::selection),
.workbench-body :deep(.immersive-selected-block *::selection) {
  background: transparent;
}
.workbench-body :deep(.immersive-column-edge) {
  box-shadow: inset 0 3px var(--site-accent);
}
.workbench-body :deep(.immersive-row-edge) {
  box-shadow: inset 3px 0 var(--site-accent);
}
.workbench-body :deep(.immersive-table-selected) {
  border-color: color-mix(in srgb, var(--site-accent) 40%, var(--ui-border));
}
.workbench-body :deep(.selectedCell) {
  background: color-mix(in srgb, var(--site-accent) 14%, transparent);
}

.immersive-workbench {
  --workbench-bar-height: 4.5rem;
  flex: 1;
  min-height: 0;
  max-width: none;
  padding-block: 0;
  display: flex;
  flex-direction: column;
}
.workbench-overlays {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 50;
}
.workbench-panes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}
.workbench-actions {
  position: relative;
  flex: 0 0 auto;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  padding-block: 0.85rem;
  margin-bottom: 0;
  background: var(--site-bg);
  border-bottom: 1px solid var(--ui-border);
}
.workbench-article {
  position: relative;
}
.canvas-pane {
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: auto;
  padding: clamp(0.85rem, 2vw, 2rem);
  overflow-anchor: none;
}
.workbench-body :deep(.immersive-editor-root) {
  border: 0;
  border-radius: 0;
  background: transparent;
}
.workbench-body :deep(.tiptap) {
  position: relative;
  word-wrap: break-word;
  white-space: break-spaces;
  font-variant-ligatures: none;
  font-feature-settings: 'liga' 0;
  padding: 0;
  font-size: inherit;
  line-height: inherit;
}
/* 保留编辑器的基础排版/间隙光标；选区失焦不通过通配选择器改变整篇后代样式。 */
.workbench-body :deep(.tiptap [contenteditable='false']) {
  white-space: normal;
}
.workbench-body :deep(.tiptap [contenteditable='false'] [contenteditable='true']) {
  white-space: pre-wrap;
}
.workbench-body :deep(img.ProseMirror-separator) {
  display: inline !important;
  border: 0 !important;
  margin: 0 !important;
  width: 0 !important;
  height: 0 !important;
}
.workbench-body :deep(.ProseMirror-gapcursor) {
  display: none;
  pointer-events: none;
  position: absolute;
  margin: 0;
}
.workbench-body :deep(.ProseMirror-gapcursor::after) {
  content: '';
  display: block;
  position: absolute;
  top: -2px;
  width: 20px;
  border-top: 1px solid currentColor;
  animation: canvas-caret-blink 1.1s steps(2, start) infinite;
}

.workbench-body :deep(.ProseMirror-focused .ProseMirror-gapcursor) {
  display: block;
}
@keyframes canvas-caret-blink {
  to {
    visibility: hidden;
  }
}
/* 原生内容块独立布局，折叠/公式切换不反复排版其他块；完整 DOM 和原生选区保持。 */
.workbench-body :deep(.tiptap > :not(.ProseMirror-widget):not(.ProseMirror-gapcursor)) {
  contain: layout style;
}
.workbench-body :deep(.immersive-chapter-hidden) {
  display: none !important;
}
.workbench-body :deep(.tiptap > :first-child) {
  margin-top: 0;
}
.workbench-body :deep(.tiptap :is(h1, h2, h3, h4, h5, h6)) {
  position: relative;
  scroll-margin-top: 1rem;
}
.canvas-tail {
  display: block;
  width: 100%;
  height: 5rem;
  cursor: text;
}
.canvas-tail:focus-visible {
  outline: 1px solid var(--ui-primary);
  outline-offset: -2px;
}
.workbench-body :deep(.tiptap pre code),
.workbench-body :deep(.tiptap pre code span) {
  border: 0;
  outline: none;
  box-shadow: none;
  background: transparent;
}
.workbench-body :deep(.tableWrapper) {
  max-width: 100%;
  overflow: auto;
}
.workbench-body :deep(table) {
  width: 100%;
  border-collapse: collapse;
}
.workbench-body :deep(th),
.workbench-body :deep(td) {
  border: 1px solid var(--ui-border);
  padding: 0.65rem 0.85rem;
  min-width: 5rem;
}
.workbench-body :deep(th) {
  background: var(--ui-bg-elevated);
}
.workbench-body :deep(ul:has(> li[data-checked])) {
  list-style: none;
  padding-left: 0;
}
.workbench-body :deep(li[data-checked]) {
  display: flex;
  align-items: baseline;
  gap: 0.65rem;
}
.workbench-body :deep(li[data-checked] > div) {
  min-width: 0;
  flex: 1;
}
.workbench-body :deep(li[data-checked] p) {
  margin-block: 0.25rem;
}
.workbench-body :deep(.immersive-selected-block),
.workbench-body :deep(.ProseMirror-selectednode) {
  outline: 2px solid var(--site-accent);
  outline-offset: 3px;
  background-color: color-mix(in srgb, var(--site-accent) 10%, transparent);
  border-radius: 0.4rem;
}
.workbench-body :deep(.immersive-math-node.ProseMirror-selectednode),
.workbench-body :deep(.immersive-math-node.immersive-selected-block) {
  outline: none;
  background: transparent;
  border-radius: 0;
}
.workbench-mobile-toc {
  position: absolute;
  top: 0.75rem;
  right: 1rem;
  width: 2.5rem;
  height: 2.5rem;
  z-index: 5;
}
.workbench-end {
  margin-top: 4rem;
  padding-top: 1.5rem;
  border-top: 1px solid var(--ui-border);
}
.workbench-article > .blog-reading-toc {
  top: 1rem;
}
.workbench-article :deep(.blog-toc-scroll) {
  max-height: max(6rem, calc(var(--immersive-canvas-height) - 3rem));
}
.workbench-article > .blog-reading-title {
  max-width: none;
  padding-inline-end: 0;
}
.workbench-article {
  display: block;
}
.workbench-article.has-desktop-toc {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--blog-toc-width, 14rem);
  column-gap: 4rem;
}
.workbench-article.has-desktop-toc > .blog-reading-title {
  grid-area: 1 / 1 / 2 / -1;
  padding-inline-end: 0;
}
.workbench-article.has-desktop-toc > .workbench-body {
  grid-area: 2 / 1;
  margin-top: 3rem;
}
.workbench-article.has-desktop-toc > .blog-reading-toc {
  grid-area: 2 / 2;
  margin-top: 3rem;
  justify-self: stretch;
  border: 0;
  border-inline-start: 1px solid var(--ui-border);
  padding: 0 0 0 0.75rem;
}

@media (max-width: 1199px) {
  .workbench-article > .workbench-body {
    margin-top: 3rem;
  }
}
@media (max-width: 599px) {
  .canvas-pane {
    padding-inline: 0;
  }
  .workbench-actions {
    gap: 0.5rem;
  }
  .workbench-actions > div:last-child {
    margin-left: auto;
  }
}
.canvas-pane {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--ui-text-muted) 28%, transparent) transparent;
  scrollbar-gutter: stable;
}
/* scrollbar-color 会继承到整篇正文。悬浮时改变它会使长文中的公式/代码全部重新计算样式。 */
.canvas-pane::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}
.canvas-pane::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--ui-text-muted) 35%, transparent);
  border-radius: 1rem;
}
.workbench-body :deep(.failed-resource) {
  background: color-mix(in srgb, var(--ui-warning) 14%, transparent);
  color: var(--ui-warning);
}
.workbench-body :deep(.failed-resource)::before {
  content: '● ';
  font-size: 0.7em;
}
</style>
