import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import * as Vue from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import { textContent } from 'comark/utils'
import { BLOG_PROSE_COMPONENTS } from '../../../app/utils/blog/proseElements'
import { BLOG_CHAPTER_STATE } from '../../../app/utils/blog/chapters'
import { CODE_FOLD, CODE_THEMES, codeLabel } from '../../../app/constants/codeThemes'

function compileSfcTemplate(relativePath: string, id: string): Vue.RenderFunction {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const { descriptor } = parse(source, { filename: id })
  const { code, errors } = compileTemplate({
    source: descriptor.template!.content,
    filename: id,
    id,
    compilerOptions: { mode: 'function', isTS: true },
  })
  if (errors.length) {
    throw new Error(`${id} 模板编译失败: ${errors.join('; ')}`)
  }
  const transpiled = transpileModule(code, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText
  return new Function('Vue', transpiled)(Vue) as Vue.RenderFunction
}

function compileSfcScript(relativePath: string): string {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  return transpileModule(
    descriptor.scriptSetup!.content.replace(
      /^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n?/gm,
      '',
    ),
    { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
  ).outputText
}

describe('静态正文函数式原语（BLOG_PROSE_COMPONENTS）', () => {
  it('保持与 Nuxt UI Prose 相同的类名、对齐语义与自定义属性透传', async () => {
    const html = await renderToString(
      Vue.createSSRApp(
        Vue.defineComponent({
          render: () =>
            Vue.h('div', {}, [
              Vue.h(BLOG_PROSE_COMPONENTS.h2, { id: 'sec-1' }, () => '章节标题'),
              Vue.h(BLOG_PROSE_COMPONENTS.p, {}, () => '正文段落'),
              Vue.h(BLOG_PROSE_COMPONENTS.ul, { class: 'contains-task-list' }, () => [
                Vue.h(BLOG_PROSE_COMPONENTS.li, {}, () => '任务项'),
              ]),
              Vue.h(BLOG_PROSE_COMPONENTS.hr),
              Vue.h(
                BLOG_PROSE_COMPONENTS.code,
                { lang: 'ts', class: 'foo,bar' },
                () => 'const x=1',
              ),
              Vue.h(BLOG_PROSE_COMPONENTS.table, {}, () => [
                Vue.h(BLOG_PROSE_COMPONENTS.thead, {}, () => [
                  Vue.h(BLOG_PROSE_COMPONENTS.tr, {}, () => [
                    Vue.h(BLOG_PROSE_COMPONENTS.th, { align: 'right' }, () => '数值'),
                  ]),
                ]),
                Vue.h('tbody', {}, [
                  Vue.h(BLOG_PROSE_COMPONENTS.tr, {}, () => [
                    Vue.h(BLOG_PROSE_COMPONENTS.td, { align: 'center' }, () => '42'),
                  ]),
                ]),
              ]),
            ]),
        }),
      ),
    )

    expect(html).toContain('<h2 id="sec-1" class="relative text-2xl')
    expect(html).toContain('<p class="my-5 leading-7 text-pretty">正文段落</p>')
    expect(html).toContain(
      '<ul class="list-disc ps-6 my-5 marker:text-(--ui-border-accented) contains-task-list">',
    )
    expect(html).toContain('<hr class="border-t border-default my-12">')
    expect(html).toContain(
      '<code class="px-1.5 py-0.5 text-sm font-mono font-medium rounded-md inline-block border border-muted text-highlighted bg-muted foo bar">const x=1</code>',
    )
    expect(html).not.toContain('lang="ts"')
    expect(html).toContain('<div class="relative my-5 overflow-x-auto rounded-md')
    expect(html).toContain('<table class="w-full border-separate border-spacing-0 rounded-md">')
    expect(html).toContain('text-end')
    expect(html).toContain('text-center')
    expect(html).not.toContain('align="right"')
    expect(html).not.toContain('align="center"')
  })
})

describe('BlogChapter 轻量原生折叠按钮与无障碍属性', () => {
  const renderChapter = compileSfcTemplate(
    '../../../app/components/blog/BlogChapter.vue',
    'BlogChapter.vue',
  )
  const chapterScript = compileSfcScript('../../../app/components/blog/BlogChapter.vue')

  async function renderBlogChapter(collapsedInitial: boolean) {
    const toggle = vi.fn()
    const collapsed = Vue.shallowRef(collapsedInitial ? new Set(['intro']) : new Set<string>())
    const chapterState = {
      idPrefix: 'public:1',
      collapsed,
      ready: Vue.shallowRef<Set<string> | null>(null),
      serverRendered: true,
      hydrated: vi.fn(),
      toggle,
      observeBody: () => () => {},
    }
    const props = {
      chapterId: 'intro',
      title: '背景说明',
      level: 2,
      __node: [
        'blog-chapter',
        { chapterId: 'intro' },
        ['template', { name: 'heading' }],
        ['p', {}, '内容'],
      ],
    }
    const bindings = runInNewContext(
      chapterScript +
        '\n;({ chapterState, collapsed, contentReady, bodyId, leaf, serverRendered })',
      {
        ...Vue,
        onMounted: () => {},
        onBeforeUnmount: () => {},
        BLOG_CHAPTER_STATE,
        defineProps: () => props,
        inject: () => chapterState,
        useTemplateRef: () => Vue.ref(null),
      },
    ) as Record<string, unknown>

    const app = Vue.createSSRApp(
      Vue.defineComponent({
        props: {
          chapterId: { type: String, required: true },
          title: { type: String, required: true },
          level: { type: Number, required: true },
          __node: { type: Array, required: true },
        },
        setup() {
          return bindings
        },
        render: renderChapter,
      }),
      props,
    )
    return {
      html: await renderToString(app),
      toggle,
    }
  }

  it('展开态与折叠态输出原生 button、正确 ARIA 属性与纯装饰 SVG，不含 UButton', async () => {
    const source = readFileSync(
      new URL('../../../app/components/blog/BlogChapter.vue', import.meta.url),
      'utf8',
    )
    expect(source).not.toContain('<UButton')

    const expanded = await renderBlogChapter(false)
    expect(expanded.html).toContain('<button type="button"')
    expect(expanded.html).toContain('aria-label="收起章节：背景说明"')
    expect(expanded.html).toContain('aria-expanded="true"')
    expect(expanded.html).toContain('aria-controls="blog-chapter-public%3A1-intro"')
    expect(expanded.html).toContain('aria-hidden="true"')
    expect(expanded.html).toContain('data-collapsed="false"')
    expect(expanded.html).not.toContain('is-collapsed')

    const folded = await renderBlogChapter(true)
    expect(folded.html).toContain('aria-label="展开章节：背景说明"')
    expect(folded.html).toContain('aria-expanded="false"')
    expect(folded.html).toContain('is-collapsed')
    expect(folded.html).toContain('data-reading-folded="true"')
    expect(folded.html).toContain('inert')
  })
})

describe('BlogCodeBlock 轻量原生工具栏与代码块渲染', () => {
  const renderCodeBlock = compileSfcTemplate(
    '../../../app/components/blog/BlogCodeBlock.vue',
    'BlogCodeBlock.vue',
  )
  const codeBlockScript = compileSfcScript('../../../app/components/blog/BlogCodeBlock.vue')

  async function renderCode(code: string, options: { language?: string; filename?: string } = {}) {
    const props = {
      code,
      language: options.language ?? 'typescript',
      filename: options.filename,
      style: undefined,
    }
    const bindings = runInNewContext(
      codeBlockScript +
        '\n;({ props, theme, label, source, expanded, isLongCodeBlock, highlighted, CodeContent, pointerDown, toggleCode, copy, copied, CODE_THEMES, CODE_FOLD })',
      {
        ...Vue,
        onMounted: () => {},
        onBeforeUnmount: () => {},
        defineOptions: () => {},
        defineProps: () => props,
        useTemplateRef: () => Vue.ref(null),
        useClipboard: () => ({ copy: vi.fn(), copied: Vue.ref(false) }),
        textContent,
        CODE_THEMES,
        CODE_FOLD,
        codeLabel,
        document: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
        window: { getSelection: () => null, scrollTo: vi.fn() },
        AbortController,
        requestAnimationFrame: vi.fn(),
        cancelAnimationFrame: vi.fn(),
      },
    ) as Record<string, unknown>

    const app = Vue.createSSRApp(
      Vue.defineComponent({
        components: { CodeContent: bindings.CodeContent as Vue.Component },
        setup() {
          return bindings
        },
        render: renderCodeBlock,
      }),
    )
    return renderToString(app)
  }

  it('不依赖 USelect/UButton/ProsePre，正确渲染原生主题选择器、复制按钮与转义源码', async () => {
    const source = readFileSync(
      new URL('../../../app/components/blog/BlogCodeBlock.vue', import.meta.url),
      'utf8',
    )
    expect(source).not.toContain('<USelect')
    expect(source).not.toContain('<UButton')
    expect(source).not.toContain('<ProsePre')

    const html = await renderCode('const tag = "<script>alert(1)</script>"', {
      language: 'ts',
      filename: 'demo.ts',
    })
    expect(html).toContain('<select')
    expect(html).toContain('aria-label="demo.ts代码主题"')
    for (const themeItem of CODE_THEMES) {
      expect(html).toContain(`value="${themeItem.value}"`)
      expect(html).toContain(themeItem.label)
    }
    expect(html).toContain('aria-label="复制 demo.ts"')
    expect(html).toContain('<pre tabindex="0" aria-label="demo.ts代码内容"')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('展开全部代码')
  })

  it('超过折叠阈值的长代码块输出原生展开按钮与折叠视口状态', async () => {
    const longCode = Array.from(
      { length: CODE_FOLD.threshold + 5 },
      (_, i) => `line ${i + 1}`,
    ).join('\n')
    const html = await renderCode(longCode, { language: 'ts' })
    expect(html).toContain('data-code-collapsed="true"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('展开全部代码')
  })
})
