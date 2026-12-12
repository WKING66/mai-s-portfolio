<script setup lang="ts">
import {
  publicBlogCacheKey,
  reportBlogView,
  toPublicBlogVisibilityError,
  useBlogApi,
  usePublicBlogArticle,
} from '../../api/blogs'
import { useAssetUrlRefresh } from '../../composables/useAssetUrlRefresh'
import BlogArticle from '../../components/blog/BlogArticle.vue'

const route = useRoute()
const articleSlug = computed(() => String(route.params.slug))
// 1. SSR 首次水合复用公开投影；客户端再次进入文章页时复核公开可见性，已下架文章立即走 404/403。
const {
  data: blogResponse,
  error: blogError,
  refresh: refreshBlogPost,
} = await usePublicBlogArticle(articleSlug)
const initialVisibilityError = toPublicBlogVisibilityError(blogError.value)
if (initialVisibilityError) {
  clearNuxtData(publicBlogCacheKey(articleSlug.value))
  throw createError(initialVisibilityError)
}
watch(blogError, (currentError) => {
  const visibilityError = toPublicBlogVisibilityError(currentError)
  if (visibilityError) {
    clearNuxtData(publicBlogCacheKey(articleSlug.value))
    showError(createError(visibilityError))
  }
})
const blogPost = computed(() => blogResponse.value?.data)
const viewCount = computed(() => blogResponse.value?.data?.viewCount)
if (import.meta.client) {
  const activeArticle = computed(() => blogError.value ? null : blogPost.value)
  let reportedVisit: { slug: string } | undefined
  onScopeDispose(() => {
    reportedVisit = undefined
  })
  watch(
    [articleSlug, () => activeArticle.value?.slug],
    async ([slug, loadedSlug], [previousSlug]) => {
      if (slug !== previousSlug) {
        reportedVisit = undefined
      }
      if (loadedSlug !== slug || reportedVisit?.slug === slug) {
        return
      }
      const visit = { slug }
      reportedVisit = visit
      const count = await reportBlogView(slug).catch(() => null)
      const currentArticle = activeArticle.value
      if (
        typeof count === 'number' &&
        reportedVisit === visit &&
        articleSlug.value === slug &&
        currentArticle?.slug === slug
      ) {
        currentArticle.viewCount = count
        triggerRef(blogResponse)
      }
    },
    { immediate: true },
  )
}
const feedback = useFeedback()
const blogApi = useBlogApi()
const includeResources = ref(false)
const isDownloading = ref(false)
useReadErrorFeedback(() => blogError.value, '文章读取失败，请重试。', refreshBlogPost)
// 2. 复用资源地址续签调度和统一阅读器，不在页面重新解析 Markdown。
useAssetUrlRefresh(() => blogResponse.value, refreshBlogPost)
usePortfolioSeo({
  title: () => blogPost.value?.title ?? '博客',
  description: () => blogPost.value?.summary ?? '',
  canonicalPath: () => '/blog/' + articleSlug.value,
  available: () => Boolean(blogPost.value) && !blogError.value,
})
async function copyArticleLink() {
  try {
    await navigator.clipboard.writeText(
      new URL('/blog/' + encodeURIComponent(articleSlug.value), location.origin).href,
    )
    feedback.success('文章链接已复制。')
  } catch {
    feedback.error('链接复制失败，请从地址栏复制。')
  }
}
// 3. 下载操作互斥；是否允许正式导出仍由后端独立校验。
async function downloadBlogPost() {
  // 复用管理端同一下载入口，后端另行检查公开状态和访客下载许可。
  if (!blogPost.value || isDownloading.value) {
    return
  }
  isDownloading.value = true
  try {
    await blogApi.download(blogPost.value.id, includeResources.value)
  } catch (cause) {
    feedback.error(cause)
  } finally {
    isDownloading.value = false
  }
}
</script>
<template>
  <main
    class="site-container site-page blog-reading-page blog-editorial-page"
    data-assistant-content
    data-assistant-source-type="blog"
    :data-assistant-source-title="blogPost?.title || undefined"
    :data-assistant-source-slug="blogPost?.slug || articleSlug || undefined"
  >
    <NuxtLink to="/blog" class="article-back text-accent">← 博客笔记</NuxtLink>
    <BlogArticle
      v-if="blogPost && !blogError"
      :key="blogPost.contentId"
      :title="blogPost.title ?? ''"
      :summary="blogPost.summary"
      :published-at="blogPost.publishedAt"
      :view-count="viewCount"
      :updated-at="blogPost.updatedAt"
      :cache-key="'public:' + blogPost.contentId"
      :markdown="blogPost.content"
      :resources="blogPost.resources"
      @share="copyArticleLink"
    >
      <div
        v-if="blogPost.allowDownload"
        class="mt-8 flex flex-wrap items-center gap-4 border-t border-line pt-6"
      >
        <UCheckbox
          v-if="blogPost.resources.length"
          :id="'blog-export-resources-' + blogPost.id"
          v-model="includeResources"
          label="包含图片、附件（ZIP）"
        />
        <UButton :loading="isDownloading" icon="i-lucide-download" @click="downloadBlogPost">{{
          includeResources && blogPost.resources.length ? '下载正文与资源' : '下载 Markdown 正文'
        }}</UButton>
        <span class="text-xs text-muted">需要登录。仅正文中的资源链接有有效期。</span>
      </div>
    </BlogArticle>
  </main>
</template>

<style scoped>
.blog-editorial-page {
  max-width: calc(72.5rem + var(--site-gutter) * 2);
}
.article-back {
  display: block;
  color: var(--site-muted);
  font-size: 0.875rem;
  text-decoration: none;
}
.article-back:hover {
  color: var(--site-text);
}
@media (max-width: 600px) {
  .blog-editorial-page {
    --blog-reading-start-gap: 0.25rem;
  }
}
</style>
