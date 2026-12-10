import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createSSRApp, defineComponent, effectScope, h, nextTick, ref, type Component } from 'vue'
import * as vueRuntime from 'vue'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { transpileModule } from 'typescript'
import {
  useAssistantCitations,
  type AssistantCitationResolverDeps,
} from '../../../app/composables/useAssistantCitations'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import * as assistantMarkdownModule from '../../../app/utils/site/assistantMarkdown'
import {
  buildCitationHref,
  createCitationTitleMap,
  filterReferencedCitations,
  formatCitationFallbackTitle,
  formatCitationIndex,
  hasVisibleBody,
  normalizeCitationSources,
  parseAnswerCitationSegments,
  resolveCitationItems,
} from '../../../app/utils/site/assistantCitations'

const V2_HEADER = '\uE000v2\uE000'
const REF1 = '\uE000r1\uE000'
const REF2 = '\uE000r2\uE000'

describe('来源引用组装与脚注解析', () => {
  it.each([
    ['\uE000v2\uE000', false],
    ['\uE000v2\uE000 \n', false],
    ['\uE000v2\uE000正文', true],
    [' \n', false],
    ['正文', true],
  ])('按正文字符判断首字是否可见 %j', (text, expected) => {
    expect(hasVisibleBody(text)).toBe(expected)
  })

  it('v2 只绑定哨兵引用，按顺序还原字面字符并过滤非法或无来源的 token', () => {
    const plain = '[1] arr[1] {{ref:1}} '
    const escaped = '\uE000\uE000r1\uE000\uE000'
    const wire =
      V2_HEADER + plain + escaped + REF1 + REF2 + '\uE000r01\uE000\uE000r999\uE000末尾\uE000r'
    expect(parseAnswerCitationSegments(wire, ['first', 'second'])).toEqual([
      { kind: 'text', text: plain + '\uE000r1\uE000' },
      { kind: 'citation', index: 1, slug: 'first', label: '[1]' },
      { kind: 'citation', index: 2, slug: 'second', label: '[2]' },
      { kind: 'text', text: '末尾' },
    ])
    expect(parseAnswerCitationSegments(wire, [])).toEqual([
      { kind: 'text', text: plain + '\uE000r1\uE000末尾' },
    ])
    expect(parseAnswerCitationSegments('', ['first'])).toEqual([])
    expect(parseAnswerCitationSegments(V2_HEADER + '普通 [1]', [])).toEqual([
      { kind: 'text', text: '普通 [1]' },
    ])
  })

  it('规范化 sources 时去重保序并兜底旧记录缺省值', () => {
    expect(normalizeCitationSources(undefined)).toEqual([])
    expect(normalizeCitationSources(null)).toEqual([])
    expect(normalizeCitationSources('not-an-array')).toEqual([])
    expect(
      normalizeCitationSources([
        ' mai-portfolio-architecture ',
        '',
        '   ',
        123,
        'hybrid-search-tuning-notes',
        'mai-portfolio-architecture',
      ]),
    ).toEqual(['mai-portfolio-architecture', 'hybrid-search-tuning-notes'])
  })

  it('按 slug 组装站内博客路由、两位序号与降级标题', () => {
    expect(buildCitationHref('mai-portfolio-architecture')).toBe('/blog/mai-portfolio-architecture')
    expect(buildCitationHref('notes/v1 调优')).toBe('/blog/notes%2Fv1%20%E8%B0%83%E4%BC%98')
    expect(formatCitationIndex(1)).toBe('01')
    expect(formatCitationIndex(12)).toBe('12')
    expect(formatCitationFallbackTitle('distributed-lock-archive')).toBe('distributed-lock-archive')
    expect(formatCitationFallbackTitle('  ')).toBe('站内文章')
  })

  it('仅高亮匹配 1..sources.length 的正文脚注，越界或无来源保持纯文本', () => {
    const sources = ['arch-guide', 'rag-notes']

    expect(parseAnswerCitationSegments('没有来源时的 [1] 说明。', [])).toEqual([
      { kind: 'text', text: '没有来源时的 [1] 说明。' },
    ])

    expect(
      parseAnswerCitationSegments(
        '架构设计见 [1]，检索调优见 [2][1]。无效编号 [0]、[01]、[3]、[abc] 保持原样。',
        sources,
      ),
    ).toEqual([
      { kind: 'text', text: '架构设计见 ' },
      { kind: 'citation', index: 1, slug: 'arch-guide', label: '[1]' },
      { kind: 'text', text: '，检索调优见 ' },
      { kind: 'citation', index: 2, slug: 'rag-notes', label: '[2]' },
      { kind: 'citation', index: 1, slug: 'arch-guide', label: '[1]' },
      { kind: 'text', text: '。无效编号 [0]、[01]、[3]、[abc] 保持原样。' },
    ])
  })

  it('结合标题缓存生成有序来源项，缺失标题时平滑降级', () => {
    expect(
      resolveCitationItems(['arch-guide', 'revoked-old-post'], {
        'arch-guide': '从零构建个人作品集全栈架构',
      }),
    ).toEqual([
      {
        index: 1,
        displayIndex: '01',
        slug: 'arch-guide',
        href: '/blog/arch-guide',
        title: '从零构建个人作品集全栈架构',
        typeLabel: '博客',
      },
      {
        index: 2,
        displayIndex: '02',
        slug: 'revoked-old-post',
        href: '/blog/revoked-old-post',
        title: 'revoked-old-post',
        typeLabel: '博客',
      },
    ])
  })

  it('合法 slug 为 constructor、toString 等原型属性名时不触发 TypeError', () => {
    const protoSlugs = ['constructor', 'toString', 'valueOf', '__proto__']
    expect(resolveCitationItems(protoSlugs, {})).toEqual([
      {
        index: 1,
        displayIndex: '01',
        slug: 'constructor',
        href: '/blog/constructor',
        title: 'constructor',
        typeLabel: '博客',
      },
      {
        index: 2,
        displayIndex: '02',
        slug: 'toString',
        href: '/blog/toString',
        title: 'toString',
        typeLabel: '博客',
      },
      {
        index: 3,
        displayIndex: '03',
        slug: 'valueOf',
        href: '/blog/valueOf',
        title: 'valueOf',
        typeLabel: '博客',
      },
      {
        index: 4,
        displayIndex: '04',
        slug: '__proto__',
        href: '/blog/__proto__',
        title: '__proto__',
        typeLabel: '博客',
      },
    ])

    const map = createCitationTitleMap({ constructor: 'Java 构造器笔记' })
    expect(resolveCitationItems(['constructor', 'toString'], map)).toEqual([
      {
        index: 1,
        displayIndex: '01',
        slug: 'constructor',
        href: '/blog/constructor',
        title: 'Java 构造器笔记',
        typeLabel: '博客',
      },
      {
        index: 2,
        displayIndex: '02',
        slug: 'toString',
        href: '/blog/toString',
        title: 'toString',
        typeLabel: '博客',
      },
    ])
  })

  it('流式输出期间隐藏底部来源，完成后仅展示正文中实际被引用的来源并保持原始序号', () => {
    const sources = ['unused-candidate', 'arch-guide', 'rag-notes']
    const titles = {
      'unused-candidate': '未被引用的候选文章',
      'arch-guide': '全栈架构设计',
      'rag-notes': '混合检索调优',
    }
    const citations = resolveCitationItems(sources, titles)

    // 流式阶段即使已有 [2] 和候选 sources，也暂不展示底部来源列表。
    const streamingSegments = parseAnswerCitationSegments('架构实践参考 [2]', sources)
    expect(filterReferencedCitations(streamingSegments, citations, true)).toEqual([])

    // 完成后仅展示实际被引用的 [2] 与 [3]，忽略未引用的 [1]，且保留 02/03 序号对应正文脚注。
    const completedSegments = parseAnswerCitationSegments(
      '架构实践参考 [2]，检索调优见 [3]。',
      sources,
    )
    expect(filterReferencedCitations(completedSegments, citations, false)).toEqual([
      {
        index: 2,
        displayIndex: '02',
        slug: 'arch-guide',
        href: '/blog/arch-guide',
        title: '全栈架构设计',
        typeLabel: '博客',
      },
      {
        index: 3,
        displayIndex: '03',
        slug: 'rag-notes',
        href: '/blog/rag-notes',
        title: '混合检索调优',
        typeLabel: '博客',
      },
    ])

    // 旧记录中 sources 非空但正文没有任何有效 [N] 脚注时，不误展示候选来源。
    const unreferencedSegments = parseAnswerCitationSegments(
      '这是没有引用脚注的普通回答。',
      sources,
    )
    expect(filterReferencedCitations(unreferencedSegments, citations, false)).toEqual([])
    expect(filterReferencedCitations([], citations, false)).toEqual([])
    expect(filterReferencedCitations(completedSegments, [], false)).toEqual([])
  })

  it('跳过代码块、行内代码、转义、Markdown 链接/图片与 URL 中的 [N]，并保留正文脚注', () => {
    const sources = ['arch-guide', 'rag-notes', 'pg-notes']
    const titles = {
      'arch-guide': '全栈架构设计',
      'rag-notes': '混合检索调优',
      'pg-notes': 'PostgreSQL 实践',
    }
    const citations = resolveCitationItems(sources, titles)

    const answer = [
      'PostgreSQL [3] 与文章[1] 用于说明架构，连续脚注 [1][3] 也有效。',
      '行内代码 `items[2]` 与双反引号 ``use `arr[2]` here`` 不应识别。',
      '未加反引号的数组下标 arr[1] 与 items_0[2] 不应识别，详见文章[1]。',
      '反斜杠转义 \\[2] 不应识别，但双反斜杠后 \\\\[1] 仍为有效脚注。',
      '链接 [说明](https://example.com/a[2])、[2](https://example.com)、[2]()、![2]()、![图[2]](https://example.com/a.png) 不应识别。',
      '引用链接 [混合检索文档][2] 与定义行不应识别：',
      '[2]: https://example.com/ref[2]',
      '裸链 https://example.com/api?items[2]=1&page[2]=3 和尖括号 <https://example.com/x?a[2]=1> 不应识别，句末见 https://example.com。[3]',
      '```ts',
      'const value = items[2]',
      '```',
      '~~~python',
      'print(data[2])',
      '~~~',
    ].join('\n')

    const segments = parseAnswerCitationSegments(answer, sources)
    const citedIndices = segments
      .filter((segment) => segment.kind === 'citation')
      .map((segment) => segment.index)
    expect(citedIndices).toEqual([3, 1, 1, 3, 1, 1, 3])
    expect(filterReferencedCitations(segments, citations, false).map((item) => item.index)).toEqual(
      [1, 3],
    )

    // 流式输出中尚未闭合的围栏代码块同样不能把其中的 [2] 误识别为引用。
    const unclosedFence = '说明见 [1]\n```js\nconst next = arr[2]'
    const unclosedSegments = parseAnswerCitationSegments(unclosedFence, sources)
    expect(
      unclosedSegments
        .filter((segment) => segment.kind === 'citation')
        .map((segment) => segment.index),
    ).toEqual([1])
  })

  it('数组下标 arr[1] 与真实脚注 [2] 混排及空目标链接 [2]() 均保持前后端一致', () => {
    const sources = ['arch-guide', 'rag-notes']
    const mixed = parseAnswerCitationSegments(
      '读取 arr[1] 和 items_0[2]，详见文章[2]，空链接 [2]()。',
      sources,
    )
    expect(mixed).toEqual([
      { kind: 'text', text: '读取 arr[1] 和 items_0[2]，详见文章' },
      { kind: 'citation', index: 2, slug: 'rag-notes', label: '[2]' },
      { kind: 'text', text: '，空链接 [2]()。' },
    ])

    // 与后端局部 (?i:https?) 对齐：Unicode K (\u212a) 不视为 ASCII 下标前缀，转义空目标链接 [甲\] [1]]() 完整保护。
    const unicodeAndEscaped = parseAnswerCitationSegments(
      '温度 \u212a[1] 与转义空链接 [甲\\] [1]]()',
      sources,
    )
    expect(unicodeAndEscaped).toEqual([
      { kind: 'text', text: '温度 \u212a' },
      { kind: 'citation', index: 1, slug: 'arch-guide', label: '[1]' },
      { kind: 'text', text: ' 与转义空链接 [甲\\] [1]]()' },
    ])
  })
})

