import { findTextMatches } from './textSearch'

interface TextPart {
  node: Text
  offset: number
}
interface TextRun {
  text: string
  parts: TextPart[]
}
const IGNORED =
  'button, input, textarea, select, img, svg, math, .blog-image-frame, .blog-math, .blog-math-fallback, .blog-mermaid, .blog-code-toolbar, [data-document-search-ignore], [aria-hidden="true"]'
const BLOCK = 'p, h1, h2, h3, h4, h5, h6, li, td, th, pre'

/** 保持正文 DOM 原样；样式节点间可匹配，跨块、换行或原子内容不拼接。 */
export function findDOMText(root: HTMLElement, query: string): Range[] {
  if (!query) {
    return []
  }
  const runs: TextRun[] = []
  let current: TextRun | undefined
  let block: Element | null = null
  function appendText(text: Text) {
    if (!text.data) {
      return
    }
    const nextBlock = text.parentElement?.closest(BLOCK) ?? root
    if (!current || nextBlock !== block) {
      current = { text: '', parts: [] }
      runs.push(current)
      block = nextBlock
    }
    current.parts.push({ node: text, offset: current.text.length })
    current.text += text.data
  }
  function visit(node: Node) {
    if (node.nodeType === 1) {
      const element = node as Element
      // 折叠章节虽 aria-hidden 仍属于搜索正文；控件/数学辅助 DOM 则排除。
      if (element.matches(IGNORED) && !element.matches('.blog-chapter-body')) {
        current = undefined
        return
      }
      if (element.tagName === 'BR') {
        current = undefined
        return
      }
    }
    if (node.nodeType === 3) {
      appendText(node as Text)
      return
    }
    node.childNodes.forEach(visit)
  }
  visit(root)
  return runs.flatMap((run) =>
    findTextMatches(run.text, query).map((match) => {
      const start = run.parts.findLast((part) => part.offset <= match.from)!
      const end = run.parts.findLast((part) => part.offset < match.to)!
      const range = root.ownerDocument.createRange()
      range.setStart(start.node, match.from - start.offset)
      range.setEnd(end.node, match.to - end.offset)
      return range
    }),
  )
}

const highlightOwners = new WeakMap<Document, object>()
/** 原生文本范围高亮，不包裹 span、不改 PM/Vue 管理的 DOM，也不改变浏览器选区。 */
export function createTextHighlights(root: () => HTMLElement | null | undefined) {
  const owner = {}
  let document: Document | undefined
  function clear() {
    if (document && highlightOwners.get(document) === owner) {
      document.defaultView?.CSS.highlights?.delete('document-search')
      document.defaultView?.CSS.highlights?.delete('document-search-active')
      highlightOwners.delete(document)
    }
  }
  function claim(next: Document) {
    if (document !== next) {
      clear()
    }
    document = next
    highlightOwners.set(document, owner)
  }
  return {
    paint(ranges: Range[], active?: Range) {
      const next = root()?.ownerDocument
      const view = next?.defaultView
      if (!next || !view?.CSS.highlights || !view.Highlight) {
        return
      }
      claim(next)
      const all = new view.Highlight()
      ranges.forEach((range) => all.add(range))
      const selected = new view.Highlight()
      if (active) {
        selected.add(active)
      }
      selected.priority = 1
      view.CSS.highlights.set('document-search', all)
      view.CSS.highlights.set('document-search-active', selected)
    },
    clear,
  }
}

/** 只测量当前命中，不为所有搜索结果强制布局。 */
export function scrollTextRange(range: Range, scrollRoot?: HTMLElement | null) {
  const element = range.startContainer.parentElement
  if (element) {
    scrollTextRect(range.getBoundingClientRect(), element, scrollRoot)
  }
}

type TextRect = { top: number; bottom: number; height: number; left?: number; right?: number }
function overlapsPanel(rect: TextRect, panel: DOMRect) {
  return (
    rect.left === undefined ||
    rect.right === undefined ||
    (rect.left < panel.right && rect.right > panel.left)
  )
}
function visibleBounds(rect: TextRect, element: HTMLElement, top: number, bottom: number) {
  const panel = element.ownerDocument
    .querySelector('[data-document-search-panel]')
    ?.getBoundingClientRect()
  // 面板可拖动；只测量当前命中和面板，在较大的未遮挡区域定位。
  if (panel && overlapsPanel(rect, panel)) {
    const above = Math.max(0, Math.min(bottom, panel.top - 12) - top)
    const below = Math.max(0, bottom - Math.max(top, panel.bottom + 12))
    if (above > below) {
      bottom = Math.min(bottom, panel.top - 12)
    } else {
      top = Math.max(top, panel.bottom + 12)
    }
  }
  return { top, bottom }
}
function searchViewport(
  rect: TextRect,
  element: HTMLElement,
  view: Window,
  scrollRoot?: HTMLElement | null,
) {
  const pane = scrollRoot?.getBoundingClientRect() ?? { top: 0, bottom: view.innerHeight }
  const headerBottom =
    element.ownerDocument.querySelector('.site-header')?.getBoundingClientRect().bottom ?? 0
  return visibleBounds(
    rect,
    element,
    Math.max(headerBottom, pane.top) + 16,
    Math.min(pane.bottom, view.innerHeight) - 16,
  )
}
export function scrollTextRect(
  rect: TextRect,
  element: HTMLElement,
  scrollRoot?: HTMLElement | null,
) {
  if (!rect.height) {
    return
  }
  const view = element.ownerDocument.defaultView!

  const { top, bottom } = searchViewport(rect, element, view, scrollRoot)
  if (bottom <= top || (rect.top >= top && rect.bottom <= bottom)) {
    return
  }
  const offset = rect.top - top - Math.min((bottom - top) / 3, 160)
  const behavior = view.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'instant'
    : 'smooth'
  const scroller = scrollRoot ?? view
  scroller.scrollBy({ top: offset, behavior })
}
