<script setup lang="ts">
import type { DocumentResource } from '../../api/blogs'
import type { TocLink } from 'comark/plugins/toc'
import BlogArticleIntro from './BlogArticleIntro.vue'
import BlogRenderer from './BlogRenderer.vue'
withDefaults(
  defineProps<{
    title: string
    summary?: string | null
    authorName?: string | null
    publishedAt?: string | null
    readingMinutes?: number | null
    viewCount?: number | null
    updatedAt?: string | null
    markdown: string
    resources?: DocumentResource[]
    publicVersionKey?: string
    scrollRoot?: HTMLElement | null
    shareable?: boolean
  }>(),
  {
    resources: () => [],
    summary: undefined,
    authorName: undefined,
    publishedAt: undefined,
    readingMinutes: undefined,
    viewCount: undefined,
    updatedAt: undefined,
    shareable: true,
    publicVersionKey: undefined,
    scrollRoot: undefined,
  },
)
defineEmits<{ share: []; toc: [items: TocLink[]] }>()
</script>
<template>
  <article class="blog-reading-article blog-article">
    <BlogArticleIntro
      :title="title"
      :summary="summary"
      :author-name="authorName"
      :published-at="publishedAt"
      :reading-minutes="readingMinutes"
      :view-count="viewCount"
      :updated-at="updatedAt"
      :shareable="shareable"
      @share="$emit('share')"
    />
    <BlogRenderer
      :article-title="title"
      :public-version-key="publicVersionKey"
      :markdown="markdown"
      :resources="resources"
      :scroll-root="scrollRoot"
      show-toc
      toc-side="right"
      @toc="$emit('toc', $event)"
    />
    <slot />
  </article>
</template>
