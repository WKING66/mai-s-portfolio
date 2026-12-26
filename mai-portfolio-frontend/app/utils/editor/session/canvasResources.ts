import type { InjectionKey } from 'vue'
import type { Editor, JSONContent } from '@tiptap/core'
import { DOCUMENT_RESOURCE_REFERENCE_PREFIX as PREFIX } from '../../../constants/blogs'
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
  preview?: string
  preparing?: Promise<void>
}

function visitReferences(document: JSONContent, replace: (uri: string, image: boolean) => string) {
  if (document.type === 'image' && typeof document.attrs?.src === 'string') {
    document.attrs.src = replace(document.attrs.src, true)
  }
  document.marks?.forEach((mark) => {
    if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
      mark.attrs.href = replace(mark.attrs.href, false)
    }
  })
  document.content?.forEach((child) => visitReferences(child, replace))
}

/** 文件和绑定在会话内保留，删除保存后 Undo 仍能复用同一个 UUID。 */
export function createCanvasResources(
  upload: (file: File, image: boolean, key: string) => Promise<number>,
) {
  const files = new Map<string, LocalResource>()
  const bindings = new Map<string, ResourceBinding>()
  const remote = new Map<string, string>()
  let disposed = false

  function accept(resources: DocumentResource[]) {
    for (const { key, assetId, type } of resources) {
      // 失败回执只保留占位身份，撤销时不能自动重抓。
      bindings.set(PREFIX + key, assetId ? { key, assetId, type } : { key, type })
    }
  }

  function add(file: File): JSONContent {
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    const uri = PREFIX + crypto.randomUUID()
    const image = IMAGE_TYPES.has(file.type)
    files.set(uri, { file, preview: image ? URL.createObjectURL(file) : undefined })
    return image
      ? { type: 'image', attrs: { src: uri, alt: file.name } }
      : { type: 'text', text: file.name || '附件', marks: [{ type: 'link', attrs: { href: uri } }] }
  }

  function release(references: string[]) {
    for (const uri of references) {
      const preview = files.get(uri)?.preview
      if (preview) {
        URL.revokeObjectURL(preview)
      }
      files.delete(uri)
      bindings.delete(uri)
    }
  }

  async function prepareFile(uri: string, entry: LocalResource) {
    const image = IMAGE_TYPES.has(entry.file.type)
    const key = uri.slice(PREFIX.length)
    const assetId = await upload(entry.file, image, key)
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    bindings.set(uri, {
      key,
      type: image ? 'IMAGE' : 'ATTACHMENT',
      assetId,
    })
  }

  // 只有本次会话仍有原始地址的失败图片，才能在重新授权后换新 UUID。
  function authorizeRemoteImages() {
    for (const [url, uri] of remote) {
      const binding = bindings.get(uri)
      if (binding && !binding.assetId && !binding.remoteUrl) {
        remote.delete(url)
      }
    }
  }

  function remoteImage(url: string) {
    const existing = remote.get(url)
    if (existing) {
      return existing
    }
    const key = crypto.randomUUID()
    const uri = PREFIX + key
    remote.set(url, uri)
    bindings.set(uri, { key, type: 'IMAGE', remoteUrl: url })
    return uri
  }

  async function prepare(document: JSONContent) {
    if (disposed) {
      throw new Error('当前编辑页面已经关闭。')
    }
    const output = structuredClone(document)
    const active = new Set<string>()
    visitReferences(output, (uri, image) => {
      const ref = image && /^https?:\/\//i.test(uri) ? remoteImage(uri) : uri
      if (ref.startsWith(PREFIX)) {
        active.add(ref)
      }
      return ref
    })
    await Promise.all(
      [...active].map(async (uri) => {
        const entry = files.get(uri)
        if (entry && !bindings.has(uri)) {
          entry.preparing ??= prepareFile(uri, entry).finally(() => {
            entry.preparing = undefined
          })
          await entry.preparing
        }
      }),
    )
    const resourceBindings = [...active].flatMap((uri) => bindings.get(uri) ?? [])
    return { document: output, resourceBindings }
  }

  return {
    add,
    accept,
    authorizeRemoteImages,
    release,
    prepare,
    preview: (uri: string) => files.get(uri)?.preview,
    dispose() {
      disposed = true
      release([...files.keys()])
      bindings.clear()
      remote.clear()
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
