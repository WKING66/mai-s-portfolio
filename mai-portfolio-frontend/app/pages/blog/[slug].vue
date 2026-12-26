<script setup lang="ts">
import { markPublicPage, validArticle, validProfile } from '../../utils/site/publicPageSsr'
import {
  publicBlogCacheKey,
  reportBlogView,
  toPublicBlogVisibilityError,
  useBlogApi,
  usePublicBlogArticle,
} from '../../api/blogs'
import { useSiteProfile } from '../../api/profile'
import BlogArticle from '../../components/blog/BlogArticle.vue'
import {
  computeReadingProgress,
  estimateReadingMinutes,
  shouldUseJsReadingProgress,
} from '../../utils/blog/readingProgress'
import {
  createBlogArticleStructuredData,
  extractPlainTextExcerpt,
  getBlogArticleCanonicalPath,
} from '#shared/utils/seo'

const route = useRoute()
const articleSlug = computed(() => String(route.params.slug))
// 1. SSR 首次水合复用公开投影；客户端再次进入文章页时复核公开可见性，已下架文章立即走 404/403。
const [articleRequest, profileRequest] = await Promise.all([
  usePublicBlogArticle(articleSlug),
  useSiteProfile(),
])
const { data: blogResponse, error: blogError, status, refresh: refreshBlogPost } = articleRequest
if (import.meta.server) {
  markPublicPage(
    status.value === 'success',
    validArticle(blogResponse.value, blogError.value, articleSlug.value),
    validProfile(profileRequest.data.value, profileRequest.error.value),
  )
}
const siteProfile = computed(() =>
  profileRequest.data.value?.code === 'OK' ? profileRequest.data.value.data : null,
)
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
// Nuxt 换键时可临时携带上一键数据；只渲染本路由完成可见性复核后的正文。
const blogPost = computed(() => {
  const post = blogResponse.value?.data
  return status.value === 'success' && post?.slug === articleSlug.value ? post : undefined
})
const viewCount = computed(() => blogResponse.value?.data?.viewCount)
if (import.meta.client) {
  const activeArticle = computed(() => (blogError.value ? null : blogPost.value))
  let reportedVisit: { slug: string } | undefined
  onScopeDispose(() => {
    reportedVisit = undefined
  })

  function applyViewCount(visit: { slug: string }, count: unknown) {
    const { slug } = visit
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
  }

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
      applyViewCount(visit, count)
    },
    { immediate: true },
  )
}
const feedback = useFeedback()
const blogApi = useBlogApi()
const includeResources = ref(false)
const isDownloading = ref(false)
useReadErrorFeedback(() => blogError.value, '文章读取失败，请重试。', refreshBlogPost)
const articleDescription = computed(() => {
  const post = blogPost.value
  if (!post) {
    return ''
  }
  const explicitSummary = post.summary?.trim()
  return explicitSummary || extractPlainTextExcerpt(post.content)
})
const articleAuthorName = computed(() => siteProfile.value?.displayName?.trim() || undefined)
const isPublishedArticle = computed(
  () => Boolean(blogPost.value && blogPost.value.status === 'PUBLISHED') && !blogError.value,
)
const readingMinutes = computed(() =>
  blogPost.value?.content ? estimateReadingMinutes(blogPost.value.content) : null,
)
// 顶部 2px 阅读进度条状态；支持原生 scroll-timeline 且非减少动态效果时交由 CSS 驱动，仅在需要兜底时挂载 JS 监听。
const readingMain = useTemplateRef<HTMLElement>('readingMain')
const hasArticleToc = ref(false)
const readingProgress = ref(0)
const useJsReadingProgress = ref(false)
function onArticleToc(items: readonly unknown[]) {
  hasArticleToc.value = items.length > 0
}
watch([articleSlug, () => blogPost.value?.contentId], () => {
  hasArticleToc.value = false
})
const readingProgressStyle = computed(() =>
  useJsReadingProgress.value ? { transform: `scaleX(${readingProgress.value})` } : undefined,
)
if (import.meta.client) {
  let progressFrameId = 0
  let progressResizeObserver: ResizeObserver | undefined
  let motionQuery: MediaQueryList | undefined
  const syncReadingProgress = () => {
    progressFrameId = 0
    if (!blogPost.value || blogError.value) {
      readingProgress.value = 0
      return
    }
    const root = document.documentElement
    readingProgress.value = computeReadingProgress(
      window.scrollY,
      root.scrollHeight,
      window.innerHeight,
    )
  }
  const scheduleReadingProgress = () => {
    if (useJsReadingProgress.value && !progressFrameId) {
      progressFrameId = requestAnimationFrame(syncReadingProgress)
    }
  }
  const stopJsProgressTracking = () => {
    useJsReadingProgress.value = false
    cancelAnimationFrame(progressFrameId)
    progressFrameId = 0
    progressResizeObserver?.disconnect()
    progressResizeObserver = undefined
    window.removeEventListener('scroll', scheduleReadingProgress)
    window.removeEventListener('resize', scheduleReadingProgress)
  }
  const startJsProgressTracking = () => {
    if (useJsReadingProgress.value) {
      return
    }
    useJsReadingProgress.value = true
    window.addEventListener('scroll', scheduleReadingProgress, { passive: true })
    window.addEventListener('resize', scheduleReadingProgress, { passive: true })
    if (typeof ResizeObserver !== 'undefined' && readingMain.value) {
      progressResizeObserver = new ResizeObserver(scheduleReadingProgress)
      progressResizeObserver.observe(readingMain.value)
    }
    scheduleReadingProgress()
  }
  const syncProgressMode = () => {
    const supportsTimeline =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('animation-timeline', 'scroll()')
    const reducedMotion = Boolean(motionQuery?.matches)
    if (shouldUseJsReadingProgress(supportsTimeline, reducedMotion)) {
      startJsProgressTracking()
    } else {
      stopJsProgressTracking()
    }
  }
  onMounted(() => {
    if (typeof window.matchMedia === 'function') {
      motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
      motionQuery.addEventListener('change', syncProgressMode)
    }
    syncProgressMode()
  })
  watch(
    [articleSlug, () => blogPost.value?.contentId],
    () => {
      readingProgress.value = 0
      if (useJsReadingProgress.value) {
        nextTick(scheduleReadingProgress)
      }
    },
    { flush: 'post' },
  )
  onBeforeUnmount(() => {
    motionQuery?.removeEventListener('change', syncProgressMode)
    stopJsProgressTracking()
  })
}
const { siteOrigin } = usePortfolioSeo({
  title: () => blogPost.value?.title ?? '博客',
  description: () => articleDescription.value,
  canonicalPath: () => getBlogArticleCanonicalPath(blogPost.value?.slug || articleSlug.value),
  available: () => isPublishedArticle.value,
  ogType: 'article',
  twitterCard: 'summary',
})
useHead(() => {
  const structuredData = createBlogArticleStructuredData(
    siteOrigin,
    isPublishedArticle.value ? (blogPost.value ?? null) : null,
    {
      authorName: articleAuthorName.value,
      description: articleDescription.value,
    },
  )
  return {
    script: structuredData
      ? [
          {
            key: 'portfolio-blog-article',
            type: 'application/ld+json',
            textContent: JSON.stringify(structuredData),
          },
        ]
      : [],
  }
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
  <div class="blog-editorial-canvas">
    <div
      v-if="blogPost && !blogError"
      class="blog-reading-meter"
      :class="{ 'is-mobile-toc-active': hasArticleToc }"
      aria-hidden="true"
      :style="readingProgressStyle"
    />
    <main
      ref="readingMain"
      class="site-container site-page blog-reading-page blog-editorial-page"
      data-assistant-content
      data-assistant-source-type="blog"
      :data-assistant-source-title="blogPost?.title || undefined"
      :data-assistant-source-slug="blogPost?.slug || articleSlug || undefined"
    >
      <nav class="article-breadcrumb" aria-label="面包屑导航">
        <ol>
          <li><NuxtLink to="/">首页</NuxtLink></li>
          <li aria-hidden="true">/</li>
          <li><NuxtLink to="/blog">技术笔记</NuxtLink></li>
          <template v-if="blogPost?.title">
            <li aria-hidden="true">/</li>
            <li aria-current="page" class="article-breadcrumb-current">{{ blogPost.title }}</li>
          </template>
        </ol>
      </nav>
      <BlogArticle
        v-if="blogPost && !blogError"
        :key="blogPost.contentId"
        :title="blogPost.title ?? ''"
        :summary="blogPost.summary"
        :author-name="articleAuthorName"
        :published-at="blogPost.publishedAt"
        :reading-minutes="readingMinutes"
        :view-count="viewCount"
        :updated-at="blogPost.updatedAt"
        :public-version-key="'public:' + blogPost.contentId"
        :markdown="blogPost.content"
        :resources="blogPost.resources"
        @share="copyArticleLink"
        @toc="onArticleToc"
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
          <span class="text-xs text-muted"
            >需要登录。单独下载正文时，资源链接仍由网站校验访问权限。</span
          >
        </div>
      </BlogArticle>
    </main>
  </div>
</template>

<style scoped>
.blog-editorial-canvas {
  background: linear-gradient(
    160deg,
    color-mix(in srgb, var(--site-cite) 4%, var(--site-bg)),
    var(--site-bg) 65%
  );
}
.blog-reading-meter {
  position: fixed;
  inset: 0 var(--site-assistant-offset, 0px) auto 0;
  height: 2px;
  z-index: 60;
  background: var(--site-accent);
  transform-origin: left center;
  pointer-events: none;
  transition: right 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
:global(:root[data-assistant-resizing='true']) .blog-reading-meter {
  transition: none;
}
/* 策略 3A：移动端/窄屏（<= 1199px）启用移动目录条时隐藏顶沿 2px 线性进度条，仅保留目录圆形进度环，消除双进度条。 */
@media (max-width: 1199px) {
  .blog-reading-meter.is-mobile-toc-active {
    display: none;
  }
}
@media (prefers-reduced-motion: no-preference) {
  @supports (animation-timeline: scroll()) {
    @keyframes blog-reading-progress {
      from {
        transform: scaleX(0);
      }
      to {
        transform: scaleX(1);
      }
    }
    .blog-reading-meter {
      animation: blog-reading-progress auto linear;
      animation-timeline: scroll(root block);
    }
  }
}
.blog-editorial-page {
  max-width: calc(68.75rem + var(--site-gutter) * 2);
}
.article-breadcrumb ol {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  color: var(--site-muted);
  font-size: 0.875rem;
}
.article-breadcrumb a {
  color: inherit;
  text-decoration: none;
}
.article-breadcrumb a:hover,
.article-breadcrumb a:focus-visible {
  color: var(--site-text);
}
.article-breadcrumb-current {
  color: var(--site-text);
  overflow-wrap: anywhere;
}
@media (max-width: 600px) {
  .blog-editorial-page {
    --blog-reading-start-gap: 0.25rem;
  }
}
</style>
