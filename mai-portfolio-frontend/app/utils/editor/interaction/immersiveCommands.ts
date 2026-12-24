import type { Editor, ChainedCommands } from '@tiptap/core'
import { PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { isHistoryTransaction } from '@tiptap/pm/history'
import { immersiveInsertionProblem, immersiveDocumentProblem } from './immersiveCapabilities'
import type { Node } from '@tiptap/pm/model'

/** 图片可以位于段落中，但段落包装不代表图片可以转换成文本标题。 */
export function canConvertImmersiveTextBlock(node: Node | null) {
  if (!node || !['paragraph', 'heading'].includes(node.type.name)) {
    return false
  }
  let hasImage = false
  node.descendants((child) => {
    hasImage ||= child.type.name === 'image'
    return !hasImage
  })
  return !hasImage
}

export interface ImmersiveMenuTarget {
  kind: 'block' | 'slash' | 'line'
  from: number
  to: number
  query: string
}
export interface ImmersiveCommandItem {
  kind: string
  label: string
  icon: string
  aliases: string[]
  level?: 1 | 2 | 3 | 4 | 5 | 6
  alertKind?: string
}
export const IMMERSIVE_MENU_KEY = new PluginKey<ImmersiveMenuTarget | null>(
  'immersive-command-menu',
)
export const IMMERSIVE_COMMANDS: ImmersiveCommandItem[] = [
  { kind: 'paragraph', label: '正文', icon: 'i-lucide-text', aliases: ['text', 'paragraph'] },
  ...([1, 2, 3, 4, 5, 6] as const).map((level) => ({
    kind: 'heading',
    level,
    label: '标题 ' + level,
    icon: 'i-lucide-heading',
    aliases: ['h' + level, 'heading' + level],
  })),
  { kind: 'bulletList', label: '无序列表', icon: 'i-lucide-list', aliases: ['list', 'ul'] },
  { kind: 'orderedList', label: '有序列表', icon: 'i-lucide-list-ordered', aliases: ['ol'] },
  { kind: 'blockquote', label: '引用', icon: 'i-lucide-quote', aliases: ['quote'] },
  ...['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'].map((alertKind) => ({
    kind: 'alert',
    alertKind,
    label: alertKind + ' 提示块',
    icon: 'i-lucide-info',
    aliases: ['alert', alertKind.toLowerCase(), '提示'],
  })),
  { kind: 'codeBlock', label: '代码块', icon: 'i-lucide-code', aliases: ['code'] },
  { kind: 'table', label: '表格', icon: 'i-lucide-table', aliases: ['table'] },
  {
    kind: 'mermaid',
    label: 'Mermaid 图表',
    icon: 'i-lucide-git-branch',
    aliases: ['mermaid', '图表', '流程图'],
  },
  { kind: 'mathInline', label: '行内公式', icon: 'i-lucide-sigma', aliases: ['inline', 'math'] },
  { kind: 'math', label: '独立公式', icon: 'i-lucide-square-sigma', aliases: ['formula', 'latex'] },
  { kind: 'horizontalRule', label: '分隔线', icon: 'i-lucide-minus', aliases: ['hr'] },
]
/** Shift+Enter 仍在同一段落内；命令入口取最后一个真实 hardBreak 之后的行。 */
function currentLineStart(state: EditorState) {
  const { selection } = state
  const resolved = selection.$from
  if (!selection.empty || resolved.parent.type.name !== 'paragraph') {
    return null
  }
  let start = resolved.start()
  resolved.parent.forEach((node, offset) => {
    if (offset < resolved.parentOffset && node.type.name === 'hardBreak') {
      start = resolved.start() + offset + node.nodeSize
    }
  })
  return start
}
const SLASH_QUERY_LIMIT = 6
export function immersiveSlashTarget(state: EditorState): ImmersiveMenuTarget | null {
  const from = currentLineStart(state)
  if (from === null) {
    return null
  }
  const resolved = state.selection.$from
  // 查询最多六个 Unicode 字符，普通长段落不复制整行文本来判断菜单。
  if (state.selection.from - from > 1 + SLASH_QUERY_LIMIT * 2) {
    return null
  }
  const text = resolved.parent.textBetween(
    from - resolved.start(),
    resolved.parentOffset,
    undefined,
    '\ufffc',
  )
  const match = text.match(/^\/([^\n]*)$/u)
  return match && Array.from(match[1] || '').length <= SLASH_QUERY_LIMIT
    ? { kind: 'slash', from, to: state.selection.from, query: match[1] || '' }
    : null
}

/** 菜单属于本次新输入的斜杠；退出后，定位或继续编辑同一个斜杠都不重新激活。 */
function resolveSlash(
  tr: Transaction,
  old: EditorState,
  activeSlash: ImmersiveMenuTarget | null,
  next: ImmersiveMenuTarget | null,
) {
  if (!next) {
    return null
  }
  if (activeSlash) {
    return next.from === tr.mapping.map(activeSlash.from, -1) ? next : null
  }
  if (next.query || tr.getMeta('uiEvent') === 'paste' || isHistoryTransaction(tr)) {
    return null
  }
  return existingSlash(tr, old, next.from) ? null : next
}
function existingSlash(tr: Transaction, old: EditorState, from: number) {
  const before = tr.mapping.invert().map(from, 1)
  return (
    old.doc.textBetween(before, Math.min(before + 1, old.doc.content.size)) === '/' &&
    tr.mapping.map(before, 1) === from
  )
}
export function advanceImmersiveMenu(
  tr: Transaction,
  previous: ImmersiveMenuTarget | null,
  old: EditorState,
  state: EditorState,
): ImmersiveMenuTarget | null {
  const explicit = tr.getMeta(IMMERSIVE_MENU_KEY)
  if (explicit !== undefined) {
    return explicit
  }
  const slash = previous?.kind === 'slash' ? previous : null
  if (!tr.docChanged) {
    if (!tr.selectionSet) {
      return previous
    }
    if (!slash) {
      return null
    }
  }
  return resolveSlash(tr, old, slash, immersiveSlashTarget(state))
}
export function openImmersiveMenu(editor: Editor, position: number) {
  const line = currentLineStart(editor.state)
  const node = editor.state.doc.nodeAt(position)
  const atSoftLine =
    line !== null &&
    line > editor.state.selection.$from.start() &&
    node &&
    position <= line &&
    line < position + node.nodeSize
  editor.view.dispatch(
    editor.state.tr.setMeta(IMMERSIVE_MENU_KEY, {
      kind: atSoftLine ? 'line' : 'block',
      from: atSoftLine ? line : position,
      to: atSoftLine ? line : position,
      query: '',
    }),
  )
}
export function nextImmersiveMenuIndex(disabled: boolean[], current: number, direction: -1 | 1) {
  for (let distance = 1; distance <= disabled.length; distance++) {
    const index = (current + direction * distance + disabled.length) % disabled.length
    if (!disabled[index]) {
      return index
    }
  }
  return -1
}
function prepareBlock(editor: Editor, chain: ChainedCommands, target: ImmersiveMenuTarget) {
  const node = editor.state.doc.nodeAt(target.from)
  if (!node) {
    return null
  }
  // 加号指向已有块时在该位置之前插入；空正文直接复用，取消菜单从不写入临时字符。
  if (node.type.name !== 'paragraph' || node.content.size) {
    chain = chain.insertContentAt(target.from, { type: 'paragraph' })
  }
  chain = chain.setTextSelection(target.from + 1)
  return chain
}
function splitSoftBreak(chain: ChainedCommands, target: ImmersiveMenuTarget) {
  // 先在软换行处拆成同一列表项里的独立段落，再插入块；前一行和其他列表项保留。
  chain = chain
    .deleteRange({ from: target.from - 1, to: target.from })
    .setTextSelection(target.from - 1)
    .splitBlock()
  if (target.kind === 'line') {
    chain = chain.command(({ tr, commands }) => {
      if (!tr.selection.$from.parent.content.size) {
        return true
      }
      const before = tr.selection.$from.before()
      return (
        commands.insertContentAt(before, { type: 'paragraph' }) &&
        commands.setTextSelection(before + 1)
      )
    })
  }
  return chain
}
function insertionChain(
  editor: Editor,
  target: ImmersiveMenuTarget,
  item: ImmersiveCommandItem,
): ChainedCommands | null {
  let chain = editor.chain()
  let afterSoftBreak = false
  if (target.kind === 'block') {
    const prepared = prepareBlock(editor, chain, target)
    if (!prepared) {
      return null
    }
    chain = prepared
  } else {
    if (target.kind === 'slash') {
      chain = chain.deleteRange({ from: target.from, to: target.to }).setTextSelection(target.from)
    } else if (target.kind === 'line') {
      chain = chain.setTextSelection(target.from)
    }
    afterSoftBreak = editor.state.doc.resolve(target.from).nodeBefore?.type.name === 'hardBreak'
    if (afterSoftBreak) {
      chain = splitSoftBreak(chain, target)
    }
  }
  return applyCommand(chain, item, afterSoftBreak)
}
function applyCommand(chain: ChainedCommands, item: ImmersiveCommandItem, afterSoftBreak: boolean) { // pr-gate: allow-complexity 各插入命令与 Tiptap 操作一一对应，集中维护分派表以便核对覆盖范围。
  switch (item.kind) {
    case 'paragraph':
      return chain.command(({ tr, commands }) => {
        // 已有正文也是一次成功命令；不能因 setParagraph 的无变化返回值把单元格正文禁用。
        if (tr.selection.$from.parent.type.name === 'paragraph') {
          return true
        }
        return commands.setParagraph()
      })
    case 'heading':
      return chain.setHeading({ level: item.level! })
    case 'bulletList':
      // 软换行后插入子列表，不能把外层列表整体切换类型；其他入口保留原转换语义。
      return afterSoftBreak ? chain.wrapInList('bulletList') : chain.toggleBulletList()
    case 'orderedList':
      return afterSoftBreak ? chain.wrapInList('orderedList') : chain.toggleOrderedList()
    case 'blockquote':
      return chain.toggleBlockquote()
    case 'alert':
      return chain.insertContent({
        type: 'canvasAlert',
        attrs: { kind: item.alertKind },
        content: [{ type: 'paragraph' }],
      })
    case 'codeBlock':
      return chain.setCodeBlock()
    case 'table':
      return chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true })
    case 'mermaid':
      return chain
        .setCodeBlock({ language: 'mermaid' })
        .insertContent({ type: 'text', text: 'flowchart LR\n  A --> B' })
    case 'mathInline':
      return chain.insertContent({ type: 'preservedMathInline', attrs: { source: '$x^2$' } })
    case 'math':
      return chain.insertContent({ type: 'preservedMathBlock', attrs: { source: '$$\nx^2\n$$' } })
    case 'horizontalRule':
      return chain.setHorizontalRule()
    default:
      return null
  }
}
export function immersiveCommandProblem(
  editor: Editor,
  target: ImmersiveMenuTarget,
  item: ImmersiveCommandItem,
) {
  if (!editor.isEditable) {
    return '当前正文只读。'
  }
  const needed = item.kind === 'alert' ? 'canvasAlert' : undefined
  if (needed && !editor.schema.nodes[needed]) {
    return '当前文档未启用此语法。'
  }
  if (target.kind !== 'block') {
    const problem = immersiveInsertionProblem(editor, item.kind)
    if (problem) {
      return problem
    }
  }
  const chain = insertionChain(editor, target, item)
  // 使用真实命令构造候选事务，但不派发、不聚焦、不写历史；避免只靠 CSS 禁用。
  return chain
    ?.command(({ tr }) => {
      tr.setMeta('preventDispatch', true)
      return true
    })
    .run()
    ? ''
    : '当前位置不支持此操作。'
}
export function executeImmersiveCommand(
  editor: Editor,
  target: ImmersiveMenuTarget,
  item: ImmersiveCommandItem,
) {
  let problem = immersiveCommandProblem(editor, target, item)
  if (problem) {
    return problem
  }
  const chain = insertionChain(editor, target, item)
  const result = chain
    ?.command(({ tr }) => {
      try {
        problem = immersiveDocumentProblem(tr.doc)?.reason ?? ''
      } catch (error) {
        problem = error instanceof Error ? error.message : '无法转换为 Markdown。'
      }
      if (problem) {
        tr.setMeta('preventDispatch', true)
      }
      return !problem
    })
    .run()
  if (result) {
    editor.commands.focus(undefined, { scrollIntoView: false })
  }
  return problem || (result ? '' : '当前位置不能执行此操作。')
}
