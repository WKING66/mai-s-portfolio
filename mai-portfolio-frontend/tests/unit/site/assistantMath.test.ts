import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { DomUtils, parseDocument } from 'htmlparser2'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import * as Vue from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as katexRenderModule from '../../../app/utils/markdown/katexRender'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import {
  collectAnswerMarkdownCitations,
  parseAnswerMarkdownNodes,
  type AnswerMarkdownNode,
} from '../../../app/utils/site/assistantMarkdown'
import * as assistantMarkdownModule from '../../../app/utils/site/assistantMarkdown'

interface HeadlessNode {
  kind: 'element' | 'text' | 'comment' | 'static'
  tag?: string
  text: string
  props: Record<string, unknown>
  children: HeadlessNode[]
  parent: HeadlessNode | null
}

function createHeadlessRenderer() {
  const createNode = (kind: HeadlessNode['kind'], tag?: string, text = ''): HeadlessNode => ({
    kind,
    tag,
    text,
    props: {},
    children: [],
    parent: null,
  })
  const remove = (node: HeadlessNode) => {
    if (!node?.parent) {
      return
    }
    const index = node.parent.children.indexOf(node)
    if (index >= 0) {
      node.parent.children.splice(index, 1)
    }
    node.parent = null
  }
  const insert = (child: HeadlessNode, parent: HeadlessNode, anchor: HeadlessNode | null) => {
    remove(child)
    child.parent = parent
    if (!anchor) {
      parent.children.push(child)
      return
    }
    const index = parent.children.indexOf(anchor)
    if (index >= 0) {
      parent.children.splice(index, 0, child)
    } else {
      parent.children.push(child)
    }
  }
  const renderer = Vue.createRenderer<HeadlessNode, HeadlessNode>({
    createElement: (tag) => createNode('element', tag),
    createText: (text) => createNode('text', undefined, text),
    createComment: (text) => createNode('comment', undefined, text),
    insertStaticContent: (content, parent, anchor) => {
      const staticNode = createNode('static', undefined, content)
      insert(staticNode, parent, anchor)
      return [staticNode, staticNode]
    },
    setText: (node, text) => {
      node.text = text
    },
    setElementText: (node, text) => {
      node.children = text ? [createNode('text', undefined, text)] : []
    },
    patchProp: (node, key, _prev, next) => {
      if (next === null || next === undefined) {
        Reflect.deleteProperty(node.props, key)
      } else {
        node.props[key] = next
      }
    },
    insert,
    remove,
    parentNode: (node) => node?.parent ?? null,
    nextSibling: (node) => {
      if (!node?.parent) {
        return null
      }
      const index = node.parent.children.indexOf(node)
      return index >= 0 ? (node.parent.children[index + 1] ?? null) : null
    },
  })
  return { renderer, createRoot: () => createNode('element', 'root') }
}

function collectNodes(root: HeadlessNode, predicate: (node: HeadlessNode) => boolean): HeadlessNode[] {
  const matched: HeadlessNode[] = []
  const visit = (node: HeadlessNode) => {
    if (predicate(node)) {
      matched.push(node)
    }
    for (const child of node.children) {
      visit(child)
    }
  }
  visit(root)
  return matched
}

function collectAllText(node: HeadlessNode): string {
  if (node.kind === 'text') {
    return node.text
  }
  return node.children.map(collectAllText).join('')
}

function collectMathNodes(
  nodes: readonly AnswerMarkdownNode[],
): Array<Extract<AnswerMarkdownNode, { kind: 'math' }>> {
  const result: Array<Extract<AnswerMarkdownNode, { kind: 'math' }>> = []
  for (const node of nodes) {
    if (node.kind === 'math') {
      result.push(node)
    } else if (node.kind === 'element') {
      result.push(...collectMathNodes(node.children))
    }
  }
  return result
}

function flattenNodes(nodes: readonly AnswerMarkdownNode[]): string {
  let result = ''
  for (const node of nodes) {
    if (node.kind === 'text') {
      result += node.text
    } else if (node.kind === 'citation') {
      result += `{CITE:${node.index}}`
    } else if (node.kind === 'mermaid') {
      result += `{MERMAID:${node.index}:${node.closed ? 'closed' : 'open'}}`
    } else if (node.kind === 'math') {
      result += `{MATH:${node.index}:${node.block ? 'B' : 'I'}:${node.overLimit ? 'LIMIT' : 'OK'}:${node.source}}`
    } else {
      result += `<${node.tag}>${flattenNodes(node.children)}</${node.tag}>`
    }
  }
  return result
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Vue.nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await Vue.nextTick()
}

