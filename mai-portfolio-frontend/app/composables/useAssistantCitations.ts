import {
  getCurrentScope,
  onScopeDispose,
  shallowRef,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue'
import { BLOG_META_BATCH_SIZE, fetchPublicBlogMeta, type BlogMeta } from '../api/blogMeta'
import { blogSlugIssue } from '../utils/blog/slug'
import { createCitationTitleMap, readCitationTitle } from '../utils/site/assistantCitations'

const DEFAULT_LOOKUP_CONCURRENCY = 3
type CitationMeta = Pick<BlogMeta, 'slug' | 'title'>

export interface AssistantCitationResolverDeps {
  fetchPublicMeta: (
    signal: AbortSignal,
    slugs?: readonly string[],
  ) => Promise<readonly CitationMeta[] | null>
}

const defaultDeps: AssistantCitationResolverDeps = { fetchPublicMeta: fetchPublicBlogMeta }

export interface UseAssistantCitationsOptions {
  initialTitles?: Readonly<Record<string, string>>
  active?: MaybeRefOrGetter<boolean>
  maxConcurrency?: number
  deps?: AssistantCitationResolverDeps
}

/** 抽屉打开时预热公开标题，并按有界并发补查目录之外的来源。 */
export function useAssistantCitations(options: UseAssistantCitationsOptions = {}) {
  const deps = options.deps ?? defaultDeps
  const maxConcurrency = Math.max(
    1,
    Math.floor(options.maxConcurrency ?? DEFAULT_LOOKUP_CONCURRENCY),
  )
  const titles = shallowRef<Record<string, string>>(createCitationTitleMap(options.initialTitles))
  const unavailable = new Set<string>()
  // 排队和查询中的同一 slug 共用一个 Promise，避免重叠批次重复查询。
  const pending = new Map<string, { promise: Promise<void>; settle: () => void }>()
  const queue: string[] = []
  const controller = new AbortController()
  let trackedSlugs: string[] = []
  let catalogLoaded = false
  let catalogRequest: Promise<void> | null = null
  let activeWorkers = 0

  function isActive(): boolean {
    return options.active === undefined || Boolean(toValue(options.active))
  }

  function isMissing(slug: string): boolean {
    return !readCitationTitle(titles.value, slug) && !unavailable.has(slug)
  }

  function settleSlugs(slugs: readonly string[]) {
    for (const slug of slugs) {
      pending.get(slug)?.settle()
      pending.delete(slug)
    }
  }

  function recordTitles(items: readonly CitationMeta[]) {
    const next = createCitationTitleMap(titles.value)
    let changed = false
    for (const item of items) {
      const slug = item.slug?.trim()
      const title = item.title?.trim()
      if (slug && title && next[slug] !== title) {
        next[slug] = title
        unavailable.delete(slug)
        changed = true
      }
    }
    if (changed) {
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
      const items = await deps.fetchPublicMeta(controller.signal)
      if (items && !controller.signal.aborted) {
        recordTitles(items)
        catalogLoaded = true
      }
    })().finally(() => {
      catalogRequest = null
    })
    return catalogRequest
  }

  async function loadBatch(slugs: readonly string[]) {
    const items = await deps.fetchPublicMeta(controller.signal, slugs)
    if (!items || controller.signal.aborted) {
      return
    }
    recordTitles(items)
    const returnedSlugs = new Set(items.map((item) => item.slug))
    for (const slug of slugs) {
      if (!returnedSlugs.has(slug) && isMissing(slug)) {
        unavailable.add(slug)
      }
    }
  }

  function drainQueue() {
    while (
      queue.length &&
      activeWorkers < maxConcurrency &&
      isActive() &&
      !controller.signal.aborted
    ) {
      const batch = queue.splice(0, BLOG_META_BATCH_SIZE)
      activeWorkers++
      void loadBatch(batch).finally(() => {
        activeWorkers--
        settleSlugs(batch)
        drainQueue()
      })
    }
  }

  function enqueueSlug(slug: string): Promise<void> {
    const existing = pending.get(slug)
    if (existing) {
      return existing.promise
    }
    let settle!: () => void
    const promise = new Promise<void>((resolve) => {
      settle = resolve
    })
    pending.set(slug, { promise, settle })
    queue.push(slug)
    return promise
  }

  async function ensureTitles(slugs: readonly string[]) {
    if (controller.signal.aborted) {
      return
    }
    // 失效的历史标识仍可降级展示，且不会让服务端拒绝同批的有效标识。
    const unique = [...new Set(slugs.map((slug) => slug.trim()))].filter(
      (slug) => slug && !blogSlugIssue(slug),
    )
    trackedSlugs = unique
    if (!isActive() || !unique.some(isMissing)) {
      return
    }
    await loadCatalog()
    if (controller.signal.aborted || !isActive()) {
      return
    }
    const tasks = unique.filter(isMissing).map(enqueueSlug)
    drainQueue()
    await Promise.all(tasks)
  }

  if (options.active !== undefined) {
    watch(
      isActive,
      (activeNow) => {
        if (activeNow) {
          void loadCatalog()
          void ensureTitles(trackedSlugs)
        } else {
          settleSlugs(queue.splice(0))
        }
      },
      { immediate: true },
    )
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      controller.abort()
      settleSlugs(queue.splice(0))
    })
  }

  return { titles, ensureTitles }
}
