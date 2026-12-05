import {
  getCurrentScope,
  onScopeDispose,
  shallowRef,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue'
import type { Blog, BlogCard, BlogPage } from '../api/blogs'
import type { ApiResponse } from '../api/types'
import { BLOG_VIEW } from '../constants/blogs'
import { createCitationTitleMap, readCitationTitle } from '../utils/site/assistantCitations'

const PUBLIC_BLOG_API_PATH = '/api/v1/blogs'
const PUBLIC_BLOG_CATALOG_SIZE = 50
const DEFAULT_ARTICLE_LOOKUP_CONCURRENCY = 3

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

/** 来源标题解析配置，支持按抽屉打开状态懒加载及单篇补查并发上限。 */
export interface UseAssistantCitationsOptions {
  initialTitles?: Readonly<Record<string, string>>
  active?: MaybeRefOrGetter<boolean>
  maxConcurrency?: number
  deps?: AssistantCitationResolverDeps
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
 * 聊天来源标题缓存与按需补全。
 * 抽屉未打开时仅使用已有初始缓存、不发起详情拉取；
 * 打开后再用单次公开列表预热，并对列表外缺失标题按有界并发补查；
 * 404/403 仅记录为不可访问并保留历史来源，不清理 sources 也不向界面抛错。
 */
export function useAssistantCitations(options: UseAssistantCitationsOptions = {}) {
  const deps = options.deps ?? defaultDeps()
  const maxConcurrency = Math.max(
    1,
    Math.floor(options.maxConcurrency ?? DEFAULT_ARTICLE_LOOKUP_CONCURRENCY),
  )
  const titles = shallowRef<Record<string, string>>(createCitationTitleMap(options.initialTitles))
  const unavailable = new Set<string>()
  const inFlightArticles = new Map<string, Promise<void>>()
  const articleQueue: string[] = []
  const queuedArticles = new Map<string, { promise: Promise<void>; settle: () => void }>()
  const controller = new AbortController()
  let trackedSlugs: string[] = []
  let catalogLoaded = false
  let catalogRequest: Promise<void> | null = null
  let activeWorkers = 0
  let disposed = false

  function isActive(): boolean {
    return options.active === undefined ? true : Boolean(toValue(options.active))
  }

  function clearArticleQueue() {
    articleQueue.length = 0
    for (const entry of queuedArticles.values()) {
      entry.settle()
    }
    queuedArticles.clear()
  }

  function recordCards(items: readonly Pick<BlogCard, 'slug' | 'title'>[]) {
    let next: Record<string, string> | null = null
    for (const item of items) {
      const slug = item.slug?.trim()
      const title = item.title?.trim()
      if (!slug || !title || readCitationTitle(titles.value, slug) === title) {
        continue
      }
      if (!next) {
        next = createCitationTitleMap(titles.value)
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
        const next = createCitationTitleMap(titles.value)
        next[slug] = result.title
        titles.value = next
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

  function drainArticleQueue() {
    while (!disposed && isActive() && activeWorkers < maxConcurrency && articleQueue.length > 0) {
      activeWorkers++
      void (async () => {
        try {
          while (!disposed && isActive() && articleQueue.length > 0) {
            const slug = articleQueue.shift()
            if (!slug) {
              continue
            }
            const queued = queuedArticles.get(slug)
            queuedArticles.delete(slug)
            try {
              if (!readCitationTitle(titles.value, slug) && !unavailable.has(slug)) {
                await loadArticle(slug)
              }
            } finally {
              queued?.settle()
            }
          }
        } finally {
          activeWorkers--
          if (!disposed && isActive() && articleQueue.length > 0) {
            drainArticleQueue()
          }
        }
      })()
    }
  }

  function enqueueArticle(slug: string): Promise<void> {
    const running = inFlightArticles.get(slug)
    if (running) {
      return running
    }
    const queued = queuedArticles.get(slug)
    if (queued) {
      return queued.promise
    }
    let settle!: () => void
    const promise = new Promise<void>((resolve) => {
      settle = resolve
    })
    queuedArticles.set(slug, { promise, settle })
    articleQueue.push(slug)
    drainArticleQueue()
    return promise
  }

  async function ensureTitles(slugs: readonly string[]) {
    if (disposed) {
      return
    }
    const unique = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))]
    trackedSlugs = unique
    if (!unique.length || !isActive()) {
      return
    }
    const pending = unique.filter(
      (slug) => !readCitationTitle(titles.value, slug) && !unavailable.has(slug),
    )
    if (!pending.length) {
      return
    }
    await loadCatalog()
    if (disposed || !isActive()) {
      return
    }
    const stillMissing = pending.filter(
      (slug) => !readCitationTitle(titles.value, slug) && !unavailable.has(slug),
    )
    if (!stillMissing.length) {
      return
    }
    await Promise.all(stillMissing.map((slug) => enqueueArticle(slug)))
  }

  if (options.active !== undefined) {
    watch(
      () => Boolean(toValue(options.active)),
      (activeNow) => {
        if (disposed) {
          return
        }
        if (activeNow) {
          if (trackedSlugs.length) {
            void ensureTitles(trackedSlugs)
          }
        } else {
          clearArticleQueue()
        }
      },
    )
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      clearArticleQueue()
      controller.abort()
    })
  }

  return {
    titles,
    ensureTitles,
  }
}
