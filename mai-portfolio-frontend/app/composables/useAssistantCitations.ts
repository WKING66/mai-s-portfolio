import { getCurrentScope, onScopeDispose, ref } from 'vue'
import type { Blog, BlogCard, BlogPage } from '../api/blogs'
import type { ApiResponse } from '../api/types'
import { BLOG_VIEW } from '../constants/blogs'

const PUBLIC_BLOG_API_PATH = '/api/v1/blogs'
const PUBLIC_BLOG_CATALOG_SIZE = 50

/** 单篇公开文章标题查询结果；404/403 视作已撤回或不可访问，避免重复请求。 */
export type CitationArticleLookupResult =
  { status: 'ok'; title: string } | { status: 'unavailable' } | { status: 'error' }

/** 来源标题解析的外部数据源接口，便于生产请求与单元测试共用同一缓存状态机。 */
export interface AssistantCitationResolverDeps {
  fetchPublicPage: (
    signal: AbortSignal,
  ) => Promise<{ items: readonly Pick<BlogCard, 'slug' | 'title'>[]; total: number } | null>
  fetchPublicArticle: (slug: string, signal: AbortSignal) => Promise<CitationArticleLookupResult>
}

function defaultDeps(): AssistantCitationResolverDeps {
  return {
    async fetchPublicPage(signal) {
      try {
        const query = new URLSearchParams({
          view: BLOG_VIEW.PUBLIC,
          page: '1',
          size: String(PUBLIC_BLOG_CATALOG_SIZE),
        })
        const response = await fetch(`${PUBLIC_BLOG_API_PATH}?${query.toString()}`, {
          credentials: 'same-origin',
          signal,
        })
        if (!response.ok) {
          return null
        }
        const envelope = (await response.json()) as ApiResponse<BlogPage>
        if (envelope.code !== 'OK' || !envelope.data || !Array.isArray(envelope.data.items)) {
          return null
        }
        return {
          items: envelope.data.items,
          total: envelope.data.total,
        }
      } catch {
        return null
      }
    },

    async fetchPublicArticle(slug, signal) {
      try {
        const response = await fetch(
          `${PUBLIC_BLOG_API_PATH}/by-slug/${encodeURIComponent(slug)}`,
          {
            credentials: 'same-origin',
            signal,
          },
        )
        if (response.status === 404 || response.status === 403) {
          return { status: 'unavailable' }
        }
        if (!response.ok) {
          return { status: 'error' }
        }
        const envelope = (await response.json()) as ApiResponse<Blog>
        const title = envelope.code === 'OK' ? envelope.data?.title?.trim() : ''
        if (!title) {
          return { status: 'error' }
        }
        return { status: 'ok', title }
      } catch {
        return { status: 'error' }
      }
    },
  }
}

/**
 * 聊天来源标题缓存与异步补全。
 * 优先复用意图页已有标题与单次公开列表预热，未命中时再按 slug 补查；
 * 404/403 仅记录为不可访问并保留历史来源，不清理 sources 也不向界面抛错。
 */
export function useAssistantCitations(
  initialTitles: Readonly<Record<string, string>> = {},
  deps: AssistantCitationResolverDeps = defaultDeps(),
) {
  const titles = ref<Record<string, string>>({ ...initialTitles })
  const unavailable = new Set<string>()
  const inFlightArticles = new Map<string, Promise<void>>()
  const controller = new AbortController()
  let catalogLoaded = false
  let catalogRequest: Promise<void> | null = null
  let disposed = false

  function recordCards(items: readonly Pick<BlogCard, 'slug' | 'title'>[]) {
    let next: Record<string, string> | null = null
    for (const item of items) {
      const slug = item.slug?.trim()
      const title = item.title?.trim()
      if (!slug || !title || titles.value[slug] === title) {
        continue
      }
      if (!next) {
        next = { ...titles.value }
      }
      next[slug] = title
      unavailable.delete(slug)
    }
    if (next) {
      titles.value = next
    }
  }

  function loadCatalog(): Promise<void> {
    if (catalogLoaded) {
      return Promise.resolve()
    }
    if (catalogRequest) {
      return catalogRequest
    }
    catalogRequest = (async () => {
      const page = await deps.fetchPublicPage(controller.signal)
      if (disposed) {
        return
      }
      if (page) {
        recordCards(page.items)
        catalogLoaded = true
      }
    })().finally(() => {
      catalogRequest = null
    })
    return catalogRequest
  }

  function loadArticle(slug: string): Promise<void> {
    const existing = inFlightArticles.get(slug)
    if (existing) {
      return existing
    }
    const task = (async () => {
      const result = await deps.fetchPublicArticle(slug, controller.signal)
      if (disposed) {
        return
      }
      if (result.status === 'ok') {
        titles.value = { ...titles.value, [slug]: result.title }
        unavailable.delete(slug)
      } else if (result.status === 'unavailable') {
        unavailable.add(slug)
      }
    })().finally(() => {
      inFlightArticles.delete(slug)
    })
    inFlightArticles.set(slug, task)
    return task
  }

  async function ensureTitles(slugs: readonly string[]) {
    if (disposed) {
      return
    }
    const pending = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))].filter(
      (slug) => !titles.value[slug] && !unavailable.has(slug),
    )
    if (!pending.length) {
      return
    }
    await loadCatalog()
    if (disposed) {
      return
    }
    const stillMissing = pending.filter((slug) => !titles.value[slug] && !unavailable.has(slug))
    if (!stillMissing.length) {
      return
    }
    await Promise.all(stillMissing.map((slug) => loadArticle(slug)))
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      controller.abort()
    })
  }

  return {
    titles,
    ensureTitles,
  }
}