/** 编译真实的 AssistantTurnAnswer.vue 并执行服务端渲染，校验模板交互语义与流式行为。 */
function loadAssistantTurnAnswerComponent(): Component {
  const source = readFileSync(
    new URL('../../../app/components/site/AssistantTurnAnswer.vue', import.meta.url),
    'utf8',
  )
  const { descriptor } = parse(source, { filename: 'AssistantTurnAnswer.vue' })
  const compiledScript = compileScript(descriptor, { id: 'assistant-turn-answer' })
  const compiledTemplate = compileTemplate({
    id: 'assistant-turn-answer',
    filename: 'AssistantTurnAnswer.vue',
    source: descriptor.template!.content,
    compilerOptions: {
      bindingMetadata: compiledScript.bindings,
    },
  })

  const scriptJs = transpileModule(compiledScript.content, {
    compilerOptions: { module: 1 },
  }).outputText
  const templateJs = transpileModule(compiledTemplate.code, {
    compilerOptions: { module: 1 },
  }).outputText

  const loadModule = (code: string) => {
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    const fakeRequire = (specifier: string) => {
      if (specifier === 'vue') {
        return vueRuntime
      }
      if (specifier === '../../utils/site/assistantCitations') {
        return assistantCitationsModule
      }
      if (specifier === '../../utils/site/assistantMarkdown') {
        return assistantMarkdownModule
      }
      throw new Error(`Unexpected import in AssistantTurnAnswer test: ${specifier}`)
    }
    const runner = new Function('require', 'module', 'exports', code)
    runner(fakeRequire, mod, mod.exports)
    return mod.exports
  }

  const component = loadModule(scriptJs).default as Component & { render?: unknown }
  const { render } = loadModule(templateJs)
  return {
    ...component,
    render: render as Component,
  } as Component
}

