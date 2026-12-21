import { describe, expect, it, vi } from 'vitest'
import {
  collectAnswerMarkdownCitations,
  parseAnswerMarkdownNodes,
  sanitizeAnswerHref,
  sanitizeAnswerHtml,
  type AnswerHtmlPurifier,
  type AnswerMarkdownNode,
} from '../../../app/utils/site/assistantMarkdown'

function flattenTextAndCitations(nodes: readonly AnswerMarkdownNode[]): string {
  let result = ''
  for (const node of nodes) {
    if (node.kind === 'text') {
      result += node.text
    } else if (node.kind === 'citation') {
      result += `{CITE:${node.index}}`
    } else if (node.kind === 'mermaid') {
      result += `{MERMAID:${node.index}:${node.closed ? 'closed' : 'open'}:${node.code}}`
    } else if (node.kind === 'math') {
      result += `{MATH:${node.index}:${node.block ? 'B' : 'I'}:${node.source}}`
    } else {
      result += `<${node.tag}>${flattenTextAndCitations(node.children)}</${node.tag}>`
    }
  }
  return result
}

const V2_HEADER = '\uE000v2\uE000'
const REF1 = '\uE000r1\uE000'
const REF2 = '\uE000r2\uE000'

describe('AI 回答 Markdown 安全解析与脚注混排', () => {
  it.each([
    ['《标题》', '《标题》'],
    ['**标题**', '<strong>标题</strong>'],
    ['*标题*', '<em>标题</em>'],
  ])('解包精确引用目标并保留标题格式 %s', (title, expected) => {
    const nodes = parseAnswerMarkdownNodes(`${V2_HEADER}[${title}](${REF1})`, ['post'])
    const html = flattenTextAndCitations(nodes)
    expect(html).toBe(`<p>${expected}{CITE:1}</p>`)
    expect(collectAnswerMarkdownCitations(nodes, ['post'])).toEqual([
      { kind: 'citation', index: 1, slug: 'post', label: '[1]' },
    ])
  })

  it('保留含路径或查询串的链接，忽略带标题、多个标记或图片的引用目标', () => {
    const nodes = parseAnswerMarkdownNodes(
      V2_HEADER +
        [
          `[路径](/notes/${REF1})`,
          `[查询](/notes?q=${REF2})`,
          `[标题](${REF1} "说明")`,
          `[空标题](${REF1} "")`,
          `[双标记](${REF1}${REF2})`,
          `![插图](${REF1})`,
        ].join(' '),
      ['first', 'second'],
    )
    const html = flattenTextAndCitations(nodes)
    expect(html).toContain('<a>路径</a> <a>查询</a> 标题 空标题 双标记')
    expect(html).not.toContain('插图')
    expect(JSON.stringify(nodes)).not.toContain('AMAICITE')
    expect(collectAnswerMarkdownCitations(nodes, ['first', 'second'])).toEqual([])
  })

  it('将嵌在合法链接标签格式中的角标移到链接之后', () => {
    const nodes = parseAnswerMarkdownNodes(
      `${V2_HEADER}[**文档。${REF1}**，补充${REF2}](https://example.com/path)`,
      ['first', 'second'],
    )
    expect(flattenTextAndCitations(nodes)).toBe(
      '<p><a><strong>文档。</strong>，补充</a>{CITE:1}{CITE:2}</p>',
    )
    expect(collectAnswerMarkdownCitations(nodes, ['first', 'second'])).toHaveLength(2)
  })

  it.each([REF1, ` ${REF1} `, `<em>${REF1}</em>`])(
    '标签只有角标时省略空的可聚焦链接 %j',
    (label) => {
      const nodes = parseAnswerMarkdownNodes(`${V2_HEADER}[${label}](https://example.com/path)`, [
        'first',
      ])
      expect(flattenTextAndCitations(nodes)).toBe('<p>{CITE:1}</p>')
      expect(collectAnswerMarkdownCitations(nodes, ['first'])).toEqual([
        { kind: 'citation', index: 1, slug: 'first', label: '[1]' },
      ])
    },
  )

  it('实体伪造的占位符保持普通文本，代码中的签发索引也不生成角标', () => {
    const nodes = parseAnswerMarkdownNodes(
      `${V2_HEADER}&#x27E6;AMAICITE0:1&#x27E7; 与引用${REF1}\n\n    arr[1]${REF2}`,
      ['first', 'second'],
    )
    expect(flattenTextAndCitations(nodes)).toBe(
      '<p>⟦AMAICITE0:1⟧ 与引用{CITE:1}</p><pre><code>arr[1][2]\n</code></pre>',
    )
    expect(collectAnswerMarkdownCitations(nodes, ['first', 'second'])).toEqual([
      { kind: 'citation', index: 1, slug: 'first', label: '[1]' },
    ])
  })

  it('同一自然段内的加粗、斜体、行内代码与脚注不会拆段换行，且保留标点后的加粗闭合', () => {
    const nodes = parseAnswerMarkdownNodes(
      '站长平时**能吃辣。**[1]，也会写 *TypeScript* 和 `items[2]`，连续引用 [1][2]。',
      ['food-liked', 'ts-notes'],
    )

    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.kind).toBe('element')
    expect(flattenTextAndCitations(nodes)).toBe(
      '<p>站长平时<strong>能吃辣。</strong>{CITE:1}，也会写 <em>TypeScript</em> 和 <code>items[2]</code>，连续引用 {CITE:1}{CITE:2}。</p>',
    )
  })

  it('正确解析多段、无序/有序列表、围栏代码块与引用内脚注', () => {
    const markdown = [
      '主要特点：',
      '',
      '- **能吃辣**[1]',
      '- 常用 `PostgreSQL` 存储[2]',
      '',
      '```ts',
      'const value = items[1]',
      '```',
    ].join('\n')

    const nodes = parseAnswerMarkdownNodes(markdown, ['food-liked', 'pg-notes'])
    expect(nodes.map((node) => (node.kind === 'element' ? node.tag : node.kind))).toEqual([
      'p',
      'ul',
      'pre',
    ])
    expect(flattenTextAndCitations(nodes)).toContain('<li><strong>能吃辣</strong>{CITE:1}</li>')
    expect(flattenTextAndCitations(nodes)).toContain(
      '<li>常用 <code>PostgreSQL</code> 存储{CITE:2}</li>',
    )
    // 围栏代码块中的 [1] 保持字面文本，不转换为脚注。
    expect(flattenTextAndCitations(nodes)).toContain(
      '<pre><code>const value = items[1]\n</code></pre>',
    )
  })

  it('四空格缩进代码块与碰撞占位符原文都不会误转为脚注或泄漏内部标记', () => {
    const markdown = '正文含字面量 ⟦AMAICITE0:1⟧ 与有效引用 [1]\n\n    const arr = items[1]'
    const nodes = parseAnswerMarkdownNodes(markdown, ['doc-a'])
    const serialized = flattenTextAndCitations(nodes)

    expect(serialized).toContain('正文含字面量 ⟦AMAICITE0:1⟧ 与有效引用 {CITE:1}')
    expect(serialized).toContain('<pre><code>const arr = items[1]\n</code></pre>')
    expect(serialized).not.toContain('AMAICITE1')
    expect(collectAnswerMarkdownCitations(nodes, ['doc-a']).map((item) => item.kind)).toEqual([
      'citation',
    ])

    // 仅出现在四空格缩进代码块中的 [1] 不产生任何可见脚注节点。
    const codeOnlyNodes = parseAnswerMarkdownNodes('示例：\n\n    const arr = items[1]', ['doc-a'])
    expect(collectAnswerMarkdownCitations(codeOnlyNodes, ['doc-a'])).toEqual([])
  })

  it('流式输出期间未闭合的加粗、行内代码或代码块平滑渲染不抛错', () => {
    expect(() => parseAnswerMarkdownNodes('正在输出 **能吃辣', ['food-liked'])).not.toThrow()
    expect(
      flattenTextAndCitations(parseAnswerMarkdownNodes('正在输出 **能吃辣', ['food-liked'])),
    ).toBe('<p>正在输出 **能吃辣</p>')
    expect(
      flattenTextAndCitations(
        parseAnswerMarkdownNodes('说明见 [1]\n```ts\nconst x = a[1]', ['doc-a']),
      ),
    ).toBe('<p>说明见 {CITE:1}</p><pre><code>const x = a[1]\n</code></pre>')
    expect(parseAnswerMarkdownNodes('', ['doc-a'])).toEqual([])
  })

  it('过滤危险标签、事件属性与非安全协议，外链自动附加安全属性', () => {
    const dangerous = [
      '<script>alert(1)</script>',
      '<img src="x" onerror="alert(2)">',
      '<svg onload="alert(3)"><script>alert(4)</script></svg>',
      '<iframe src="https://evil.example"></iframe>',
      '<style>body{display:none}</style>',
      '<a href="javascript:alert(5)" onclick="evil()">危险链接</a>',
      '<a href="&#106;avascript:alert(6)">实体混淆链接</a>',
      '<a href="data:text/html,<script>alert(7)</script>">data链接</a>',
      '[协议相对](//evil.example/phish)',
      '[点段折叠1](/.//evil.example/phish)',
      '[点段折叠2](/a/..//evil.example/phish)',
      '<a href="/\\evil.example/phish">反斜杠绕过</a>',
      '<a href="\\/evil.example/phish">混合斜杠</a>',
      '<a href="\\\\evil.example/phish">双反斜杠</a>',
      '[安全外链](https://example.com/docs "说明")',
      '[站内文章](/blog/food-liked?tab=1#top)',
      '[邮件](mailto:test@example.com)',
    ].join('\n\n')

    const nodes = parseAnswerMarkdownNodes(dangerous, [])
    const serialized = flattenTextAndCitations(nodes)

    expect(serialized).not.toContain('script')
    expect(serialized).not.toContain('alert(')
    expect(serialized).not.toContain('<img')
    expect(serialized).not.toContain('<svg')
    expect(serialized).not.toContain('<iframe')
    expect(serialized).not.toContain('<style')
    expect(serialized).toContain('危险链接')
    expect(serialized).toContain('实体混淆链接')
    expect(serialized).toContain('data链接')
    expect(serialized).toContain('协议相对')
    expect(serialized).toContain('点段折叠1')
    expect(serialized).toContain('点段折叠2')
    expect(serialized).toContain('反斜杠绕过')
    expect(serialized).toContain('混合斜杠')
    expect(serialized).toContain('双反斜杠')

    const links: Array<Extract<AnswerMarkdownNode, { kind: 'element' }>> = []
    function collectLinks(list: readonly AnswerMarkdownNode[]) {
      for (const node of list) {
        if (node.kind === 'element') {
          if (node.tag === 'a') {
            links.push(node)
          }
          collectLinks(node.children)
        }
      }
    }
    collectLinks(nodes)

    expect(links).toHaveLength(3)
    expect(links[0]?.attrs).toEqual({
      href: 'https://example.com/docs',
      target: '_blank',
      rel: 'noopener noreferrer',
      title: '说明',
    })
    expect(links[1]?.attrs).toEqual({
      href: '/blog/food-liked?tab=1#top',
    })
    expect(links[2]?.attrs).toEqual({
      href: 'mailto:test@example.com',
    })
  })

  it('sanitizeAnswerHref 按 WHATWG URL 严格拦截反斜杠绕过、控制字符混淆、vbscript、data 与协议相对地址', () => {
    expect(sanitizeAnswerHref('https://example.com/a?x=1')).toEqual({
      href: 'https://example.com/a?x=1',
      external: true,
    })
    expect(sanitizeAnswerHref('/blog/demo?page=2#sec')).toEqual({
      href: '/blog/demo?page=2#sec',
      external: false,
    })
    expect(sanitizeAnswerHref('#section')).toEqual({ href: '#section', external: false })
    expect(sanitizeAnswerHref('mailto:hi@example.com')).toEqual({
      href: 'mailto:hi@example.com',
      external: false,
    })
    expect(sanitizeAnswerHref('javascript:alert(1)')).toBeNull()
    expect(sanitizeAnswerHref('  java\tscript:alert(1)')).toBeNull()
    expect(sanitizeAnswerHref('vbscript:msgbox(1)')).toBeNull()
    expect(sanitizeAnswerHref('data:text/html,hi')).toBeNull()
    expect(sanitizeAnswerHref('//evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('/.//evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('/a/..//evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('/a/b/../..//evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('/\\evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('\\/evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('\\\\evil.example/x')).toBeNull()
    expect(sanitizeAnswerHref('/blog\\..\\evil')).toBeNull()
    expect(sanitizeAnswerHref('http:evil.example')).toBeNull()
    expect(sanitizeAnswerHref('mailto:')).toBeNull()
  })

  it('浏览器支持 DOMPurify 时携带严格白名单配置调用消毒器', () => {
    const sanitize = vi.fn((html: string, _config: Record<string, unknown>) =>
      html.replace(/<script[\s\S]*?<\/script>/gi, ''),
    )
    const fakePurifier: AnswerHtmlPurifier = {
      isSupported: true,
      sanitize,
    }

    const result = sanitizeAnswerHtml('<p>正常</p><script>bad()</script>', fakePurifier)
    expect(result).toBe('<p>正常</p>')
    expect(sanitize).toHaveBeenCalledOnce()
    const config = sanitize.mock.calls[0]?.[1]
    expect(config).toBeDefined()
    expect(config?.ALLOW_DATA_ATTR).toBe(false)
    expect(config?.ALLOW_ARIA_ATTR).toBe(false)
    expect(config?.ALLOW_UNKNOWN_PROTOCOLS).toBe(false)
    expect(config?.FORBID_TAGS).toContain('script')
    expect(config?.FORBID_TAGS).toContain('iframe')
    expect(config?.FORBID_TAGS).toContain('img')
  })

  it('将无协议头合法域名（如 github.com/WKING66）安全渲染为外链，并保留中文标点与括号边界', () => {
    const nodes = parseAnswerMarkdownNodes(
      '告诉你站长的公开背景、项目、联系方式（GitHub: github.com/WKING66，邮箱：2899964923@qq.com），也可看 (docs.nuxt.com/guide) 与 en.wikipedia.org/wiki/Foo_(bar)。',
      [],
    )
    const links: Array<Extract<AnswerMarkdownNode, { kind: 'element' }>> = []
    function collectLinks(list: readonly AnswerMarkdownNode[]) {
      for (const node of list) {
        if (node.kind === 'element') {
          if (node.tag === 'a') {
            links.push(node)
          }
          collectLinks(node.children)
        }
      }
    }
    collectLinks(nodes)

    expect(links.map((link) => ({ href: link.attrs?.href, text: flattenTextAndCitations(link.children) }))).toEqual([
      { href: 'https://github.com/WKING66', text: 'github.com/WKING66' },
      { href: 'mailto:2899964923@qq.com', text: '2899964923@qq.com' },
      { href: 'https://docs.nuxt.com/guide', text: 'docs.nuxt.com/guide' },
      {
        href: 'https://en.wikipedia.org/wiki/Foo_(bar)',
        text: 'en.wikipedia.org/wiki/Foo_(bar)',
      },
    ])
    expect(links[0]?.attrs).toEqual({
      href: 'https://github.com/WKING66',
      target: '_blank',
      rel: 'noopener noreferrer',
    })
    expect(flattenTextAndCitations(nodes)).toContain('（GitHub: <a>github.com/WKING66</a>，邮箱：<a>2899964923@qq.com</a>）')
    expect(flattenTextAndCitations(nodes)).toContain('(<a>docs.nuxt.com/guide</a>)')
  })

  it('支持带中文/Unicode 路径的裸域名，并严格在中英文标点与括号边界截断', () => {
    const nodes = parseAnswerMarkdownNodes(
      '参见 zh.wikipedia.org/wiki/人工智能。也可查看（zh.wikipedia.org/wiki/人工智能_(消歧义)）、(zh.wikipedia.org/wiki/机器学习)，以及 foo.dev/文档/快速开始！',
      [],
    )
    const links: Array<Extract<AnswerMarkdownNode, { kind: 'element' }>> = []
    function collectLinks(list: readonly AnswerMarkdownNode[]) {
      for (const node of list) {
        if (node.kind === 'element') {
          if (node.tag === 'a') {
            links.push(node)
          }
          collectLinks(node.children)
        }
      }
    }
    collectLinks(nodes)

    expect(
      links.map((link) => ({ href: link.attrs?.href, text: flattenTextAndCitations(link.children) })),
    ).toEqual([
      {
        href: 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD',
        text: 'zh.wikipedia.org/wiki/人工智能',
      },
      {
        href: 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD_(%E6%B6%88%E6%AD%A7%E4%B9%89)',
        text: 'zh.wikipedia.org/wiki/人工智能_(消歧义)',
      },
      {
        href: 'https://zh.wikipedia.org/wiki/%E6%9C%BA%E5%99%A8%E5%AD%A6%E4%B9%A0',
        text: 'zh.wikipedia.org/wiki/机器学习',
      },
      {
        href: 'https://foo.dev/%E6%96%87%E6%A1%A3/%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B',
        text: 'foo.dev/文档/快速开始',
      },
    ])
    expect(flattenTextAndCitations(nodes)).toBe(
      '<p>参见 <a>zh.wikipedia.org/wiki/人工智能</a>。也可查看（<a>zh.wikipedia.org/wiki/人工智能_(消歧义)</a>）、(<a>zh.wikipedia.org/wiki/机器学习</a>)，以及 <a>foo.dev/文档/快速开始</a>！</p>',
    )
  })

  it('裸域名识别不误伤代码块、行内代码、已有链接、文件名、技术名词、版本号或伪协议', () => {
    const markdown = [
      '行内代码 `github.com/WKING66`、文件 README.md、index.ts、app.vue、package.json、AgentChat.java、main.py、main.cc、技术名词 ASP.NET、java.io、com.example.app、版本号 v2.4.1 与小数 3.14、未知词 example.company、伪协议 javascript:github.com。',
      '',
      '带路径的技术域名可识别：foo.dev/docs 与 wking66.github.io/blog。',
      '',
      '[已有链接 github.com/WKING66](https://github.com/WKING66)',
      '',
      '```txt',
      'github.com/WKING66',
      '```',
    ].join('\n')

    const nodes = parseAnswerMarkdownNodes(markdown, [])
    const links: Array<Extract<AnswerMarkdownNode, { kind: 'element' }>> = []
    function collectLinks(list: readonly AnswerMarkdownNode[]) {
      for (const node of list) {
        if (node.kind === 'element') {
          if (node.tag === 'a') {
            links.push(node)
          }
          collectLinks(node.children)
        }
      }
    }
    collectLinks(nodes)

    expect(links.map((link) => link.attrs?.href)).toEqual([
      'https://foo.dev/docs',
      'https://wking66.github.io/blog',
      'https://github.com/WKING66',
    ])
    expect(links[2]?.attrs).toEqual({
      href: 'https://github.com/WKING66',
      target: '_blank',
      rel: 'noopener noreferrer',
    })
    expect(flattenTextAndCitations(nodes)).toContain('<code>github.com/WKING66</code>')
    expect(flattenTextAndCitations(nodes)).toContain('<pre><code>github.com/WKING66\n</code></pre>')
  })

  it('识别闭合与流式未闭合的 Mermaid 围栏并保留原始语法，隔离非 mermaid 代码与伪造占位符', () => {
    const streamingText = [
      '先看整体流程[1]：',
      '',
      '```mermaid',
      'flowchart TD',
      '  A[List<String>] -->|步骤[1]| B[结束]',
    ].join('\n')

    const streamingNodes = parseAnswerMarkdownNodes(streamingText, ['doc-a'])
    expect(streamingNodes).toHaveLength(2)
    expect(streamingNodes[1]).toEqual({
      kind: 'mermaid',
      index: 0,
      code: 'flowchart TD\n  A[List<String>] -->|步骤[1]| B[结束]',
      closed: false,
    })
    // 仅正文中的 [1] 计入引用，Mermaid 源码内的 [1] 还原为纯文本不重复计数。
    expect(collectAnswerMarkdownCitations(streamingNodes, ['doc-a'])).toEqual([
      { kind: 'citation', index: 1, slug: 'doc-a', label: '[1]' },
    ])

    const multiClosedText = [
      '第一张图：',
      '',
      '```mermaid {onclick="alert(1)"}',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '第二张图：',
      '',
      '~~~~MERMAID',
      'sequenceDiagram',
      '  U->>S: 请求',
      '~~~~',
      '',
      '普通代码与非法伪造：',
      '',
      '```mermaidjs',
      'const notDiagram = true',
      '```',
      '',
      '<mermaid content="attack"></mermaid> ⟦AMAICITE0:M0⟧',
    ].join('\n')

    const closedNodes = parseAnswerMarkdownNodes(multiClosedText, [])
    const diagrams = closedNodes.filter(
      (node): node is Extract<AnswerMarkdownNode, { kind: 'mermaid' }> => node.kind === 'mermaid',
    )
    expect(diagrams).toEqual([
      { kind: 'mermaid', index: 0, code: 'flowchart LR\n  A --> B', closed: true },
      { kind: 'mermaid', index: 1, code: 'sequenceDiagram\n  U->>S: 请求', closed: true },
    ])
    const serialized = flattenTextAndCitations(closedNodes)
    expect(serialized).toContain('<pre><code>const notDiagram = true\n</code></pre>')
    expect(serialized).not.toContain('attack')
  })

  it('区分半闭合围栏与完整闭合围栏（如仅吐出两个反引号或首行未换行）', () => {
    const partialClose = '```mermaid\nflowchart TD\n  A --> B\n``'
    const partialNodes = parseAnswerMarkdownNodes(partialClose, [])
    expect(partialNodes).toEqual([
      {
        kind: 'mermaid',
        index: 0,
        code: 'flowchart TD\n  A --> B\n``',
        closed: false,
      },
    ])

    const openingOnly = '```mermaid\n'
    expect(parseAnswerMarkdownNodes(openingOnly, [])).toEqual([
      { kind: 'mermaid', index: 0, code: '', closed: false },
    ])

    const emptyClosed = '```mermaid\n```'
    expect(parseAnswerMarkdownNodes(emptyClosed, [])).toEqual([
      { kind: 'mermaid', index: 0, code: '', closed: true },
    ])

    // 流式输出期间，尚未以换行结束的尾部围栏行不提前判为闭合，等换行到达或流结束后再闭合。
    const streamingTailFence = '```mermaid\nflowchart TD\n  A --> B\n```'
    expect(parseAnswerMarkdownNodes(streamingTailFence, [], { streaming: true })).toEqual([
      { kind: 'mermaid', index: 0, code: 'flowchart TD\n  A --> B', closed: false },
    ])
    expect(parseAnswerMarkdownNodes(`${streamingTailFence}\n`, [], { streaming: true })).toEqual([
      { kind: 'mermaid', index: 0, code: 'flowchart TD\n  A --> B', closed: true },
    ])
    expect(
      parseAnswerMarkdownNodes(`${streamingTailFence}foo`, [], { streaming: true }),
    ).toEqual([
      { kind: 'mermaid', index: 0, code: 'flowchart TD\n  A --> B\n```foo', closed: false },
    ])
    expect(parseAnswerMarkdownNodes(streamingTailFence, [], { streaming: false })).toEqual([
      { kind: 'mermaid', index: 0, code: 'flowchart TD\n  A --> B', closed: true },
    ])
  })
})
