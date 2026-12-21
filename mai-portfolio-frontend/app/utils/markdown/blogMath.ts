import type { ElementNode, Node } from 'comark'
import { render } from 'comark/render'
import { escapeHtml } from 'comark/utils'
import { MATH_LIMITS, renderSafeKatexDocument, type SafeKatexDocument } from './katexRender'

export { MATH_LIMITS } from './katexRender'

/** 仅记录本模块过滤后的生成物；通用 Markdown HTML 渲染会向 MathML 额外插入换行。 */
const compactMathHtml = new WeakMap<ElementNode, string>()

type KatexHtmlNode = SafeKatexDocument['children'][number]

function toComarkMathNode(node: KatexHtmlNode): Node | null {
  if (node.type === 'text') {
    return node.data
  }
  if (!('attribs' in node)) {
    return null
  }
  const children: Node[] = []
  for (const child of node.children) {
    const converted = toComarkMathNode(child)
    if (converted !== null) {
      children.push(converted)
    }
  }
  return [node.name, node.attribs, ...children]
}

/** 只序列化上面白名单过滤后的 KaTeX AST；不接受作者 HTML 或组件属性。
 * 静态公式不需要为每一个排版 span/MathML 节点创建 Vue 实例和更新路径。
 * Comark HTML 文本处理保留实体，因此先转义文本，避免实体改变可见内容。 */
export async function compactBlogMath(node: ElementNode): Promise<ElementNode> {
  if (node[0] !== 'blog-math') {
    return node
  }
  const compact = compactMathHtml.get(node)
  if (compact !== undefined) {
    return ['blog-math', { block: node[1].block, html: compact }]
  }
  function escapeMathNode(child: Node): Node {
    return typeof child === 'string'
      ? escapeHtml(child.replaceAll('&', '&amp;'))
      : ([
          child[0],
          child[1],
          ...child.slice(2).map((item) => escapeMathNode(item as Node)),
        ] as ElementNode)
  }
  const html = await render(
    { nodes: node.slice(2).map((child) => escapeMathNode(child as Node)) },
    { format: 'text/html' },
  )
  return ['blog-math', { block: node[1].block, html: '<span>' + html.trim() + '</span>' }]
}

export function mathFallback(source: string, block: boolean): ElementNode {
  return [
    'span',
    {
      class: 'blog-math-fallback' + (block ? ' blog-math-block' : ''),
      title: '公式无法渲染，保留 LaTeX 原文',
    },
    source,
  ]
}

/** 仅解析 KaTeX 生成物，不解析作者 HTML；输出允许的 MathML/SVG/排版节点，不使用 v-html。 */
export async function renderBlogMath(source: string, block: boolean): Promise<ElementNode> {
  if (source.length > MATH_LIMITS.characters) {
    return mathFallback(source, block)
  }
  // 复用共享安全 KaTeX 渲染与白名单过滤核心，仅在此处适配为 Comark AST 节点。
  const rendered = await renderSafeKatexDocument(source, block)
  if (!rendered) {
    return mathFallback(source, block)
  }
  const nodes: Node[] = []
  for (const child of rendered.children) {
    const converted = toComarkMathNode(child)
    if (converted !== null) {
      nodes.push(converted)
    }
  }
  const result: ElementNode = ['blog-math', { block }, ...nodes]
  compactMathHtml.set(result, rendered.compactHtml)
  return result
}