const answerDescriptor = parse(
  readFileSync(
    new URL('../../../app/components/site/AssistantTurnAnswer.vue', import.meta.url),
    'utf8',
  ),
).descriptor

const answerScript = transpileModule(
  answerDescriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n/gm, '')
    .replace("import('./AssistantMermaidCard.vue')", '__loadMermaidCard()')
    .replace("import('./AssistantMath.vue')", '__loadMathComponent()'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

const answerTemplate = compileTemplate({
  source: answerDescriptor.template!.content,
  filename: 'AssistantTurnAnswer.vue',
  id: 'assistant-turn-answer-math-test',
  compilerOptions: {
    mode: 'function',
    bindingMetadata: { MarkdownAnswerContent: 'setup-const' } as never,
  },
})
const renderAnswerTemplate = new Function('Vue', answerTemplate.code)(Vue) as Vue.RenderFunction

const assistantMathSource = readFileSync(
  new URL('../../../app/components/site/AssistantMath.vue', import.meta.url),
  'utf8',
)
const assistantMathDescriptor = parse(assistantMathSource).descriptor
const assistantMathScript = transpileModule(
  assistantMathDescriptor
    .script!.content.replace(/^import\s+['"][^'"]+['"]\r?\n/gm, '')
    .replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n/gm, '')
    .replace(/export\s+default\s+/, 'return '),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

function createRealAssistantMathComponent(
  renderOverride?: typeof katexRenderModule.renderSafeKatexHtml,
): Vue.Component {
  return runInNewContext(
    `(function() {\n${assistantMathScript}\n})()`,
    {
      ...Vue,
      peekSafeKatexHtml: katexRenderModule.peekSafeKatexHtml,
      renderSafeKatexHtml: renderOverride ?? katexRenderModule.renderSafeKatexHtml,
    },
  ) as Vue.Component
}

function mountAssistantTurnAnswer(options: {
  initialText: string
  sources?: readonly string[]
  streaming?: boolean
  loadMathComponent: () => Promise<unknown>
}) {
  const text = Vue.ref(options.initialText)
  const streaming = Vue.ref(options.streaming ?? false)
  const layoutChanges = vi.fn()
  const { renderer, createRoot } = createHeadlessRenderer()
  const root = createRoot()

  const AnswerComponent = Vue.defineComponent({
    name: 'TestAssistantTurnAnswerMath',
    props: {
      text: { type: String, required: true },
      sources: { type: Array as Vue.PropType<readonly string[]>, required: true },
      titles: { type: Object as Vue.PropType<Readonly<Record<string, string>>>, required: true },
      streaming: { type: Boolean, default: false },
      showCaret: { type: Boolean, default: undefined },
    },
    emits: ['navigate', 'layoutChange', 'reloadRenderer'],
    setup(props, { emit }) {
      return runInNewContext(
        answerScript +
          '\n;({ markdownNodes, caretVisible, visibleCitations, highlightedIndex, setSourceRowRef, handleSourceClick, MarkdownAnswerContent })',
        {
          ...Vue,
          __loadMermaidCard: vi.fn(() => Promise.resolve({ default: Vue.defineComponent({ render: () => null }) })),
          __loadMathComponent: options.loadMathComponent,
          defineProps: () => props,
          defineEmits: () => emit,
          ...assistantCitationsModule,
          ...assistantMarkdownModule,
        },
      ) as Record<string, unknown>
    },
    render: renderAnswerTemplate,
  })

  const app = renderer.createApp(
    Vue.defineComponent({
      setup() {
        return () =>
          Vue.h(AnswerComponent, {
            text: text.value,
            sources: options.sources ?? [],
            titles: {},
            streaming: streaming.value,
            onLayoutChange: layoutChanges,
          })
      },
    }),
  )
  app.component(
    'NuxtLink',
    Vue.defineComponent({
      name: 'NuxtLink',
      setup(_p, { slots }) {
        return () => Vue.h('a', {}, slots.default?.())
      },
    }),
  )
  app.mount(root)
  return { app, root, text, streaming, layoutChanges }
}

describe('AI 助手 LaTeX/KaTeX 数学公式解析、安全边界与按需渲染', () => {
  beforeEach(() => {
    katexRenderModule.clearSafeKatexCache()
  })

  it('完整解析用户反馈场景：行内公式、多行块级公式、Mermaid、行内代码与引用角标混排', () => {
    const answer = [
      '令牌桶核心参数：桶容量 $C$、补充速率 $r$、本次请求权重 $w$[1]。',
      '已知上次时间 $t_{\\text{prev}}$ 与剩余令牌 $B(t_{\\text{prev}})$，本次可用令牌数为：',
      '',
      '$$',
      'B_{\\text{avail}}(t) = \\min\\Bigl(C,; B(t_{\\text{prev}}) + r \\cdot (t - t_{\\text{prev}})\\Bigr)',
      '$$',
      '',
      '当 $B_{\\text{avail}}(t) \\ge w$ 时扣减为 $B(t) = B_{\\text{avail}}(t) - w$；否则返回 `Retry-After`（`GET` / `INCR`），重试时间：',
      '',
      '$$',
      'T_{\\text{retry}} = \\frac{w - B_{\\text{avail}}(t)}{r}',
      '$$',
      '',
      '```mermaid',
      'sequenceDiagram',
      '  participant C as Client',
      '  participant R as Redis',
      '  C->>R: GET / INCR',
      '```',
    ].join('\n')

    const nodes = parseAnswerMarkdownNodes(answer, ['rate-limiter'])
    const mathNodes = collectMathNodes(nodes)

    expect(mathNodes.map((node) => ({ block: node.block, source: node.source }))).toEqual([
      { block: false, source: 'C' },
      { block: false, source: 'r' },
      { block: false, source: 'w' },
      { block: false, source: 't_{\\text{prev}}' },
      { block: false, source: 'B(t_{\\text{prev}})' },
      {
        block: true,
        source:
          'B_{\\text{avail}}(t) = \\min\\Bigl(C,; B(t_{\\text{prev}}) + r \\cdot (t - t_{\\text{prev}})\\Bigr)',
      },
      { block: false, source: 'B_{\\text{avail}}(t) \\ge w' },
      { block: false, source: 'B(t) = B_{\\text{avail}}(t) - w' },
      { block: true, source: 'T_{\\text{retry}} = \\frac{w - B_{\\text{avail}}(t)}{r}' },
    ])
    expect(mathNodes.every((node) => !node.overLimit)).toBe(true)

    // 块级公式已脱去外层 <p>，且与 Mermaid 节点同级共存。
    expect(nodes.some((node) => node.kind === 'math' && node.block)).toBe(true)
    expect(nodes.some((node) => node.kind === 'mermaid' && node.closed)).toBe(true)

    const serialized = flattenNodes(nodes)
    expect(serialized).toContain('{MATH:2:I:OK:w}{CITE:1}')
    expect(serialized).toContain('<code>Retry-After</code>')
    expect(serialized).toContain('<code>GET</code>')
    expect(serialized).toContain('<code>INCR</code>')
    expect(collectAnswerMarkdownCitations(nodes, ['rate-limiter'])).toEqual([
      { kind: 'citation', index: 1, slug: 'rate-limiter', label: '[1]' },
    ])
  })

  it('支持 \\(...\\)、\\[...\\]、单行 $$...$$、紧邻段落中断、表格/列表/引用块与链接混排', () => {
    const markdown = [
      '计算如下（无空行中断段落）：',
      '$$',
      'E = mc^2',
      '$$',
      '',
      '使用 \\(a_1 + b_2\\) 与多行 \\(x +\ny\\)，以及独立括号块：',
      '',
      '\\[',
      '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
      '\\]',
      '',
      '段落内单行展示：$$\\alpha + \\beta$$ 和 $$\\gamma$$，单行独立块见下：',
      '',
      '$$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$',
      '',
      '- 列表项 **$x^2$** 与 [带公式链接 $y_1$](https://example.com)[1]',
      '',
      '> $$',
      '> z = 1',
      '> $$',
      '',
      '| 指标 | 表达式 |',
      '|---|---|',
      '| 绝对值 | $\\lvert a \\rvert + \\|b\\|$ |',
    ].join('\n')

    const nodes = parseAnswerMarkdownNodes(markdown, ['math-note'])
    const mathNodes = collectMathNodes(nodes)

    expect(mathNodes.map((n) => [n.block, n.source])).toEqual([
      [true, 'E = mc^2'],
      [false, 'a_1 + b_2'],
      [false, 'x +\ny'],
      [true, '\\int_0^1 x^2 \\, dx = \\frac{1}{3}'],
      [true, '\\alpha + \\beta'],
      [true, '\\gamma'],
      [true, '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}'],
      [false, 'x^2'],
      [false, 'y_1'],
      [true, 'z = 1'],
      [false, '\\lvert a \\rvert + |b|'],
    ])

    const serialized = flattenNodes(nodes)
    expect(serialized).toContain('<strong>{MATH:7:I:OK:x^2}</strong>')
    expect(serialized).toContain('<a>带公式链接 {MATH:8:I:OK:y_1}</a>{CITE:1}')
    expect(serialized).toMatch(/<blockquote>\s*\{MATH:9:B:OK:z = 1\}\s*<\/blockquote>/)
    expect(serialized).toContain('<td>{MATH:10:I:OK:\\lvert a \\rvert + |b|}</td>')

    // v2 引用内嵌在仅含公式的链接标签中时，移出角标后仍保留合法公式链接。
    const v2LinkedMath = parseAnswerMarkdownNodes(
      '\uE000v2\uE000[$E=mc^2$\uE000r1\uE000](https://example.com/physics)',
      ['physics-note'],
    )
    expect(flattenNodes(v2LinkedMath)).toBe('<p><a>{MATH:0:I:OK:E=mc^2}</a>{CITE:1}</p>')
  })

  it('跳过代码块、行内代码、货币金额、转义美元符与空公式，避免公式内 [1] 误判为引用', () => {
    const markdown = [
      '价格 $100，区间 $10 - $20，预算 $50 到 $200，以及成本 $100 和有效公式 $x + \\$ + y$。',
      '',
      '转义 \\$not_math\\$，空公式 $ $ 与 $$$$，行内代码 `$a + b$`，公式内索引 $arr[1]$ 与外部引用[1]。',
      '',
      '```ts',
      'const cost = "$100 + $x$"',
      'const block = `$$\nx = 1\n$$`',
      '```',
      '',
      '    const indented = "$y = 2$"',
      '',
      '伪造占位符 ⟦AMAICITE0:F0⟧ 不应生成公式节点。',
    ].join('\n')

    const nodes = parseAnswerMarkdownNodes(markdown, ['doc-1'])
    const mathNodes = collectMathNodes(nodes)

    expect(mathNodes).toHaveLength(2)
    expect(mathNodes[0]).toMatchObject({ block: false, source: 'x + \\$ + y' })
    expect(mathNodes[1]).toMatchObject({ block: false, source: 'arr[1]' })

    const serialized = flattenNodes(nodes)
    expect(serialized).toContain('价格 $100，区间 $10 - $20，预算 $50 到 $200')
    expect(serialized).toContain('<code>$a + b$</code>')
    expect(serialized).toContain('伪造占位符 ⟦AMAICITE0:F0⟧ 不应生成公式节点。')
    // 只有正文外部的 [1] 生成引用，公式内的 arr[1] 不重复计数。
    expect(collectAnswerMarkdownCitations(nodes, ['doc-1'])).toEqual([
      { kind: 'citation', index: 1, slug: 'doc-1', label: '[1]' },
    ])
  })

  it('SSE 流式输出期间未闭合行内与块级公式平滑保持原文，闭合后才切为公式节点且已渲染序号稳定', () => {
    const unclosedInline = parseAnswerMarkdownNodes('当前速率 $B_{\\text{avail}}(t)', [], {
      streaming: true,
    })
    expect(collectMathNodes(unclosedInline)).toHaveLength(0)

    // 单行未闭合 $$x + y$ 不得误匹配尾部单美元。
    const unclosedSingleLineBlock = parseAnswerMarkdownNodes('公式 $$x + y$', [], {
      streaming: true,
    })
    expect(collectMathNodes(unclosedSingleLineBlock)).toHaveLength(0)
    expect(flattenNodes(unclosedSingleLineBlock)).toBe('<p>公式 $$x + y$</p>')

    // 多行块级公式尚未闭合（包括仅吐出单个 $）时保持原文，不触发公式节点。
    const unclosedMultiBlock = parseAnswerMarkdownNodes('计算：\n$$\nT = \\frac{w}{r}\n$', [], {
      streaming: true,
    })
    expect(collectMathNodes(unclosedMultiBlock)).toHaveLength(0)

    // 闭合后立即识别，且后续继续流式吐字时既有公式序号和内容保持稳定。
    const closedFirst = parseAnswerMarkdownNodes(
      '计算：\n$$\nT = \\frac{w}{r}\n$$\n后续说明正在输出 $B_{\\text{avail}',
      [],
      { streaming: true },
    )
    const mathAfterFirst = collectMathNodes(closedFirst)
    expect(mathAfterFirst).toHaveLength(1)
    expect(mathAfterFirst[0]).toMatchObject({
      index: 0,
      block: true,
      source: 'T = \\frac{w}{r}',
    })
  })

  it('共享安全 KaTeX 核心严格执行 trust:false、宏隔离、白名单过滤、错误降级与防 DoS 上限', async () => {
    const html = await katexRenderModule.renderSafeKatexHtml(
      'T_{\\text{retry}} = \\frac{w - B_{\\text{avail}}(t)}{r}',
      true,
    )
    expect(html).not.toBeNull()
    const dom = parseDocument(html!)
    expect(DomUtils.findAll((node) => node.name === 'mfrac', dom.children).length).toBeGreaterThan(0)
    expect(
      DomUtils.findAll(
        (node) =>
          ['script', 'img', 'iframe', 'a'].includes(node.name) ||
          Object.keys(node.attribs).some((key) => /^on|^href$|^src$/i.test(key)),
        dom.children,
      ),
    ).toHaveLength(0)

    // 缓存命中同步返回完全一致的受控产物。
    expect(
      katexRenderModule.peekSafeKatexHtml(
        'T_{\\text{retry}} = \\frac{w - B_{\\text{avail}}(t)}{r}',
        true,
      ),
    ).toBe(html)

    // trust:false 拒绝 URL/HTML/图片扩展，输出绝不含危险标签、链接属性或注入样式。
    for (const untrusted of [
      String.raw`\href{javascript:alert(1)}{click}`,
      String.raw`\includegraphics{https://example.com/a.png}`,
      String.raw`\htmlStyle{position:fixed}{x}`,
      String.raw`\htmlClass{attack}{x}`,
    ]) {
      const rendered = await katexRenderModule.renderSafeKatexHtml(untrusted, false)
      if (rendered !== null) {
        const parsed = parseDocument(rendered)
        expect(
          DomUtils.findAll(
            (node) =>
              ['a', 'img', 'script', 'iframe'].includes(node.name) ||
              Object.keys(node.attribs).some((key) => /^on|^href$|^src$/i.test(key)) ||
              String(node.attribs.class ?? '').includes('attack') ||
              String(node.attribs.style ?? '').includes('position:fixed'),
            parsed.children,
          ),
          untrusted,
        ).toHaveLength(0)
      }
    }

    // 死循环宏、非法语法与单条超长公式直接返回 null（降级展示转义原文）。
    for (const bad of [
      String.raw`\def\loop{\loop}\loop`,
      String.raw`\invalid{<script>alert(1)</script>}`,
      'x'.repeat(katexRenderModule.MATH_LIMITS.characters + 1),
    ]) {
      expect(await katexRenderModule.renderSafeKatexHtml(bad, false), bad).toBeNull()
    }

    // 独立宏环境：\gdef 定义不得泄漏到后续调用。
    await katexRenderModule.renderSafeKatexHtml(String.raw`\gdef\leak{123}\leak`, false)
    expect(await katexRenderModule.renderSafeKatexHtml(String.raw`\leak`, false)).toBeNull()

    // 整条回答防 DoS 上限：超过 MATH_LIMITS.formulas 或 documentCharacters 后标记 overLimit。
    const tooMany = '$x$ '.repeat(katexRenderModule.MATH_LIMITS.formulas + 3)
    const manyNodes = collectMathNodes(parseAnswerMarkdownNodes(tooMany, []))
    expect(manyNodes.filter((node) => !node.overLimit)).toHaveLength(
      katexRenderModule.MATH_LIMITS.formulas,
    )
    expect(manyNodes.filter((node) => node.overLimit)).toHaveLength(3)

    const longFormula = `$${'a'.repeat(katexRenderModule.MATH_LIMITS.characters + 1)}$`
    const longNodes = collectMathNodes(parseAnswerMarkdownNodes(longFormula, []))
    expect(longNodes).toHaveLength(1)
    expect(longNodes[0]?.overLimit).toBe(true)

    // 整条回答公式累计字符数超过 MATH_LIMITS.documentCharacters 后，后续公式降级。
    const chunkFormula = `$${'x'.repeat(3800)}$`
    const nineChunks = Array.from({ length: 9 }, () => chunkFormula).join(' ')
    const charLimitNodes = collectMathNodes(parseAnswerMarkdownNodes(nineChunks, []))
    expect(charLimitNodes).toHaveLength(9)
    expect(charLimitNodes.slice(0, 8).every((node) => !node.overLimit)).toBe(true)
    expect(charLimitNodes[8]?.overLimit).toBe(true)
  })

  it('流式增量输出期间未闭合不触发公式分包，闭合后渲染且后续吐字不破坏既有公式，窄栏块级公式支持横向滚动', async () => {
    expect(assistantMathSource).toMatch(/\.assistant-math-block\s*\{[\s\S]*?max-width:\s*100%[\s\S]*?overflow-x:\s*auto/)
    expect(assistantMathSource).toMatch(/\.assistant-math-block\s*:deep\(\.katex-display\)\s*\{[\s\S]*?width:\s*max-content[\s\S]*?min-width:\s*100%/)

    const wrapModule = (comp: Vue.Component) => ({
      [Symbol.toStringTag]: 'Module' as const,
      default: comp,
    })
    const loader = vi.fn(() => Promise.resolve(wrapModule(createRealAssistantMathComponent())))
    const mounted = mountAssistantTurnAnswer({
      initialText: '正在推导：\n$$\nT_{\\text{retry}} = ',
      streaming: true,
      loadMathComponent: loader,
    })

    await flushMicrotasks()
    // 块级公式尚未闭合：不加载公式分包、不展示失败提示。
    expect(loader).not.toHaveBeenCalled()
    expect(
      collectNodes(mounted.root, (node) =>
        String(node.props.class ?? '').includes('assistant-math-fallback'),
      ),
    ).toHaveLength(0)

    // 闭合后触发按需加载并渲染 KaTeX。
    mounted.text.value =
      '正在推导：\n$$\nT_{\\text{retry}} = \\frac{w - B_{\\text{avail}}(t)}{r}\n$$'
    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1)
      expect(collectNodes(mounted.root, (node) => node.kind === 'static')).toHaveLength(1)
    })

    // 后续继续流式吐出正文和未闭合行内公式，已渲染块级公式保持稳定不被重置。
    mounted.text.value += '\n其中 $B_{\\text{avail}'
    await Vue.nextTick()
    expect(collectNodes(mounted.root, (node) => node.kind === 'static')).toHaveLength(1)
    expect(
      collectNodes(mounted.root, (node) =>
        String(node.props.class ?? '').includes('assistant-math-pending'),
      ),
    ).toHaveLength(0)

    mounted.streaming.value = false
    mounted.app.unmount()
  })

  it('按需加载契约：无公式或超限公式不加载 AssistantMath，命中有效公式后才加载并安全渲染与降级', async () => {
    // 静态安全与按需边界：KaTeX CSS 仅允许由异步公式组件引入，且绝不使用 v-html。
    const turnAnswerSource = readFileSync(
      new URL('../../../app/components/site/AssistantTurnAnswer.vue', import.meta.url),
      'utf8',
    )
    const homeAssistantSource = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const mainCssSource = readFileSync(
      new URL('../../../app/assets/css/main.css', import.meta.url),
      'utf8',
    )
    expect(assistantMathSource).toContain("import 'katex/dist/katex.min.css'")
    expect(assistantMathSource).not.toMatch(/\bv-html\s*=/)
    expect(turnAnswerSource).not.toContain('katex')
    expect(turnAnswerSource).not.toMatch(/\bv-html\s*=/)
    expect(homeAssistantSource).not.toContain('katex')
    expect(mainCssSource).not.toContain('katex')

    const wrapModule = (comp: Vue.Component) => ({
      [Symbol.toStringTag]: 'Module' as const,
      default: comp,
    })

    // 1. 普通纯文本回答绝不触发 AssistantMath 异步加载。
    const plainLoader = vi.fn(() => Promise.resolve(wrapModule(createRealAssistantMathComponent())))
    const plainMount = mountAssistantTurnAnswer({
      initialText: '普通文本回答，不含数学公式，预算 $10 - $20。',
      loadMathComponent: plainLoader,
    })
    await flushMicrotasks()
    expect(plainLoader).not.toHaveBeenCalled()
    plainMount.app.unmount()

    // 2. 触发单条超限上限的公式直接走原文降级，不触发 AssistantMath 与 KaTeX 加载。
    const overLimitLoader = vi.fn(() =>
      Promise.resolve(wrapModule(createRealAssistantMathComponent())),
    )
    const overLimitText = `$${'x'.repeat(katexRenderModule.MATH_LIMITS.characters + 10)}$`
    const overLimitMount = mountAssistantTurnAnswer({
      initialText: overLimitText,
      loadMathComponent: overLimitLoader,
    })
    await flushMicrotasks()
    expect(overLimitLoader).not.toHaveBeenCalled()
    expect(
      collectNodes(overLimitMount.root, (node) =>
        String(node.props.class ?? '').includes('assistant-math-fallback'),
      ),
    ).toHaveLength(1)
    overLimitMount.app.unmount()

    // 3. 命中合法公式时按需加载真实 AssistantMath，渲染安全静态 KaTeX 节点并通知 layoutChange；非法语法优雅降级。
    const realLoader = vi.fn(() =>
      Promise.resolve(wrapModule(createRealAssistantMathComponent())),
    )
    const mixedMount = mountAssistantTurnAnswer({
      initialText:
        '速度 $r$：\n\n$$\nT_{\\text{retry}} = \\frac{w - B_{\\text{avail}}(t)}{r}\n$$\n\n非法 $\\invalid{<script>alert(1)</script>}$',
      loadMathComponent: realLoader,
    })
    await vi.waitFor(() => {
      expect(realLoader).toHaveBeenCalledTimes(1)
      expect(collectNodes(mixedMount.root, (node) => node.kind === 'static')).toHaveLength(2)
    })
    const staticMathNodes = collectNodes(mixedMount.root, (node) => node.kind === 'static')
    expect(staticMathNodes).toHaveLength(2)
    expect(staticMathNodes[0]?.text).toContain('katex')
    expect(staticMathNodes[1]?.text).toContain('katex-display')
    expect(staticMathNodes[1]?.text).not.toContain('<script')

    await vi.waitFor(() => {
      expect(
        collectNodes(mixedMount.root, (node) =>
          String(node.props.class ?? '').includes('assistant-math-fallback'),
        ),
      ).toHaveLength(1)
    })
    const fallbackNodes = collectNodes(mixedMount.root, (node) =>
      String(node.props.class ?? '').includes('assistant-math-fallback'),
    )
    expect(fallbackNodes).toHaveLength(1)
    expect(collectAllText(fallbackNodes[0]!)).toBe('$\\invalid{<script>alert(1)</script>}$')
    expect(mixedMount.layoutChanges).toHaveBeenCalled()
    mixedMount.app.unmount()

    // 4. 异步公式组件分块加载失败时优雅降级为原文，不抛未捕获异常。
    const failingLoader = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))
    const failedChunkMount = mountAssistantTurnAnswer({
      initialText: '结果 $B(t) = C - w$',
      loadMathComponent: failingLoader,
    })
    await flushMicrotasks()
    expect(failingLoader).toHaveBeenCalledTimes(1)
    const chunkFallback = collectNodes(failedChunkMount.root, (node) =>
      String(node.props.class ?? '').includes('assistant-math-fallback'),
    )
    expect(chunkFallback).toHaveLength(1)
    expect(collectAllText(chunkFallback[0]!)).toBe('$B(t) = C - w$')
    failedChunkMount.app.unmount()
  })

  it('行内公式不抢占行内代码跨度中的 `$`（保留 `$100` 原文与 `<code>$HOME</code>`）', () => {
    const singleBacktick = parseAnswerMarkdownNodes('预算 $100，变量写作 `$HOME`。', [])
    expect(collectMathNodes(singleBacktick)).toHaveLength(0)
    expect(flattenNodes(singleBacktick)).toBe('<p>预算 $100，变量写作 <code>$HOME</code>。</p>')

    // 双反引号代码跨度与紧随其后的合法公式共存，互不抢占。
    const doubleBacktickAndMath = parseAnswerMarkdownNodes(
      '预算 $100，变量写作 ``$HOME``，公式 $x + y$ 与左引号 $\\text{`quote\'}$。',
      [],
    )
    const mathNodes = collectMathNodes(doubleBacktickAndMath)
    expect(mathNodes.map((node) => node.source)).toEqual(['x + y', "\\text{`quote'}"])
    expect(flattenNodes(doubleBacktickAndMath)).toContain('<code>$HOME</code>')
  })

  it('未闭合块级 `$$` 遇到围栏代码块边界时放弃匹配，完整保留后续围栏代码块', () => {
    const markdown = [
      '$$',
      'x = 1',
      '',
      '示例源码如下：',
      '',
      '```tex',
      '$$',
      'y = 2',
      '$$',
      '```',
    ].join('\n')

    const nodes = parseAnswerMarkdownNodes(markdown, [])
    expect(collectMathNodes(nodes)).toHaveLength(0)
    const serialized = flattenNodes(nodes)
    expect(serialized).toContain('<pre><code>$$\ny = 2\n$$\n</code></pre>')
    expect(serialized).toContain('x = 1')

    // 波浪线围栏同样阻断未闭合块级公式跨界吞并。
    const tildeFence = ['$$', 'x = 1', '', '~~~markdown', '$$', 'y = 2', '$$', '~~~'].join('\n')
    const tildeNodes = parseAnswerMarkdownNodes(tildeFence, [])
    expect(collectMathNodes(tildeNodes)).toHaveLength(0)
    expect(flattenNodes(tildeNodes)).toContain('<pre><code>$$\ny = 2\n$$\n</code></pre>')
  })

  it('SSE 流式尾部单 `$` 在右边界到达前暂缓识别，避免 `预算 $10-$` -> `$10-$20` 误触发 KaTeX 闪现', async () => {
    // 1. 解析层验证：流式尾 `$` 暂缓；前文已完成段落中的 `$C$` 不受影响；流结束或右边界到达后按真实右边界决定。
    const streamingRangeHalf = parseAnswerMarkdownNodes('第一段 $C$\n\n预算 $10-$', [], {
      streaming: true,
    })
    expect(collectMathNodes(streamingRangeHalf).map((node) => node.source)).toEqual(['C'])
    expect(flattenNodes(streamingRangeHalf)).toBe('<p>第一段 {MATH:0:I:OK:C}</p><p>预算 $10-$</p>')
    expect(JSON.stringify(streamingRangeHalf)).not.toContain('TAIL')

    const streamingRangeComplete = parseAnswerMarkdownNodes('第一段 $C$\n\n预算 $10-$20', [], {
      streaming: true,
    })
    expect(collectMathNodes(streamingRangeComplete).map((node) => node.source)).toEqual(['C'])
    expect(flattenNodes(streamingRangeComplete)).toBe(
      '<p>第一段 {MATH:0:I:OK:C}</p><p>预算 $10-$20</p>',
    )

    // 真实流式结束（streaming: false）或后续非数字字符到达时，正常识别尾部公式。
    const streamingFollowedByPunct = parseAnswerMarkdownNodes('结果是 $x$。', [], {
      streaming: true,
    })
    expect(collectMathNodes(streamingFollowedByPunct).map((node) => node.source)).toEqual(['x'])
    const finishedAtTail = parseAnswerMarkdownNodes('结果是 $x$', [], { streaming: false })
    expect(collectMathNodes(finishedAtTail).map((node) => node.source)).toEqual(['x'])

    // 流式末尾停在代码块内 `$` 时不泄漏内部哨兵。
    const streamingCodeTail = parseAnswerMarkdownNodes('```sh\necho $', [], { streaming: true })
    expect(flattenNodes(streamingCodeTail)).toBe('<pre><code>echo $\n</code></pre>')

    // 2. 组件挂载链路验证：第一帧停在 `预算 $10-$` 不触发 AssistantMath 异步加载，下一帧补全 `20` 仍保持零加载。
    const wrapModule = (comp: Vue.Component) => ({
      [Symbol.toStringTag]: 'Module' as const,
      default: comp,
    })
    const loader = vi.fn(() => Promise.resolve(wrapModule(createRealAssistantMathComponent())))
    const mounted = mountAssistantTurnAnswer({
      initialText: '预算 $10-$',
      streaming: true,
      loadMathComponent: loader,
    })
    await flushMicrotasks()
    expect(loader).not.toHaveBeenCalled()

    mounted.text.value = '预算 $10-$20'
    await flushMicrotasks()
    expect(loader).not.toHaveBeenCalled()

    mounted.streaming.value = false
    await flushMicrotasks()
    expect(loader).not.toHaveBeenCalled()
    expect(collectAllText(mounted.root)).toContain('预算 $10-$20')
    mounted.app.unmount()
  })
})
