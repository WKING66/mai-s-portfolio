<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import {
  renderBlogMermaid,
  cloneMermaidSvg,
  type MermaidPalette,
} from '../../utils/markdown/blogMermaid'
import {
  claimMermaidFullscreen,
  releaseMermaidFullscreen,
} from '../../utils/markdown/mermaidFullscreen'
import BlogMermaidCanvas from './BlogMermaidCanvas.vue'
defineOptions({ inheritAttrs: false })
const props = defineProps<{ content: string }>()
const { theme } = useSiteTheme()
const diagramRoot = useTemplateRef<HTMLElement>('root')
const instanceId = 'blog-mermaid-view-' + useId().replace(/[^\w-]/g, '-')
const svg = shallowRef(''),
  error = ref(''),
  loading = ref(false),
  isActivated = ref(false),
  showSource = ref(false)
const fullscreen = ref(false),
  fullscreenStyle = shallowRef<Record<string, string>>({})
const modalTitleId = instanceId + '-fullscreen-title'
const inlineCanvas = useTemplateRef<InstanceType<typeof BlogMermaidCanvas>>('inlineCanvas')
const fullscreenCanvas = useTemplateRef<InstanceType<typeof BlogMermaidCanvas>>('fullscreenCanvas')
let previousFocus: HTMLElement | null = null
// 全屏复用安全生成物，单独隔离 ID；不再次解析 Mermaid，不与正文 SVG 冲突。
const fullscreenSvg = computed(() =>
  fullscreen.value && svg.value ? cloneMermaidSvg(svg.value, instanceId + '-fullscreen') : '',
)
function shouldIgnoreFullscreenEscape(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false
  }
  // 焦点位于 AI 侧边栏或其弹出菜单内时，保留 Esc 给侧边栏/菜单自身消费，避免误关图表。
  return Boolean(
    target.closest('.assistant-panel, .assistant-history-popover, [role="menu"], [role="listbox"]'),
  )
}
function onFullscreenKeydown(event: KeyboardEvent) {
  if (
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    shouldIgnoreFullscreenEscape(event.target)
  ) {
    return
  }
  event.preventDefault()
  closeFullscreen()
}
function openFullscreen() {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  claimMermaidFullscreen(instanceId, () => closeFullscreen(false))
  fullscreen.value = true
  void nextTick(() => {
    fullscreenCanvas.value?.focus()
  })
}
function closeFullscreen(restoreFocus = true) {
  if (!fullscreen.value) {
    return
  }
  fullscreen.value = false
  releaseMermaidFullscreen(instanceId)
  const fallback = previousFocus
  previousFocus = null
  if (!restoreFocus) {
    return
  }
  void nextTick(() => {
    if (inlineCanvas.value) {
      inlineCanvas.value.focus()
      return
    }
    if (fallback?.isConnected) {
      fallback.focus({ preventScroll: true })
    }
  })
}
watch(fullscreen, (open) => {
  if (typeof window === 'undefined') {
    return
  }
  if (open) {
    window.addEventListener('keydown', onFullscreenKeydown)
  } else {
    window.removeEventListener('keydown', onFullscreenKeydown)
  }
})
const { copy, copied } = useClipboard({ legacy: true })
let renderRevision = 0,
  isDisposed = false,
  visibilityObserver: IntersectionObserver | undefined
