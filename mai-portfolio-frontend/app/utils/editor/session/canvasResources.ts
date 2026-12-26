import { marked } from 'marked'
import type { DocumentResource } from '../../../api/blogs'
import type { InjectionKey } from 'vue'
import type { Editor, JSONContent } from '@tiptap/core'

/** 只接收当前编辑会话自己持有的预览地址，绝不放宽公开阅读器的 URL 规则。 */
export const CANVAS_RESOURCE_PREVIEW: InjectionKey<(uri: string) => string | undefined> =
  Symbol('canvas-resource-preview')
export const CANVAS_RESOURCE_NORMALIZATION = 'canvas-resource-normalization'
// 沿用已生成的临时引用格式；与已删除的演示路由无关，保存前仍须上传换成稳定身份。
const PENDING_PREFIX = 'resource://showcase-pending-'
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
  pending: string
  stable: string
  preview?: string
  ready: boolean
  preparing?: Promise<void>
}

function visitReferences(document: JSONContent, replace: (uri: string) => string) {
  if (document.type === 'image' && typeof document.attrs?.src === 'string') {
    document.attrs.src = replace(document.attrs.src)
  }
  for (const mark of document.marks ?? []) {
    if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
      mark.attrs.href = replace(mark.attrs.href)
    }
  }
  document.content?.forEach((child) => visitReferences(child, replace))
}

/** 会话只持有文件与临时预览；稳定资源身份由调用方的真实上传入口返回。 */
export function createCanvasResources(upload: (file: File, image: boolean) => Promise<string>) {
  const resources = new Map<string, LocalResource>()
  let disposed = false
  function add(file: File): JSONContent {
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    const id = crypto.randomUUID()
    const image = IMAGE_TYPES.has(file.type)
    const entry: LocalResource = {
      file,
      pending: PENDING_PREFIX + id,
      stable: PENDING_PREFIX + id,
      preview: image ? URL.createObjectURL(file) : undefined,
      ready: false,
    }
    resources.set(entry.pending, entry)
    return image
      ? { type: 'image', attrs: { src: entry.pending, alt: file.name } }
      : {
          type: 'text',
          text: file.name || '附件',
          marks: [{ type: 'link', attrs: { href: entry.pending } }],
        }
  }
  function release(references: string[]) {
    for (const uri of references) {
      const entry = resources.get(uri)
      if (!entry) {
        continue
      }
      resources.delete(entry.pending)
      resources.delete(entry.stable)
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
    const pending = new Set<LocalResource>()
    visitReferences(output, (uri) => {
      const entry = resources.get(uri)
      if (entry) {
        pending.add(entry)
      } else if (uri.startsWith(PENDING_PREFIX)) {
        throw new Error('本地临时资源不属于当前页面，请重新插入文件；正文未保存。')
      }
      return uri
    })
    await Promise.all(
      [...pending].map(async (entry) => {
        if (entry.ready) {
          return
        }
        entry.preparing ??= (async () => {
          entry.stable = await upload(entry.file, IMAGE_TYPES.has(entry.file.type))
          if (disposed) {
            throw new Error('当前编辑页面已经关闭。')
          }
          entry.ready = true
          resources.set(entry.stable, entry)
        })().finally(() => {
          entry.preparing = undefined
        })
        await entry.preparing
      }),
    )
    const replacements = new Map([...pending].map((entry) => [entry.pending, entry.stable]))
    visitReferences(output, (uri) => replacements.get(uri) ?? uri)
    return { document: output, replacements }
  }
  return {
    upload,
    add,
    release,
    prepare,
    preview: (uri: string) => resources.get(uri)?.preview,
    dispose() {
      disposed = true
      release([...resources.keys()])
    },
  }
}

// 同一 URL 可同时作为图片和普通链接，两类引用分别按正文顺序配对。
function submittedReferences(markdown: string) {
  const refs = { IMAGE: [] as string[], ATTACHMENT: [] as string[] }
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === 'image') {
      refs.IMAGE.push(token.href)
    } else if (token.type === 'link') {
      refs.ATTACHMENT.push(token.href)
    }
  })
  return refs
}

function pairReferences(
  target: Map<string, string>,
  before: string[],
  after: string[],
  valid: Set<string>,
) {
  if (before.length !== after.length) {
    return
  }
  before.forEach((src, index) => {
    const reference = after[index]
    if (reference && src !== reference && valid.has(reference)) {
      target.set(src, reference)
    }
  })
}

export function acceptCanvasResources(
  editor: Editor,
  resources: DocumentResource[],
  submitted?: string,
  saved?: string,
) {
  const images = new Map<string, string>()
  const links = new Map<string, string>()
  for (const resource of resources) {
    const target = resource.type === 'IMAGE' ? images : links
    const reference = 'resource://' + resource.key
    if (resource.assetId !== null) {
      target.set('asset://' + resource.assetId, reference)
    }
  }
  // 来源字段可能已脱敏，只认同一次提交和响应中、且在对应类型清单内的稳定引用。
  if (submitted && saved && resources.length) {
    const before = submittedReferences(submitted)
    const after = submittedReferences(saved)
    for (const type of ['IMAGE', 'ATTACHMENT'] as const) {
      const valid = new Set(
        resources.filter((item) => item.type === type).map((item) => 'resource://' + item.key),
      )
      pairReferences(type === 'IMAGE' ? images : links, before[type], after[type], valid)
    }
  }
  normalizeCanvasResources(editor, images, links)
}

/** 只更新仍然存在的资源属性，不拿旧快照替换用户继续编辑的正文，不进入撤销历史。 */
export function normalizeCanvasResources(
  editor: Editor,
  images: Map<string, string>,
  links = images,
) {
  if (!images.size && !links.size) {
    return
  }
  const before = editor.state.doc
  const transaction = editor.state.tr
  transaction.doc.descendants((node, position) => {
    const source = node.type.name === 'image' ? images.get(String(node.attrs.src)) : undefined
    if (source) {
      transaction.setNodeAttribute(position, 'src', source)
    }
    for (const mark of node.marks) {
      const href = mark.type.name === 'link' ? links.get(String(mark.attrs.href)) : undefined
      if (href) {
        transaction.removeMark(position, position + node.nodeSize, mark)
        transaction.addMark(
          position,
          position + node.nodeSize,
          mark.type.create({ ...mark.attrs, href }),
        )
      }
    }
  })
  if (transaction.docChanged) {
    editor.view.dispatch(
      transaction.setMeta('addToHistory', false).setMeta(CANVAS_RESOURCE_NORMALIZATION, true),
    )
    if (editor.state.doc === before) {
      throw new Error('资源引用更新被编辑器拒绝，请重试；当前正文未保存。')
    }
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
