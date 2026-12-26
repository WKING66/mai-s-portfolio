import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { closeHistory } from '@tiptap/pm/history'
import type { InjectionKey } from 'vue'
import type { DocumentResource } from '../../../api/blogs'
import { safeBlogUrl } from '../../blog/resources'

export const REPAIR_UPLOAD: InjectionKey<(file: File, image: boolean) => Promise<string>> =
  Symbol('repair-upload')
export interface Failure {
  resource: DocumentResource
  position: number
  image: boolean
}

export function validRepairPath(path: string) {
  if (!safeBlogUrl(path, true)) {
    return false
  }
  if (path.startsWith('/')) {
    return true
  }
  try {
    return /^https?:\/\//i.test(path) && Boolean(new URL(path).hostname)
  } catch {
    return false
  }
}

// 同一资源只列一行，修复第一处后自动指向下一处；正文标记覆盖所有引用。
function scan(doc: Node, resources: DocumentResource[]) {
  const failed = new Map(
    resources.filter((r) => r.status !== 'READY').map((r) => ['resource://' + r.key, r]),
  )
  const rows = new Map<string, Failure>()
  const marks: Decoration[] = []
  function record(uri: string, position: number, image: boolean) {
    const resource = failed.get(uri)
    if (resource && !rows.has(uri)) {
      rows.set(uri, { resource, position, image })
    }
    return resource
  }
  if (failed.size) {
    doc.descendants((node, position) => {
      if (node.type.name === 'image') {
        record(node.attrs.src, position, true)
      }
      for (const mark of node.marks) {
        if (mark.type.name === 'link' && record(mark.attrs.href, position, false)) {
          marks.push(
            Decoration.inline(position, position + node.nodeSize, { class: 'failed-resource' }),
          )
        }
      }
    })
  }
  return { rows: [...rows.values()], decorations: DecorationSet.create(doc, marks) }
}

export const recoveryKey = new PluginKey<ReturnType<typeof scan>>('resource-recovery')
export function recoveryPlugin(resources: () => DocumentResource[]) {
  return new Plugin({
    key: recoveryKey,
    state: {
      init: (_, state) => scan(state.doc, resources()),
      apply: (tr, previous) =>
        tr.docChanged || tr.getMeta(recoveryKey) ? scan(tr.doc, resources()) : previous,
    },
    props: { decorations: (state) => recoveryKey.getState(state)?.decorations },
  })
}

export function repairImage(editor: Editor, position: number, src?: string) {
  const before = editor.state.doc
  const tr = closeHistory(editor.state.tr)
  editor.view.dispatch(
    src ? tr.setNodeAttribute(position, 'src', src) : tr.delete(position, position + 1),
  )
  editor.view.dispatch(closeHistory(editor.state.tr))
  return before !== editor.state.doc
}
export function changeLink(
  editor: Editor,
  { from, to }: { from: number; to: number },
  url?: string,
) {
  const before = editor.state.doc
  editor.view.dispatch(closeHistory(editor.state.tr))
  const chain = editor.chain().setTextSelection({ from, to })
  const applied = (url ? chain.setLink({ href: url }) : chain.unsetLink())
    .setTextSelection(to)
    .run()
  editor.view.dispatch(closeHistory(editor.state.tr))
  return applied && editor.state.doc !== before
}