describe('AssistantTurnAnswer 渲染与无障碍语义', () => {
  const AssistantTurnAnswer = loadAssistantTurnAnswerComponent()
  const NuxtLinkStub = defineComponent({
    name: 'NuxtLink',
    props: { to: { type: String, required: true } },
    setup(props, { slots, attrs }) {
      return () => h('a', { ...attrs, href: props.to }, slots.default?.())
    },
  })

  async function renderAnswer(props: {
    text: string
    sources: readonly string[]
    titles: Readonly<Record<string, string>>
    streaming?: boolean
    showCaret?: boolean
  }) {
    const app = createSSRApp({
      render: () => h(AssistantTurnAnswer, props),
    })
    app.component('NuxtLink', NuxtLinkStub)
    return renderToString(app)
  }

  it('v2 空白正文被中止后不生成空白回答气泡', async () => {
    const html = await renderAnswer({
      text: V2_HEADER + ' \n',
      sources: [],
      titles: {},
      streaming: false,
      showCaret: false,
    })
    expect(html).not.toContain('stream-content')
  })

  it('v2 回答在来源暂缺时隐藏线标记，终态解包链接并显示对应卡片', async () => {
    const text = `${V2_HEADER}[**标题**](${REF1}) [外链${REF2}](https://example.com/docs) 普通 [1]`
    const titles = { alpha: '第一篇', beta: '第二篇' }
    const streaming = await renderAnswer({ text, sources: [], titles, streaming: true })
    expect(streaming).not.toContain('\uE000')
    expect(streaming).not.toContain('<button')
    expect(streaming).not.toContain('source-section')
    expect(streaming).toContain('普通 [1]')

    const completed = await renderAnswer({ text, sources: ['alpha', 'beta'], titles })
    expect(completed).not.toContain('\uE000')
    expect(completed).toContain('<strong>标题</strong><button')
    expect(completed).toContain('>外链</a><button')
    expect(completed).toContain('href="/blog/alpha"')
    expect(completed).toContain('href="/blog/beta"')
    expect(completed).toContain('普通 [1]')
  })

  it('流式输出与可恢复断流期间仅渲染不可聚焦文本脚注，并隐藏底部来源列表', async () => {
    const streamingHtml = await renderAnswer({
      text: '正在输出 [1]，暂未完成。',
      sources: ['arch-guide', 'unused-candidate'],
      titles: { 'arch-guide': '全栈架构设计', 'unused-candidate': '候选文章' },
      streaming: true,
      showCaret: true,
    })
    expect(streamingHtml).not.toContain('<button')
    expect(streamingHtml).toContain(
      '<p>正在输出 <span class="cite-ref cite-ref-static">[1]</span>，暂未完成。<span class="stream-caret" aria-hidden="true"></span></p>',
    )
    expect(streamingHtml).not.toContain('class="source-section"')

    // 可恢复断流：turn 仍处于运行态（streaming=true），但 progress 已清空（showCaret=false）。
    const disconnectedHtml = await renderAnswer({
      text: '断流前已输出 [1]。',
      sources: ['arch-guide', 'unused-candidate'],
      titles: { 'arch-guide': '全栈架构设计', 'unused-candidate': '候选文章' },
      streaming: true,
      showCaret: false,
    })
    expect(disconnectedHtml).not.toContain('<button')
    expect(disconnectedHtml).toContain('<span class="cite-ref cite-ref-static">[1]</span>')
    expect(disconnectedHtml).not.toContain('class="stream-caret"')
    expect(disconnectedHtml).not.toContain('class="source-section"')
  })

  it('非流式且来源命中最终过滤列表时渲染可聚焦 button，Markdown 富文本与脚注自然混排且代码块中 [2] 保持纯文本', async () => {
    const completedHtml = await renderAnswer({
      text: '架构设计参考**核心实践**[1]，代码 `items[2]` 不应成按钮。\n\n- 列表条目 [1]\n- 外链 [文档](https://example.com/guide)',
      sources: ['arch-guide', 'rag-notes'],
      titles: { 'arch-guide': '全栈架构设计', 'rag-notes': '混合检索调优' },
      streaming: false,
      showCaret: false,
    })
    expect(completedHtml).toContain(
      '<strong>核心实践</strong><button type="button" class="cite-ref"',
    )
    expect(completedHtml).toContain('aria-label="定位至来源 01：全栈架构设计"')
    expect(completedHtml).toContain('<code>items[2]</code>')
    expect(completedHtml).toContain('<ul><li>列表条目 <button type="button" class="cite-ref"')
    expect(completedHtml).toContain(
      '<a href="https://example.com/guide" target="_blank" rel="noopener noreferrer">文档</a>',
    )
    expect(completedHtml).toContain('class="source-section"')
    expect(completedHtml).toContain('href="/blog/arch-guide"')
    expect(completedHtml).not.toContain('href="/blog/rag-notes"')
    expect(completedHtml).not.toContain('**核心实践**')
  })

  it('仅出现在四空格缩进代码块中的 [1] 保持纯代码文本，底部来源列表不误展示该来源', async () => {
    const codeOnlyHtml = await renderAnswer({
      text: '代码示例：\n\n    const item = list[1]',
      sources: ['arch-guide'],
      titles: { 'arch-guide': '全栈架构设计' },
      streaming: false,
      showCaret: false,
    })
    expect(codeOnlyHtml).toContain('<pre><code>const item = list[1]')
    expect(codeOnlyHtml).not.toContain('<button')
    expect(codeOnlyHtml).not.toContain('class="source-section"')
    expect(codeOnlyHtml).not.toContain('href="/blog/arch-guide"')
  })
})