// 1. 只有接近阅读区后才加载图表；读取局部主题，避免 Portal 脱离正文后配色失效。
async function update() {
  if (!isActivated.value || !diagramRoot.value || isDisposed) {
    return
  }
  const current = ++renderRevision
  loading.value = true
  error.value = ''
  const themeStyles = getComputedStyle(diagramRoot.value)
  fullscreenStyle.value = Object.fromEntries(
    [
      'bg',
      'bg-elevated',
      'bg-muted',
      'bg-accented',
      'text',
      'text-muted',
      'text-toned',
      'text-highlighted',
      'border',
      'border-muted',
      'border-accented',
      'primary',
    ].map((name) => ['--ui-' + name, themeStyles.getPropertyValue('--ui-' + name).trim()]),
  )
  const palette: MermaidPalette = {
    background: themeStyles.getPropertyValue('--site-bg').trim(),
    surface: themeStyles.getPropertyValue('--site-surface').trim(),
    text: themeStyles.getPropertyValue('--site-text').trim(),
    primary: themeStyles.getPropertyValue('--site-accent').trim(),
    border: themeStyles.getPropertyValue('--site-line').trim(),
  }
  // 2. 安全渲染复用缓存；版本变化或卸载后丢弃旧响应，失败保留原始源码。
  try {
    const result = await renderBlogMermaid(props.content, palette, instanceId)
    if (current === renderRevision && !isDisposed) {
      svg.value = result
    }
  } catch (cause) {
    if (current === renderRevision && !isDisposed) {
      svg.value = ''
      error.value =
        cause instanceof Error ? cause.message.split('\n')[0]! : '图表无法渲染，请查看源码。'
    }
  } finally {
    if (current === renderRevision && !isDisposed) {
      loading.value = false
    }
  }
}
watch(theme, update)
watch(
  () => props.content,
  () => {
    renderRevision++
    svg.value = ''
    closeFullscreen()
    void update()
  },
)
// 3. 首次可见后停止观察，普通滚动和章节折叠不会反复解析图表。
onMounted(() => {
  visibilityObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        isActivated.value = true
        visibilityObserver?.disconnect()
        void update()
      }
    },
    { rootMargin: '200px' },
  )
  if (diagramRoot.value) {
    visibilityObserver.observe(diagramRoot.value)
  }
})
onBeforeUnmount(() => {
  isDisposed = true
  renderRevision++
  visibilityObserver?.disconnect()
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onFullscreenKeydown)
  }
  releaseMermaidFullscreen(instanceId)
})
</script>

<template>
  <figure
    ref="root"
    class="blog-mermaid my-6 min-w-0 overflow-hidden rounded-xl border border-default"
    :aria-busy="loading"
    aria-label="Mermaid 图表"
  >
    <figcaption class="flex flex-wrap items-center gap-2 border-b border-default px-3 py-2 text-sm">
      <span class="mr-auto font-medium">Mermaid</span>
      <UButton
        color="neutral"
        variant="ghost"
        size="xs"
        :aria-expanded="showSource"
        @click="showSource = !showSource"
        >{{ showSource ? '收起源码' : '查看源码' }}</UButton
      >
      <UButton
        v-if="svg"
        color="neutral"
        variant="ghost"
        size="xs"
        icon="i-lucide-maximize"
        aria-label="全屏查看图表"
        @click="openFullscreen"
      />
      <UButton
        :icon="copied ? 'i-lucide-copy-check' : 'i-lucide-copy'"
        color="neutral"
        variant="ghost"
        size="xs"
        aria-label="复制 Mermaid 源码"
        @click="copy(content)"
      />
    </figcaption>
    <pre
      v-if="showSource || error"
      class="blog-mermaid-source m-0 max-w-full overflow-x-auto border-b border-default p-4 text-xs"
    ><code>{{ content }}</code></pre>
    <BlogMermaidCanvas v-if="svg" ref="inlineCanvas" :svg="svg" @fullscreen="openFullscreen" />
    <p v-else class="blog-mermaid-placeholder px-4 py-8 text-sm text-muted" role="status">
      {{ error || (loading ? '正在绘制图表…' : '图表将在接近阅读位置时加载。') }}
    </p>
    <!-- 使用非模态 Teleport 放大层而非全屏 UModal，避免锁死/遮挡桌面端并排 AI 侧边栏。 -->
    <Teleport to="body">
      <div
        v-if="fullscreen"
        class="blog-mermaid-modal"
        :style="fullscreenStyle"
        role="dialog"
        aria-modal="false"
        :aria-labelledby="modalTitleId"
        data-assistant-selection-ignore
      >
        <header
          class="flex shrink-0 items-center justify-between gap-2 border-b border-default px-4 py-3"
        >
          <h2 :id="modalTitleId" class="text-base font-semibold">Mermaid 图表</h2>
          <UButton
            color="neutral"
            variant="ghost"
            size="sm"
            icon="i-lucide-x"
            aria-label="关闭全屏图表"
            @click="closeFullscreen()"
          />
        </header>
        <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
          <BlogMermaidCanvas
            v-if="fullscreenSvg"
            ref="fullscreenCanvas"
            :svg="fullscreenSvg"
            fullscreen
          />
        </div>
      </div>
    </Teleport>
  </figure>
</template>
