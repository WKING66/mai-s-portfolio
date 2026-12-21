import type { ElementNode, Node } from 'comark'
import type { TocLink } from 'comark/plugins/toc'
import { textContent } from 'comark/utils'
import type { InjectionKey, Ref } from 'vue'

export const BLOG_CHAPTER_STATE: InjectionKey<{
  idPrefix: string
  collapsed: Ref<Set<string>>
  ready: Ref<Set<string> | null>
  serverRendered: boolean
  hydrated: (id: string) => void
  toggle: (id: string) => void
  observeBody: (element: HTMLElement, measured: (height: number) => void) => () => void
}> = Symbol('blog-chapters')
export interface BlogChapter extends TocLink {
  heading: ElementNode
  body: Node[]
  children: BlogChapter[]
  parentId?: string
}

/** 阅读与编辑共用边界：同级/更高标题结束上一章，引用或列表内部标题由调用方排除。 */
export function headingParent<T extends { depth: number }>(
  ancestors: T[],
  depth: number,
): T | undefined {
  while (ancestors.length && ancestors.at(-1)!.depth >= depth) {
    ancestors.pop()
  }
  return ancestors.at(-1)
}

function isHeading(node: Node): node is ElementNode {
  return Array.isArray(node) && /^h[1-6]$/.test(String(node[0]))
}

function headingLabel(node: ElementNode) {
  return String(node[1]['data-toc-label'] ?? textContent(node))
}

// 文章标题层级由正文决定，不假定必须是 H1；多个同级标题只核对首个。
function findArticleHeading(nodes: Node[], title?: string) {
  if (!title) {
    return
  }
  let highest: ElementNode | undefined
  for (const node of nodes) {
    if (isHeading(node) && (!highest || String(node[0]) < highest[0])) {
      highest = node
    }
  }
  if (highest && headingLabel(highest).trim() === title) {
    return highest
  }
}

function appendChapter(node: ElementNode, ancestorStack: BlogChapter[], chapters: BlogChapter[]) {
  const depth = Number(String(node[0]).slice(1))
  const parentChapter = headingParent(ancestorStack, depth)
  const chapter: BlogChapter = {
    id: String(node[1].id),
    text: headingLabel(node),
    depth,
    heading: node,
    body: [],
    children: [],
    parentId: parentChapter?.id,
  }
  ;(parentChapter?.children ?? chapters).push(chapter)
  ancestorStack.push(chapter)
  return chapter
}

/** 仅按顶层 H1–H6 划分章节；可省略与首屏文章标题重复的最高级标题。 */
export function buildBlogChapters(nodes: Node[], articleTitle?: string) {
  const articleHeading = findArticleHeading(nodes, articleTitle?.trim())
  // 栈维护当前标题的祖先链，省略仅影响阅读投影，不修改源 AST。
  const chapters: BlogChapter[] = [],
    preamble: Node[] = [],
    ancestorStack: BlogChapter[] = []
  const byId = new Map<string, BlogChapter>()
  for (const node of nodes) {
    if (node === articleHeading) {
      continue
    }
    if (isHeading(node)) {
      const chapter = appendChapter(node, ancestorStack, chapters)
      byId.set(chapter.id, chapter)
    } else {
      ;(ancestorStack.at(-1)?.body ?? preamble).push(node)
    }
  }
  // 2. 将章节映射为稳定的组件节点，原 AST 保持不变，正文槽沿用原节点。
  function render(chapter: BlogChapter): ElementNode {
    return [
      'blog-chapter',
      { chapterId: chapter.id, title: chapter.text, level: chapter.depth },
      ['template', { name: 'heading' }, chapter.heading],
      ['template', { name: 'default' }, ...chapter.body, ...chapter.children.map(render)],
    ]
  }
  return { chapters, byId, nodes: [...preamble, ...chapters.map(render)] }
}

export function visibleToc(
  items: TocLink[],
  contentCollapsed: Set<string>,
  tocCollapsed: Set<string>,
): TocLink[] {
  return items.flatMap((item) => [
    item,
    ...(contentCollapsed.has(item.id) || tocCollapsed.has(item.id)
      ? []
      : visibleToc(item.children || [], contentCollapsed, tocCollapsed)),
  ])
}

export function chapterAncestors(id: string, chapters: ReadonlyMap<string, { parentId?: string }>) {
  const ancestorIds: string[] = []
  let parentId = chapters.get(id)?.parentId
  while (parentId) {
    ancestorIds.push(parentId)
    parentId = chapters.get(parentId)?.parentId
  }
  return ancestorIds
}

/** 统计每个目录分支包含的后代标题总数，用于折叠后在行尾展示子项数量徽标。 */
export function countTocDescendants(items: TocLink[]): Map<string, number> {
  const counts = new Map<string, number>()
  function visit(nodes: TocLink[]): number {
    let total = 0
    for (const node of nodes) {
      const childTotal = visit(node.children || [])
      counts.set(node.id, childTotal)
      total += 1 + childTotal
    }
    return total
  }
  visit(items)
  return counts
}