describe('来源标题缓存、懒加载与撤回降级', () => {
  function createDeps(
    overrides: Partial<AssistantCitationResolverDeps> = {},
  ): AssistantCitationResolverDeps {
    return {
      fetchPublicMeta: vi.fn().mockResolvedValue([]),
      ...overrides,
    }
  }

  it('命中初始缓存时不额外请求网络', async () => {
    const deps = createDeps()
    const scope = effectScope()
    const resolver = scope.run(() =>
      useAssistantCitations({
        initialTitles: { 'arch-guide': '全栈架构笔记' },
        deps,
      }),
    )!

    await resolver.ensureTitles(['arch-guide'])
    expect(deps.fetchPublicMeta).not.toHaveBeenCalled()
    expect(resolver.titles.value['arch-guide']).toBe('全栈架构笔记')
    scope.stop()
  })

  it('预热后只批查目录外的 slug，并缓存成功响应中缺失的来源', async () => {
    const fetchPublicMeta = vi
      .fn<AssistantCitationResolverDeps['fetchPublicMeta']>()
      .mockResolvedValueOnce([
        { slug: 'arch-guide', title: '从零构建个人作品集全栈架构' },
        { slug: 'rag-notes', title: '混合检索与召回调优笔记' },
      ])
      .mockResolvedValueOnce([
        { slug: 'older-published', title: '早期公开文章' },
        { slug: 'constructor', title: '构造器实践' },
      ])
    const scope = effectScope()
    const resolver = scope.run(() => useAssistantCitations({ deps: { fetchPublicMeta } }))!

    const historySources = ['arch-guide', 'older-published', 'constructor', 'revoked-article']
    await resolver.ensureTitles(historySources)

    expect(fetchPublicMeta).toHaveBeenCalledTimes(2)
    expect(fetchPublicMeta).toHaveBeenNthCalledWith(1, expect.any(AbortSignal))
    expect(fetchPublicMeta).toHaveBeenNthCalledWith(2, expect.any(AbortSignal), [
      'older-published',
      'constructor',
      'revoked-article',
    ])
    expect(resolver.titles.value['arch-guide']).toBe('从零构建个人作品集全栈架构')
    expect(resolver.titles.value['rag-notes']).toBe('混合检索与召回调优笔记')
    expect(resolver.titles.value['older-published']).toBe('早期公开文章')
    expect(resolver.titles.value['constructor']).toBe('构造器实践')
    // 历史来源保留 slug，已确认缺失的元数据不重复请求。
    expect(historySources).toEqual([
      'arch-guide',
      'older-published',
      'constructor',
      'revoked-article',
    ])
    await resolver.ensureTitles(['revoked-article'])
    expect(fetchPublicMeta).toHaveBeenCalledTimes(2)
    expect(resolver.titles.value['revoked-article']).toBeUndefined()
    scope.stop()
  })

  it('抽屉关闭时不触发列表或详情拉取，打开后按有界并发按需补查', async () => {
    const drawerOpen = ref(false)
    let inFlight = 0
    let peakInFlight = 0
    const deferred = new Map<string, () => void>()

    const fetchPublicMeta = vi
      .fn<AssistantCitationResolverDeps['fetchPublicMeta']>()
      .mockResolvedValueOnce([{ slug: 'cached-in-catalog', title: '公开列表文章' }])
      .mockImplementation(async (_signal, slugs = []) => {
        inFlight++
        peakInFlight = Math.max(peakInFlight, inFlight)
        await new Promise<void>((resolve) => {
          deferred.set(slugs[0]!, resolve)
        })
        inFlight--
        return slugs.map((slug) => ({ slug, title: `标题:${slug}` }))
      })

    const scope = effectScope()
    const resolver = scope.run(() =>
      useAssistantCitations({
        initialTitles: { 'home-post': '首页已缓存文章' },
        active: drawerOpen,
        maxConcurrency: 2,
        deps: { fetchPublicMeta },
      }),
    )!

    const missing = Array.from({ length: 201 }, (_, index) => `s${index + 1}`)
    await resolver.ensureTitles(['home-post', 'cached-in-catalog', ...missing])
    expect(fetchPublicMeta).not.toHaveBeenCalled()
    expect(resolver.titles.value['home-post']).toBe('首页已缓存文章')

    // 预热完成后最多并发两个批次，每批最多 50 个。
    drawerOpen.value = true
    await nextTick()
    await vi.waitFor(() => expect(fetchPublicMeta).toHaveBeenCalledTimes(3))
    expect(fetchPublicMeta).toHaveBeenNthCalledWith(
      2,
      expect.any(AbortSignal),
      missing.slice(0, 50),
    )
    expect(fetchPublicMeta).toHaveBeenNthCalledWith(
      3,
      expect.any(AbortSignal),
      missing.slice(50, 100),
    )
    expect(peakInFlight).toBe(2)

    deferred.get('s1')?.()
    deferred.get('s51')?.()
    await vi.waitFor(() => expect(fetchPublicMeta).toHaveBeenCalledTimes(5))
    expect(peakInFlight).toBe(2)

    // 中途关闭抽屉，最后一批留到重开后再发。
    drawerOpen.value = false
    await nextTick()
    deferred.get('s101')?.()
    deferred.get('s151')?.()
    await vi.waitFor(() => expect(resolver.titles.value['s200']).toBe('标题:s200'))
    expect(fetchPublicMeta).toHaveBeenCalledTimes(5)
    expect(resolver.titles.value['s201']).toBeUndefined()

    drawerOpen.value = true
    await nextTick()
    await vi.waitFor(() => expect(fetchPublicMeta).toHaveBeenCalledTimes(6))
    expect(fetchPublicMeta).toHaveBeenLastCalledWith(expect.any(AbortSignal), ['s201'])
    deferred.get('s201')?.()
    await vi.waitFor(() => expect(resolver.titles.value['s201']).toBe('标题:s201'))
    expect(peakInFlight).toBe(2)
    scope.stop()
  })

  it('临时网络错误不会永久屏蔽后续重试，且卸载后中止在途请求', async () => {
    let observedSignal: AbortSignal | undefined
    const fetchPublicMeta = vi
      .fn<AssistantCitationResolverDeps['fetchPublicMeta']>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async (signal) => {
        observedSignal = signal
        return [{ slug: 'recovered-post', title: '恢复后的标题' }]
      })
    const scope = effectScope()
    const resolver = scope.run(() => useAssistantCitations({ deps: { fetchPublicMeta } }))!

    await resolver.ensureTitles(['recovered-post'])
    expect(resolver.titles.value['recovered-post']).toBeUndefined()

    await resolver.ensureTitles(['recovered-post'])
    expect(resolver.titles.value['recovered-post']).toBe('恢复后的标题')
    expect(observedSignal?.aborted).toBe(false)

    scope.stop()
    expect(observedSignal?.aborted).toBe(true)
  })

  it('默认请求打开时预热，批查使用同一个轻量端点并重试暂时失败', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ code: 'OK', data: [{ slug: 'latest', title: '最新博客' }] }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError('network failure'))
      .mockResolvedValueOnce(
        Response.json({ code: 'OK', data: [{ slug: 'old', title: '旧博客' }] }),
      )
    vi.stubGlobal('fetch', fetchMock)
    const scope = effectScope()
    const active = ref(false)
    try {
      const resolver = scope.run(() => useAssistantCitations({ active }))!
      expect(fetchMock).not.toHaveBeenCalled()
      active.value = true
      await vi.waitFor(() => expect(resolver.titles.value.latest).toBe('最新博客'))
      await resolver.ensureTitles(['old', 'hidden', ' old ', ' ', 'invalid/legacy'])
      expect(resolver.titles.value.old).toBeUndefined()
      await resolver.ensureTitles(['old', 'hidden'])
      await resolver.ensureTitles(['old', 'hidden'])
      expect(resolver.titles.value.old).toBe('旧博客')
      await resolver.ensureTitles(['hidden'])
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        '/api/v1/blogs/meta',
        '/api/v1/blogs/meta?slugs=old&slugs=hidden',
        '/api/v1/blogs/meta?slugs=old&slugs=hidden',
        '/api/v1/blogs/meta?slugs=old&slugs=hidden',
      ])
    } finally {
      scope.stop()
      vi.unstubAllGlobals()
    }
  })
})
