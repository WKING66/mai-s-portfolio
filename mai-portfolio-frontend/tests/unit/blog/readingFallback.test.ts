import { createSSRApp, defineComponent, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import {
  BlogCodeBlockFallback,
  BlogMermaidFallback,
  defineAsyncReadingComponent,
  readingCodeSource,
  readingMermaidSource,
  readingNodeText,
} from '../../../app/utils/blog/readingFallbacks'

const renderComponent = (component: Parameters<typeof h>[0], props: Record<string, unknown>) =>
  renderToString(createSSRApp(defineComponent({ render: () => h(component, props) })))

describe('阅读页异步组件分块失败兜底', () => {
  it('从 Comark 节点提取完整源码，并优先使用解析器投影字段', () => {
    const node = ['pre', { code: 'ignored' }, ['code', {}, 'line 1\n', ['span', {}, '<tag>']]]
    expect(readingNodeText(node)).toBe('line 1\n<tag>')
    expect(readingCodeSource({ code: 'explicit', __node: node })).toBe('explicit')
    expect(readingCodeSource({ __node: node })).toBe('line 1\n<tag>')
    expect(readingMermaidSource({ content: 'flowchart TD', __node: node })).toBe('flowchart TD')
    expect(readingMermaidSource({ __node: node })).toBe('line 1\n<tag>')
  })

  it('代码块兜底以纯文本展示完整源码，不执行源码中的 HTML 或属性', async () => {
    const source = '<script>alert(1)</script>\n<img src=x onerror=alert(2)>'
    const html = await renderComponent(BlogCodeBlockFallback, {
      code: source,
      language: 'html',
      filename: 'unsafe.html',
    })
    expect(html).toContain('unsafe.html')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('data-highlight="fallback"')
  })

  it('Mermaid 兜底以纯文本展示完整源码，不创建图表或执行源码', async () => {
    const source = 'flowchart TD\nA[<img src=x onerror=alert(1)>] --> B'
    const html = await renderComponent(BlogMermaidFallback, {
      __node: ['mermaid', { content: source }],
      content: source,
    })
    expect(html).toContain('flowchart TD')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<svg')
    expect(html).toContain('blog-mermaid-fallback')
  })

  it('异步组件分块请求失败时渲染兜底组件并保留节点属性', async () => {
    const CodeBlock = defineAsyncReadingComponent(
      () => Promise.reject(new Error('chunk 404')),
      BlogCodeBlockFallback,
    )
    const codeHtml = await renderComponent(CodeBlock, {
      code: 'const complete = "<script>"',
      language: 'typescript',
    })
    expect(codeHtml).toContain('const complete = &quot;&lt;script&gt;&quot;')
    expect(codeHtml).toContain('代码块组件未能加载')
    expect(codeHtml).not.toContain('data-highlight="pending"')

    const Mermaid = defineAsyncReadingComponent(
      () => Promise.reject(new Error('chunk 404')),
      BlogMermaidFallback,
    )
    const mermaidHtml = await renderComponent(Mermaid, {
      content: 'flowchart TD\nA --> B',
    })
    expect(mermaidHtml).toContain('flowchart TD\nA --&gt; B')
    expect(mermaidHtml).toContain('图表组件未能加载')
  })

  it('分块正常时仍渲染真实组件，不进入兜底分支', async () => {
    const Loaded = defineComponent({
      props: { code: { type: String, default: '' } },
      setup(props) {
        return () => h('div', { class: 'loaded-code' }, props.code)
      },
    })
    const CodeBlock = defineAsyncReadingComponent(
      () => Promise.resolve(Loaded),
      BlogCodeBlockFallback,
    )
    const html = await renderComponent(CodeBlock, { code: 'loaded source' })
    expect(html).toContain('class="loaded-code"')
    expect(html).toContain('loaded source')
    expect(html).not.toContain('代码块组件未能加载')
  })
})
