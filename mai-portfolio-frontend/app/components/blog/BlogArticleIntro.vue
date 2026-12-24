<script setup lang="ts">
const props = withDefaults(
  defineProps<{
    title: string
    summary?: string | null
    authorName?: string | null
    publishedAt?: string | null
    readingMinutes?: number | null
    viewCount?: number | null
    updatedAt?: string | null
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
  },
)
defineEmits<{ share: [] }>()
const titleId = useId()
const displayDate = useBlogDate()
const authorInitial = computed(() => props.authorName?.trim().slice(0, 1).toUpperCase() || '')
</script>

<template>
  <header class="article-intro" :aria-labelledby="titleId">
    <div class="article-opening">
      <h1 :id="titleId">{{ title }}</h1>
      <p v-if="summary" class="article-summary">{{ summary }}</p>
    </div>
    <div
      v-if="
        authorName || publishedAt || readingMinutes || viewCount != null || updatedAt || shareable
      "
      class="article-intro-footer"
    >
      <div class="article-metadata">
        <NuxtLink v-if="authorName" to="/#about" class="article-author-link">
          <span class="article-author-badge" aria-hidden="true">{{ authorInitial }}</span>
          <span>作者 {{ authorName }} ↗</span>
        </NuxtLink>
        <time v-if="publishedAt" :datetime="publishedAt">{{ displayDate(publishedAt) }}</time>
        <span v-if="readingMinutes">阅读约 {{ readingMinutes }} 分钟</span>
        <span v-if="viewCount != null">{{ viewCount }} 次浏览</span>
        <span v-if="updatedAt && updatedAt.slice(0, 10) !== publishedAt?.slice(0, 10)">
          更新于 <time :datetime="updatedAt">{{ displayDate(updatedAt) }}</time>
        </span>
      </div>
      <UButton
        v-if="shareable"
        color="neutral"
        variant="ghost"
        icon="i-lucide-share-2"
        aria-label="复制文章链接"
        @click="$emit('share')"
      />
    </div>
  </header>
</template>

<style scoped>
.article-intro {
  padding-block: 1.5rem 2rem;
  border-bottom: 1px solid var(--site-line);
}
.article-intro h1 {
  font-size: clamp(2rem, 3.7vw, 2.9375rem);
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0;
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.article-summary {
  max-width: 38em;
  text-wrap: pretty;
  margin-top: 1.125rem;
  font-size: 1.125rem;
  line-height: 1.9;
  color: var(--site-muted);
  overflow-wrap: anywhere;
}
.article-intro-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-top: 1.5rem;
}
.article-metadata {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.875rem;
  font-size: 0.8125rem;
  color: var(--site-muted);
}
.article-metadata > * + * {
  border-left: 1px solid var(--site-line);
  padding-left: 0.875rem;
}
.article-author-link {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-weight: 700;
  color: var(--site-accent);
  text-decoration: none;
}
.article-author-link:hover,
.article-author-link:focus-visible {
  color: var(--site-primary-hover);
  text-decoration: underline;
}
.article-author-badge {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: var(--site-bg-accented);
  color: var(--site-accent);
  font-size: 0.75rem;
  font-weight: 700;
}
@media (max-width: 600px) {
  .article-intro {
    padding-block: 1rem 1.5rem;
  }
  .article-intro h1 {
    font-size: clamp(1.75rem, 7.6vw, 2.25rem);
    line-height: 1.4;
  }
  .article-summary {
    font-size: 1rem;
    line-height: 1.8;
  }
  .article-metadata {
    font-size: 0.75rem;
    gap: 0.5rem;
  }
  .article-metadata > * + * {
    padding-left: 0.5rem;
  }
}
</style>
