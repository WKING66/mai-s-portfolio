import { DOCUMENT_RESOURCE_REFERENCE_PREFIX as PREFIX } from '../../../constants/blogs'
import { ASSET_REFERENCE_PREFIX } from '../../../constants/assets'
import { shallowReactive, type InjectionKey } from 'vue'
import { isMailLink } from '../../blog/resources'
import type { Editor, JSONContent } from '@tiptap/core'
import type { DocumentResource, ResourceBinding } from '../../../api/blogs'

/** 只接收当前编辑会话自己持有的预览地址，绝不放宽公开阅读器的 URL 规则。 */
export const CANVAS_RESOURCE_PREVIEW: InjectionKey<(uri: string) => string | undefined> =
  Symbol('canvas-resource-preview')
const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
])

interface LocalResource {
  file: File
  reference: string
  preview?: string
  preparing?: Promise<void>
}

function visitReferences(document: JSONContent, replace: (uri: string, image: boolean) => string) {
  if (document.type === 'image' && typeof document.attrs?.src === 'string') {
    document.attrs.src = replace(document.attrs.src, true)
  }
  for (const mark of document.marks ?? []) {
    if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
      mark.attrs.href = replace(mark.attrs.href, false)
    }
  }
  document.content?.forEach((child) => visitReferences(child, replace))
}

function canReleasePreview(item: DocumentResource) {
  return item.type !== 'IMAGE' || (item.status === 'READY' && item.resourceUrl?.startsWith('/api/v1/media/private/'))
}

/** 首次插入分配 UUID，上传只产生绑定输入，不能改写节点和历史。 */
export function createCanvasResources(upload: (file: File, image: boolean) => Promise<string>) {
  // 节点身份保存前后不变。让 NodeView 跟踪 Map 删除，切换预览时无需改写正文。
  const resources = shallowReactive(new Map<string, LocalResource>())
  // 回执随编辑会话存活，删除保存后 Undo 仍可按原键重建绑定。
  const issues = new Map<string, string>()
  const receipts = new Map<string, ResourceBinding>()
  function acknowledge(items: DocumentResource[]) {
    for (const item of items) {
      const { key, type, assetId } = item
      const reference = PREFIX + key
      receipts.set(
        reference,
        assetId && item.bindingStatus === 'READY'
          ? { key, type, kind: 'ASSET', uri: ASSET_REFERENCE_PREFIX + assetId }
          : { key, type, kind: 'UNRESOLVED' },
      )
      if (item.status === 'READY') {
        issues.delete(reference)
      } else {
        issues.set(reference, item.errorMessage || '来源不可用，请重新提供文件或地址')
      }
      // 代理地址暂不可用时保留本地预览，下一次有效回执或会话销毁再释放。
      if (canReleasePreview(item)) {
        release([reference])
      }
    }
  }

  function registerPaste(document: JSONContent) {
    visitReferences(document, (uri, image) => {
      if (uri.startsWith(PREFIX) || (!image && (isMailLink(uri) || /^(?:https?:\/\/|#|\/)/i.test(uri)))) {
        return uri
      }
      const key = crypto.randomUUID()
      const type = image ? 'IMAGE' : 'ATTACHMENT'
      const reference = PREFIX + key
      receipts.set(
        reference,
        image && /^https?:\/\//i.test(uri)
          ? { key, type, kind: 'REMOTE', uri }
          : { key, type, kind: 'UNRESOLVED' },
      )
      return reference
    })
    return document
  }
  let disposed = false
  function add(file: File): JSONContent {
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    if (resources.size >= 50) {
      throw new Error('待上传文件过多，请先保存。')
    }
    const id = crypto.randomUUID()
    const image = IMAGE_TYPES.has(file.type)
    const entry: LocalResource = {
      file,
      reference: PREFIX + id,
      preview: image ? URL.createObjectURL(file) : undefined,
    }
    resources.set(entry.reference, entry)
    return image
      ? { type: 'image', attrs: { src: entry.reference, alt: file.name } }
      : {
          type: 'text',
          text: file.name || '附件',
          marks: [{ type: 'link', attrs: { href: entry.reference } }],
        }
  }
  function release(references: string[]) {
    for (const uri of references) {
      const entry = resources.get(uri)
      if (!entry) {
        continue
      }
      resources.delete(entry.reference)
      if (entry.preview) {
        URL.revokeObjectURL(entry.preview)
      }
    }
  }
  async function prepare(document: JSONContent) {
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    const output = structuredClone(document)
    const references = new Set<string>()
    visitReferences(output, (uri) => {
      if (uri.startsWith(PREFIX)) {
        references.add(uri)
      }
      return uri
    })
    const resourceBindings = await Promise.all([...references].map(prepareReference))
    return { document: output, resourceBindings }
  }

  async function prepareReference(reference: string) {
    const entry = resources.get(reference)
    if (entry && !receipts.has(reference)) {
      entry.preparing ??= uploadFile(entry).finally(() => {
        entry.preparing = undefined
      })
      await entry.preparing
    }
    const binding = receipts.get(reference)
    if (!binding) {
      throw new Error('资源不属于当前页面，请重新插入文件。')
    }
    return binding
  }

  async function uploadFile(entry: LocalResource) {
    const image = IMAGE_TYPES.has(entry.file.type)
    const uri = await upload(entry.file, image)
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    receipts.set(entry.reference, {
      key: entry.reference.slice(PREFIX.length),
      type: image ? 'IMAGE' : 'ATTACHMENT',
      kind: 'ASSET',
      uri,
    })
  }
  return {
    issues,
    acknowledge,
    registerPaste,
    add,
    release,
    prepare,
    preview: (uri: string) => resources.get(uri)?.preview,
    dispose() {
      issues.clear()
      receipts.clear()
      disposed = true
      release([...resources.keys()])
    },
  }
}

export function insertCanvasFiles(
  editor: Editor,
  resources: ReturnType<typeof createCanvasResources>,
  files: File[],
) {
  if (!editor.isEditable || editor.isActive('codeBlock') || !files.length) {
    return false
  }
  const content = files.flatMap((file, index) => {
    const node = resources.add(file)
    return index ? [{ type: 'text', text: ' ' }, node] : [node]
  })
  const references: string[] = []
  content.forEach((node) =>
    visitReferences(node, (uri) => {
      references.push(uri)
      return uri
    }),
  )
  try {
    const before = editor.state.doc
    const inserted = editor.commands.insertContent(content) && editor.state.doc !== before
    if (!inserted) {
      resources.release(references)
    }
    return inserted
  } catch (cause) {
    resources.release(references)
    throw cause
  }
}
