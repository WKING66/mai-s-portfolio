import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createSSRApp, defineComponent, h } from 'vue'
import * as vueRuntime from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'

const blogIndexPath = new URL('../../../app/pages/blog/index.vue', import.meta.url)

function compileBlogIndexRender() {
  const source = readFileSync(blogIndexPath, 'utf8')
  const { descriptor } = parse(source, { filename: 'blog-index.vue' })
  const compiled = compileTemplate({
    source: descriptor.template!.content,
    filename: 'blog-index.vue',
    id: 'blog-index',
  })
  const renderCode = compiled.code
    .replace(/import\s+\{([^}]+)\}\s+from\s+["']vue["']/g, (_match, names: string) => {
      return `const {${names.replace(/\bas\b/g, ':')}} = vue`
    })
    .replace('export function render', 'return function render')
  return new Function('vue', renderCode)(vueRuntime) as (...args: unknown[]) => unknown
}

async function renderBlogIndex(state: {
  status: 'idle' | 'pending' | 'success' | 'error'
  keyword?: string
  currentPage?: number
  items?: { id: string; slug: string; title: string; summary?: string; publishedAt?: string }[]
  total?: number
  blogListError?: Error | null
}) {
  const render = compileBlogIndexRender()
  const items = state.items ?? []
  const component = defineComponent({
    components: {
      NuxtLink: defineComponent({
        props: { to: { type: String, required: true } },
        setup(props, { slots }) {
          return () => h('a', { href: props.to }, slots.default?.())
        },
      }),
      UInput: defineComponent({
        props: { modelValue: { type: String, default: '' } },
        setup(props) {
          return () => h('input', { value: props.modelValue })
        },
      }),
      UButton: defineComponent({
        setup(_props, { slots }) {
          return () => h('button', {}, slots.default?.())
        },
      }),
      UAlert: defineComponent({
        props: { title: { type: String, default: '' } },
        setup(props) {
          return () => h('div', { class: 'u-alert' }, props.title)
        },
      }),
      UPagination: defineComponent({
        setup() {
          return () => h('div', { class: 'u-pagination' })
        },
      }),
    },
    setup() {
      return {
        BLOG_PUBLIC_PAGE_SIZE: 10,
        articleCount: state.total ?? items.length,
        keyword: state.keyword ?? '',
        searchDraft: state.keyword ?? '',
        currentPage: state.currentPage ?? 1,
        status: state.status,
        isLoading: state.status === 'pending',
        blogListError: state.blogListError ?? null,
        items,
        blogListResponse:
          state.total !== undefined ? { data: { items, total: state.total } } : null,
        displayDate: (value: string) => value,
        search: () => undefined,
        resetSearch: () => undefined,
        refreshBlogPosts: () => undefined,
      }
    },
    render,
  })
  return renderToString(createSSRApp(component))
}

/**
 * 验收 ATDD #7：博客列表页在搜索或翻页加载中（status === 'pending'）
 * 必须明确展示 loading 状态，绝不落入 journal-empty 分支闪现「没有找到相关文章」。
 */
describe('博客搜索页加载态（ATDD #7）', () => {
  it('搜索 pending 态展示加载骨架与文案，绝不闪现空态「没有找到相关文章」', async () => {
    const html = await renderBlogIndex({
      status: 'pending',
      keyword: '向量检索',
      items: [],
    })

    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('journal-loading')
    expect(html).toContain('正在搜索相关文章…')
    expect(html).not.toContain('journal-empty')
    expect(html).not.toContain('没有找到相关文章')
  })

  it('翻页 pending 态展示列表加载态并隐藏空态', async () => {
    const html = await renderBlogIndex({
      status: 'pending',
      currentPage: 2,
      items: [],
    })

    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('正在加载文章列表…')
    expect(html).not.toContain('journal-empty')
    expect(html).not.toContain('这一页暂时没有文章')
  })

  it('搜索完成且结果为空时才展示「没有找到相关文章」空态', async () => {
    const html = await renderBlogIndex({
      status: 'success',
      keyword: '不存在的关键词',
      items: [],
    })

    expect(html).toContain('aria-busy="false"')
    expect(html).toContain('journal-empty')
    expect(html).toContain('没有找到相关文章')
    expect(html).not.toContain('journal-loading')
  })

  it('搜索完成有结果或读取失败时分别渲染文章列表与错误提示', async () => {
    const listHtml = await renderBlogIndex({
      status: 'success',
      keyword: '架构',
      items: [
        {
          id: '1',
          slug: 'arch-guide',
          title: '个人站架构笔记',
          summary: '总结前后端演进。',
          publishedAt: '2026-12-01',
        },
      ],
      total: 1,
    })
    expect(listHtml).toContain('个人站架构笔记')
    expect(listHtml).not.toContain('journal-loading')
    expect(listHtml).not.toContain('journal-empty')

    const errorHtml = await renderBlogIndex({
      status: 'error',
      blogListError: new Error('network error'),
      items: [],
    })
    expect(errorHtml).toContain('文章读取失败')
    expect(errorHtml).not.toContain('journal-loading')
    expect(errorHtml).not.toContain('journal-empty')
  })
})
