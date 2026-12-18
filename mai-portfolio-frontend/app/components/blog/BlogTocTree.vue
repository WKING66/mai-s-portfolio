<script setup lang="ts">
import type { TocLink } from 'comark/plugins/toc'
const props = defineProps<{
  links: TocLink[]
  visibleIds?: Set<string>
  descendantCounts?: ReadonlyMap<string, number>
  selected: string
  minimumDepth: number
  contentCollapsedIds?: Set<string>
  tocCollapsedIds: Set<string>
  touchDirectory: boolean
}>()
const emit = defineEmits<{ navigate: [id: string]; toggle: [id: string] }>()
const viewport = useTemplateRef<HTMLElement>('viewport')
let followFrameId = 0,
  viewportObserver: ResizeObserver | undefined
let previousHeading: HTMLElement | undefined, clickedHeadingId: string | undefined
function navigate(id: string) {
  clickedHeadingId = id
  emit('navigate', id)
}
// 高亮发生有效变化后只测量当前项与旧项；不扫描整个目录，不新增正文监听。
function followSelected() {
  followFrameId = 0
  const tocViewport = viewport.value
  if (!tocViewport?.clientHeight) {
    return
  }
  const selectedHeading = tocViewport.querySelector<HTMLElement>('[aria-current="location"]')
  if (!selectedHeading) {
    return
  }
  const top = tocViewport.getBoundingClientRect().top + tocViewport.clientTop,
    bottom = top + tocViewport.clientHeight
  const headingRect = selectedHeading.getBoundingClientRect()
  const isMovingDownward =
    previousHeading !== selectedHeading &&
    !!previousHeading &&
    !!(previousHeading.compareDocumentPosition(selectedHeading) & Node.DOCUMENT_POSITION_FOLLOWING)
  // 测量本次新高亮项；触及底部立即移到顶部，点击导航及向上阅读仅补足可见空间。
  const shouldResetToTop =
    clickedHeadingId !== props.selected &&
    isMovingDownward &&
    headingRect.height > 0 &&
    headingRect.bottom >= bottom - 1
  let scrollOffset = 0
  if (
    shouldResetToTop ||
    headingRect.top < top - 1 ||
    headingRect.height > tocViewport.clientHeight
  ) {
    scrollOffset = headingRect.top - top
  } else if (headingRect.bottom > bottom + 1) {
    scrollOffset = headingRect.bottom - bottom
  }
  // 只滚动目录自身，使用即时位置校正，避免堆积动画或连带移动正文。
  if (Math.abs(scrollOffset) > 1) {
    tocViewport.scrollTop = Math.max(
      0,
      Math.min(
        tocViewport.scrollHeight - tocViewport.clientHeight,
        tocViewport.scrollTop + scrollOffset,
      ),
    )
  }
  previousHeading = selectedHeading
  clickedHeadingId = undefined
}
function scheduleFollow() {
  if (!followFrameId) {
    followFrameId = requestAnimationFrame(followSelected)
  }
}
watch(() => props.selected, scheduleFollow, { flush: 'post' })
onMounted(() => {
  viewportObserver = new ResizeObserver(scheduleFollow)
  if (viewport.value) {
    viewportObserver.observe(viewport.value)
  }
  scheduleFollow()
})
onBeforeUnmount(() => {
  viewportObserver?.disconnect()
  cancelAnimationFrame(followFrameId)
})
</script>

<template>
  <div ref="viewport" class="blog-toc-scroll" tabindex="0" aria-label="目录章节列表">
    <div
      v-for="link in links"
      v-show="!visibleIds || visibleIds.has(link.id)"
      :key="link.id"
      v-memo="[
        link,
        visibleIds?.has(link.id),
        descendantCounts?.get(link.id),
        selected === link.id,
        contentCollapsedIds?.has(link.id),
        tocCollapsedIds.has(link.id),
        touchDirectory,
        minimumDepth,
      ]"
      class="blog-toc-row"
      :class="{ 'is-active': selected === link.id }"
      :style="{ '--toc-depth': Math.max(0, link.depth - minimumDepth) }"
    >
      <a
        :href="'#' + encodeURIComponent(link.id)"
        :title="link.text"
        :aria-current="selected === link.id ? 'location' : undefined"
        class="blog-toc-link"
        @click.prevent="navigate(link.id)"
        ><span class="blog-toc-text">{{ link.text }}</span></a
      >
      <button
        v-if="link.children?.length && !touchDirectory"
        type="button"
        class="blog-toc-branch"
        :disabled="contentCollapsedIds?.has(link.id)"
        :class="{
          'blog-toc-branch-collapsed':
            tocCollapsedIds.has(link.id) || contentCollapsedIds?.has(link.id),
        }"
        :aria-expanded="!tocCollapsedIds.has(link.id) && !contentCollapsedIds?.has(link.id)"
        :aria-label="(tocCollapsedIds.has(link.id) ? '展开目录：' : '收起目录：') + link.text"
        :title="tocCollapsedIds.has(link.id) ? '展开子目录' : '收起子目录'"
        @click.stop="$emit('toggle', link.id)"
      >
        <span
          v-if="descendantCounts?.get(link.id)"
          class="blog-toc-branch-count"
          aria-hidden="true"
          >{{ descendantCounts.get(link.id) }}</span
        >
        <UIcon name="i-lucide-chevron-down" class="blog-toc-branch-icon" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
<style scoped>
.blog-toc-branch-icon {
  width: 0.875rem;
  height: 0.875rem;
  transition: transform 180ms ease;
}
.blog-toc-branch-collapsed .blog-toc-branch-icon {
  transform: rotate(-90deg);
}
@media (prefers-reduced-motion: reduce) {
  .blog-toc-branch-icon {
    transition: none;
  }
}
</style>
