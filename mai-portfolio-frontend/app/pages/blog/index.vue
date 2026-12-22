<script setup lang="ts">
import { publicFetchTimeoutMs } from '../../api/request'
import { markPublicPage, validList } from '../../utils/site/publicPageSsr'
import { BLOG_PATH, type BlogPage } from '../../api/blogs'
import type { ApiResponse } from '../../api/types'
import {
  BLOG_FIRST_PAGE,
  BLOG_MAX_PAGE_NUMBER,
  BLOG_PUBLIC_PAGE_SIZE,
  BLOG_PUBLIC_CACHE_PREFIX,
  BLOG_VIEW,
} from '../../constants/blogs'
import { getBlogListCanonicalPath, SEO_NOINDEX_FOLLOW } from '#shared/utils/seo'

const route = useRoute()
const router = useRouter()
const keyword = computed(() =>
  typeof route.query.keyword === 'string' ? route.query.keyword.trim().slice(0, 50) : '',
)
const searchDraft = ref(keyword.value)
watch(keyword, (value) => {
  searchDraft.value = value
})
const currentPage = computed({
  get: () => {
    const pageNumber = Number(route.query.page ?? BLOG_FIRST_PAGE)
    return Number.isSafeInteger(pageNumber) &&
      pageNumber >= BLOG_FIRST_PAGE &&
      pageNumber <= BLOG_MAX_PAGE_NUMBER
      ? pageNumber
      : BLOG_FIRST_PAGE
  },
  set: (pageNumber) => {
    void router.replace({
      query: {
        keyword: keyword.value || undefined,
        page: pageNumber === BLOG_FIRST_PAGE ? undefined : String(pageNumber),
      },
    })
  },
})
function search() {
  void router.replace({ query: { keyword: searchDraft.value.trim() || undefined } })
}
function resetSearch() {
  searchDraft.value = ''
  search()
}
// 搜索与翻页复用公开版本接口；查询条件写入 URL，刷新/返回可恢复。
const {
  data: blogListResponse,
  error: blogListError,
  status,
  refresh: refreshBlogPosts,
} = await useFetch<ApiResponse<BlogPage>>(BLOG_PATH, {
  timeout: publicFetchTimeoutMs(),
  retry: 0,
  $fetch: globalThis.$fetch,
  credentials: 'omit',
  key: () =>
    BLOG_PUBLIC_CACHE_PREFIX + 'list:' + JSON.stringify([currentPage.value, keyword.value]),
  query: {
    view: BLOG_VIEW.PUBLIC,
    page: currentPage,
    size: BLOG_PUBLIC_PAGE_SIZE,
    keyword: computed(() => keyword.value || undefined),
  },
})
if (import.meta.server) {
  markPublicPage(
    !Object.keys(route.query).length,
    status.value === 'success',
    validList(blogListResponse.value, blogListError.value),
  )
}
const items = computed(() => blogListResponse.value?.data?.items ?? [])
// 搜索与翻页在途时单独呈现加载态，避免 status === 'pending' 落入空态闪现「没有找到相关文章」。
const isLoading = computed(() => status.value === 'pending')
const articleCount = ref(blogListResponse.value?.data?.total ?? 0)
watch(blogListResponse, (response) => {
  if (response?.data) {
    articleCount.value = response.data.total
  }
})
const displayDate = useBlogDate()
const isSearchPage = computed(() => Boolean(keyword.value))
const totalPages = computed(() =>
  Math.max(1, Math.ceil((blogListResponse.value?.data?.total ?? 0) / BLOG_PUBLIC_PAGE_SIZE)),
)
function pageHref(targetPage: number): string {
  const basePath = getBlogListCanonicalPath(targetPage)
  if (!keyword.value) {
    return basePath
  }
  const params = new URLSearchParams({ keyword: keyword.value })
  if (targetPage > BLOG_FIRST_PAGE) {
    params.set('page', String(targetPage))
  }
  return '/blog?' + params.toString()
}
function blogPageTitle(): string {
  if (isSearchPage.value) {
    return `搜索：${keyword.value} · 博客笔记`
  }
  if (currentPage.value > BLOG_FIRST_PAGE) {
    return `博客笔记 · 第 ${currentPage.value} 页`
  }
  return '博客笔记'
}
// 搜索结果页输出 noindex,follow 且不把 canonical 指回普通列表；普通分页自规范且第一页不带 page=1。
usePortfolioSeo({
  title: blogPageTitle,
  description: () => '技术实践、项目复盘与学习记录',
  canonicalPath: () =>
    isSearchPage.value ? undefined : getBlogListCanonicalPath(currentPage.value),
  robots: () => (isSearchPage.value ? SEO_NOINDEX_FOLLOW : undefined),
  available: () => !blogListError.value && !isSearchPage.value && Boolean(items.value.length),
})
</script>
<template>
  <main
    class="site-container site-page journal-page"
    data-assistant-content
    data-assistant-source-type="page"
    data-assistant-source-title="博客笔记"
  >
    <header class="journal-intro">
      <p class="eyebrow">笔记 / JOURNAL</p>
      <div class="journal-heading">
        <h1>学习中的笔记。</h1>
        <span class="journal-count">{{ articleCount }} 篇文章</span>
      </div>
      <p class="journal-description">记录开发实践、项目里遇到的问题，还有学习过程中的想法。</p>
    </header>
    <div class="journal-toolbar">
      <p>{{ keyword ? '搜索结果' : '全部文章' }}<span> · 最新发布在前</span></p>
      <form role="search" aria-label="搜索博客文章" @submit.prevent="search">
        <UInput
          v-model="searchDraft"
          type="search"
          name="keyword"
          icon="i-lucide-search"
          placeholder="搜索标题或 Slug…"
          aria-label="搜索标题或 Slug"
          :maxlength="50"
          class="journal-search"
        />
        <UButton
          type="submit"
          icon="i-lucide-arrow-right"
          color="neutral"
          variant="ghost"
          aria-label="搜索文章"
        />
      </form>
    </div>
    <section class="journal-results" aria-label="博客文章列表" :aria-busy="isLoading">
      <div v-if="isLoading" class="journal-loading" data-testid="journal-loading">
        <div class="journal-loading-header">
          <progress
            class="journal-loading-spinner"
            :aria-label="keyword ? '正在搜索博客文章' : '正在加载博客文章'"
          />
          <span>{{ keyword ? '正在搜索相关文章…' : '正在加载文章列表…' }}</span>
        </div>
        <div
          v-for="placeholder in 3"
          :key="placeholder"
          class="journal-skeleton"
          aria-hidden="true"
        >
          <div class="journal-skeleton-copy">
            <span class="journal-skeleton-title" />
            <span class="journal-skeleton-line" />
          </div>
          <span class="journal-skeleton-date" />
        </div>
      </div>
      <UAlert
        v-else-if="blogListError"
        title="文章读取失败"
        description="请稍后重试。"
        color="error"
        variant="soft"
        :actions="[{ label: '重试', onClick: () => refreshBlogPosts() }]"
        class="my-8"
      />
      <template v-else-if="items.length">
        <article
          v-for="article in items"
          :key="article.id"
          class="journal-entry"
          data-assistant-source-type="blog"
          :data-assistant-source-title="article.title || undefined"
          :data-assistant-source-slug="article.slug || undefined"
        >
          <div class="journal-entry-copy">
            <h2>
              <NuxtLink
                :to="'/blog/' + encodeURIComponent(article.slug ?? '')"
                class="journal-entry-link"
              >
                {{ article.title }}
              </NuxtLink>
            </h2>
            <p v-if="article.summary">{{ article.summary }}</p>
          </div>
          <div class="journal-entry-meta">
            <time v-if="article.publishedAt" :datetime="article.publishedAt">{{
              displayDate(article.publishedAt)
            }}</time>
            <span v-if="article.viewCount != null" class="journal-entry-views">
              <UIcon name="i-lucide-eye" aria-hidden="true" />
              <span class="sr-only">浏览量</span>{{ article.viewCount }}
            </span>
            <span class="journal-entry-arrow" aria-hidden="true">↗</span>
          </div>
        </article>
      </template>
      <div v-else class="journal-empty">
        <h2>
          {{
            keyword
              ? '没有找到相关文章'
              : currentPage > 1
                ? '这一页暂时没有文章'
                : '还没有公开的文章'
          }}
        </h2>
        <p>
          {{
            keyword
              ? '试试其他标题关键词，或返回全部文章。'
              : currentPage > 1
                ? '返回第一页查看最新文章。'
                : '新的笔记会发布在这里。'
          }}
        </p>
        <UButton
          v-if="keyword || currentPage > 1"
          color="neutral"
          variant="outline"
          @click="resetSearch"
          >查看全部文章</UButton
        >
      </div>
    </section>
    <nav
      v-if="
        !isLoading &&
        !blogListError &&
        blogListResponse?.data &&
        blogListResponse.data.total > BLOG_PUBLIC_PAGE_SIZE
      "
      aria-label="文章分页"
      class="journal-pagination"
    >
      <div class="journal-pagination-links">
        <NuxtLink
          v-if="currentPage > BLOG_FIRST_PAGE"
          :to="pageHref(currentPage - 1)"
          rel="prev"
          class="journal-page-link"
          >上一页</NuxtLink
        >
        <span>第 {{ currentPage }} / {{ totalPages }} 页</span>
        <NuxtLink
          v-if="currentPage < totalPages"
          :to="pageHref(currentPage + 1)"
          rel="next"
          class="journal-page-link"
          >下一页</NuxtLink
        >
      </div>
      <UPagination
        v-model:page="currentPage"
        :total="blogListResponse.data.total"
        :items-per-page="BLOG_PUBLIC_PAGE_SIZE"
        :sibling-count="1"
      />
    </nav>
  </main>
