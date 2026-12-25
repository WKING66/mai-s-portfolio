<script setup lang="ts">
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
    publicVersionKey?: string
    scrollRoot?: HTMLElement | null
    shareable?: boolean
  }>(),
  {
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
defineEmits<{ share: [] }>()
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
      :scroll-root="scrollRoot"
      show-toc
      toc-side="right"
    />
    <slot />
  </article>
</template>