</template>
<style scoped>
.journal-page {
  max-width: calc(72.5rem + var(--site-gutter) * 2);
}
.journal-intro {
  padding-block: 1rem 3.5rem;
}
.journal-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1.5rem;
  margin-top: 1rem;
}
.journal-heading h1 {
  font-family: var(--site-editorial-font);
  font-size: clamp(2.5rem, 5vw, 4.5rem);
  font-weight: 300;
  line-height: 1.3;
  text-wrap: balance;
}
.journal-count {
  flex-shrink: 0;
  border: 1px solid var(--site-line);
  border-radius: 999px;
  padding: 0.5rem 0.85rem;
  font-size: 0.8rem;
  color: var(--site-muted);
}
.journal-description {
  text-wrap: pretty;
  margin-top: 1.75rem;
  max-width: 50ch;
  font-size: 1.125rem;
  line-height: 1.8;
  color: var(--site-muted);
}
.journal-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  border-block: 1px solid var(--site-line);
  padding-block: 0.85rem;
}
.journal-toolbar > p {
  font-size: 0.875rem;
}
.journal-toolbar > p > span {
  color: var(--site-muted);
}
.journal-toolbar form {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}
.journal-search {
  width: 17rem;
}
.journal-results {
  position: relative;
  min-height: 18rem;
}
.journal-loading {
  padding-top: 1.5rem;
}
.journal-loading-header {
  display: inline-flex;
  align-items: center;
  gap: 0.65rem;
  font-size: 0.875rem;
  color: var(--site-muted);
  margin-bottom: 0.75rem;
}
.journal-loading-spinner {
  --spinner-size: 1rem;
  --spinner-thickness: 2px;
  --spinner-duration: 1.2s;
  width: var(--spinner-size);
  height: var(--spinner-size);
  border-radius: 50%;
  appearance: none;
  background: conic-gradient(from 90deg, var(--site-accent) 160deg, transparent 0) var(--site-line);
  animation: journal-spin var(--spinner-duration) linear infinite;
}
@supports (background-clip: border-area) {
  .journal-loading-spinner {
    background-clip: border-area;
    border: var(--spinner-thickness) solid transparent;
    background-origin: border-box;
  }
}
@supports not (background-clip: border-area) {
  .journal-loading-spinner {
    border: 0;
    mask-image: radial-gradient(
      farthest-side,
      transparent calc(100% - var(--spinner-thickness)),
      black calc(100% - var(--spinner-thickness))
    );
  }
}
.journal-loading-spinner::-webkit-progress-bar,
.journal-loading-spinner::-webkit-progress-value,
.journal-loading-spinner::-moz-progress-bar {
  display: none;
  background: none;
}
@media (forced-colors: active) {
  .journal-loading-spinner {
    forced-color-adjust: none;
    background: conic-gradient(from 90deg, CanvasText 160deg, transparent 0) Canvas;
  }
}
.journal-skeleton {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 3rem;
  padding: 2.25rem 0;
  border-bottom: 1px solid var(--site-line);
}
.journal-skeleton-copy {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  max-width: 48rem;
}
.journal-skeleton-title,
.journal-skeleton-line,
.journal-skeleton-date {
  display: block;
  border-radius: 0.375rem;
  background: var(--site-bg-muted);
  animation: journal-pulse 1.6s ease-in-out infinite;
}
.journal-skeleton-title {
  height: 1.75rem;
  width: min(62%, 24rem);
}
.journal-skeleton-line {
  height: 1rem;
  width: min(88%, 38rem);
}
.journal-skeleton-date {
  height: 0.9rem;
  width: 5.5rem;
  margin-top: 0.45rem;
}
@keyframes journal-spin {
  to {
    rotate: 1turn;
  }
}
@keyframes journal-pulse {
  50% {
    opacity: 0.45;
  }
}
.journal-entry {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 3rem;
  padding: 2.25rem 0;
  border-bottom: 1px solid var(--site-line);
  transition: background-color 180ms ease;
}
.journal-entry-copy {
  max-width: 48rem;
  transition: transform 180ms ease;
}
.journal-entry h2 {
  font-family: var(--site-editorial-font);
  font-size: clamp(1.5rem, 2.3vw, 2rem);
  line-height: 1.45;
  font-weight: 400;
  overflow-wrap: anywhere;
}
.journal-entry-link {
  color: inherit;
  text-decoration: none;
  transition: color 180ms ease;
}
.journal-entry-copy > p {
  margin-top: 0.85rem;
  font-size: 1rem;
  line-height: 1.85;
  color: var(--site-muted);
  overflow-wrap: anywhere;
}
.journal-entry-meta {
  display: flex;
  align-items: center;
  gap: 1.5rem;
  padding-top: 0.45rem;
  color: var(--site-muted);
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.journal-entry-views {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
}
.journal-entry-arrow {
  transition: transform 180ms ease;
}
.journal-entry-link:hover,
.journal-entry-link:focus-visible {
  color: var(--site-accent);
}
.journal-entry-link:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 4px;
  border-radius: 0.25rem;
}
.journal-entry:has(.journal-entry-link:hover, .journal-entry-link:focus-visible)
  .journal-entry-arrow {
  transform: translate(0.15rem, -0.15rem);
}
.journal-empty {
  padding-block: 4rem;
  text-align: center;
}
.journal-empty h2 {
  font-size: 1.25rem;
}
.journal-empty p {
  margin-block: 0.75rem 1.5rem;
  color: var(--site-muted);
}
.journal-pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-top: 2rem;
  font-size: 0.875rem;
  color: var(--site-muted);
}
.journal-pagination-links {
  display: inline-flex;
  align-items: center;
  gap: 1rem;
}
.journal-page-link {
  color: var(--site-accent);
  text-decoration: none;
}
.journal-page-link:hover,
.journal-page-link:focus-visible {
  text-decoration: underline;
}
@media (max-width: 600px) {
  .journal-intro {
    padding-block: 0.5rem 2.25rem;
  }
  .journal-heading {
    align-items: flex-start;
    flex-direction: column;
    gap: 1rem;
  }
  .journal-description {
    text-wrap: pretty;
    font-size: 1rem;
    margin-top: 1.25rem;
  }
  .journal-toolbar form {
    width: 100%;
  }
  .journal-search {
    min-width: 0;
    flex: 1;
    width: auto;
  }
  .journal-entry,
  .journal-skeleton {
    grid-template-columns: 1fr;
    gap: 1rem;
    padding-block: 1.75rem;
  }
  .journal-entry-copy > p {
    font-size: 0.9375rem;
  }
  .journal-entry-meta {
    justify-content: space-between;
    padding: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .journal-loading-spinner {
    --spinner-duration: 6s;
  }
  .journal-skeleton-title,
  .journal-skeleton-line,
  .journal-skeleton-date {
    animation: none;
  }
  .journal-entry,
  .journal-entry-copy,
  .journal-entry-link,
  .journal-entry-arrow {
    transition: none;
  }
  .journal-entry:has(.journal-entry-link:hover, .journal-entry-link:focus-visible)
    .journal-entry-arrow {
    transform: none;
  }
}
</style>
