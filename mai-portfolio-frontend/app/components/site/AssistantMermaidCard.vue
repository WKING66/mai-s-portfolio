<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useClipboard } from '@vueuse/core'
import {
  cloneMermaidSvg,
  detectMermaidDiagramLabel,
  preloadBlogMermaid,
  renderBlogMermaid,
} from '../../utils/markdown/blogMermaid'
import {
  claimMermaidFullscreen,
  releaseMermaidFullscreen,
} from '../../utils/markdown/mermaidFullscreen'
import { ASSISTANT_MOBILE_BREAKPOINT } from '../../utils/site/assistantHistory'
import {
  formatMermaidFailure,
  prefersReducedMotion,
  readMermaidFullscreenStyle,
  readMermaidThemePalette,
  shouldIgnoreDesktopMermaidEscape,
} from '../../utils/site/assistantMermaid'
import BlogMermaidCanvas from '../blog/BlogMermaidCanvas.vue'

type CardPhase = 'streaming' | 'rendering' | 'ready' | 'failed'

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
const HEIGHT_TWEEN_FALLBACK_MS = 320

/**
 * AI 侧边栏内的统一 Mermaid 图表卡片（方案 A：统一容器 + 平滑高度补间）。
 * - 流式刚吐出开围栏即挂载本卡片并后台静默预载 mermaid 分包，与吐字并行缩短冷启动等待；
 * - 围栏闭合后经全局串行安全队列渲染 SVG，以 260ms 高度补间 + 轻位移淡入替换占位态；
 * - 失败或触发安全限额时优雅降级展示源码与重试按钮，全屏查看遵守 `--site-assistant-offset` 且与文章图表互斥。
 */
const props = withDefaults(
  defineProps<{
    code: string
    closed: boolean
    streaming?: boolean
  }>(),
  {
    streaming: false,
  },
)

const emit = defineEmits<{
  layoutChange: []
}>()

const { theme } = useSiteTheme()
const { copy, copied } = useClipboard({ legacy: true })

const root = useTemplateRef<HTMLElement>('root')
const stage = useTemplateRef<HTMLElement>('stage')
const svgBox = useTemplateRef<HTMLElement>('svgBox')
const modalRoot = useTemplateRef<HTMLElement>('modalRoot')
const fullscreenCanvas = useTemplateRef<InstanceType<typeof BlogMermaidCanvas>>('fullscreenCanvas')

const instanceId = 'assistant-mermaid-' + useId().replace(/[^\w-]/g, '-')
const modalTitleId = instanceId + '-fullscreen-title'

const phase = ref<CardPhase>(props.closed || !props.streaming ? 'rendering' : 'streaming')
const svg = shallowRef('')
const errorMessage = ref('')
const showSource = ref(false)
const retrying = ref(false)
const stageHeight = ref('')
const isTweening = ref(false)
const svgEntering = ref(false)

const fullscreen = ref(false)
const isMobileFullscreen = ref(false)
const fullscreenStyle = shallowRef<Record<string, string>>({})

const diagramLabel = computed(() => detectMermaidDiagramLabel(props.code))
const cardTitle = computed(() =>
  diagramLabel.value === '图表' ? 'Mermaid' : `Mermaid · ${diagramLabel.value}`,
)
const diagramAriaLabel = computed(() => `Mermaid ${diagramLabel.value}`)
const isBusy = computed(() => phase.value === 'streaming' || phase.value === 'rendering')
const stageStyle = computed(() => (stageHeight.value ? { height: stageHeight.value } : undefined))
// 全屏视图复用同一份已清洗的 SVG 产物并重新隔离内部 ID，避免再次解析或与内联 SVG 冲突。
const fullscreenSvg = computed(() =>
  fullscreen.value && svg.value ? cloneMermaidSvg(svg.value, instanceId + '-fullscreen') : '',
)

let renderRevision = 0
let lastRenderedCode = ''
let lastRenderedTheme = ''
let isDisposed = false
let tweenToken = 0
let tweenTimer: ReturnType<typeof setTimeout> | undefined
let tweenRaf = 0
let followRaf = 0
let tweenListener: ((event: TransitionEvent) => void) | undefined
let previousFocus: HTMLElement | null = null

function currentThemeKey(): string {
  return theme.value ?? 'default'
}

function clearHeightTweenArtifacts() {
  if (tweenTimer) {
    clearTimeout(tweenTimer)
    tweenTimer = undefined
  }
  if (followRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(followRaf)
    followRaf = 0
  }
  if (tweenListener && stage.value) {
    stage.value.removeEventListener('transitionend', tweenListener)
  }
  tweenListener = undefined
}

function clearStageTweenArtifacts() {
  clearHeightTweenArtifacts()
  if (tweenRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(tweenRaf)
    tweenRaf = 0
  }
}

function finishStageTween(token: number) {
  if (token !== tweenToken || isDisposed) {
    return
  }
  // 仅清理高度补间监听与跟随循环，保留尚未触发的 SVG 淡入帧，避免同高/快结束时卡在透明态。
  clearHeightTweenArtifacts()
  isTweening.value = false
  stageHeight.value = ''
  emit('layoutChange')
}

function scheduleSvgEntrance(token: number) {
  if (!svgEntering.value) {
    return
  }
  if (typeof requestAnimationFrame !== 'function') {
    svgEntering.value = false
    return
  }
  tweenRaf = requestAnimationFrame(() => {
    tweenRaf = 0
    if (token === tweenToken && !isDisposed) {
      svgEntering.value = false
    }
  })
}

function scheduleTweenFollowLoop(token: number, initialHeight: number) {
  if (typeof requestAnimationFrame !== 'function') {
    return
  }
  let lastHeight = initialHeight
  // 仅在 260ms 高度补间期间按帧同步高度变化，供外层在贴底态平滑跟底；过渡结束或卸载立即停止。
  const step = () => {
    followRaf = 0
    if (!isStageTransitionActive(token) || !isTweening.value || !stage.value) {
      return
    }
    const currentHeight = stage.value.getBoundingClientRect().height
    if (Math.abs(currentHeight - lastHeight) >= 0.5) {
      lastHeight = currentHeight
      emit('layoutChange')
    }
    followRaf = requestAnimationFrame(step)
  }
  followRaf = requestAnimationFrame(step)
}

function measureNaturalHeight(stageElement: HTMLElement, fromHeight: number): number {
  // 临时切回 auto 读取新内容的自然高度，再从旧高度启动 CSS 高度补间。
  stageElement.style.height = 'auto'
  const toHeight = stageElement.getBoundingClientRect().height
  stageElement.style.height = `${fromHeight}px`
  void stageElement.offsetHeight
  return toHeight
}

function startHeightTween(token: number, stageElement: HTMLElement, fromHeight: number) {
  const toHeight = measureNaturalHeight(stageElement, fromHeight)
  if (Math.abs(toHeight - fromHeight) < 1) {
    isTweening.value = false
    stageHeight.value = ''
    scheduleSvgEntrance(token)
    emit('layoutChange')
    return
  }
  isTweening.value = true
  stageHeight.value = `${toHeight}px`
  scheduleSvgEntrance(token)
  scheduleTweenFollowLoop(token, fromHeight)
  tweenListener = (event: TransitionEvent) => {
    if (event.target === stage.value && event.propertyName === 'height') {
      finishStageTween(token)
    }
  }
  stageElement.addEventListener('transitionend', tweenListener)
  tweenTimer = setTimeout(() => finishStageTween(token), HEIGHT_TWEEN_FALLBACK_MS)
}

function isStageTransitionActive(token: number): boolean {
  return token === tweenToken && !isDisposed
}

function applyStageInstant(token: number, applyState: () => void) {
  svgEntering.value = false
  isTweening.value = false
  stageHeight.value = ''
  applyState()
  return nextTick().then(() => {
    if (isStageTransitionActive(token)) {
      emit('layoutChange')
    }
  })
}

/**
 * 在切换舞台状态（流式预览 -> SVG / 降级源码）时对容器高度做平滑补间。
 * 遵循 prefers-reduced-motion，并在过渡结束或超时后释放固定高度以响应侧栏拖拽调宽。
 */
async function transitionStage(applyState: () => void, animateSvgEntry = false) {
  const token = ++tweenToken
  clearStageTweenArtifacts()
  const stageElement = stage.value
  if (!stageElement || prefersReducedMotion()) {
    await applyStageInstant(token, applyState)
    return
  }

  const fromHeight = stageElement.getBoundingClientRect().height
  stageHeight.value = `${fromHeight}px`
  isTweening.value = false
  svgEntering.value = animateSvgEntry
  applyState()
  await nextTick()

  if (isStageTransitionActive(token) && stage.value) {
    startHeightTween(token, stage.value, fromHeight)
  }
}

function toggleSourceDrawer() {
  showSource.value = !showSource.value
  void nextTick(() => emit('layoutChange'))
}

function syncMobileViewport() {
  isMobileFullscreen.value =
    typeof window !== 'undefined' && window.innerWidth < ASSISTANT_MOBILE_BREAKPOINT
}

function cycleModalFocus(container: HTMLElement, shiftKey: boolean, event: KeyboardEvent) {
  const focusables = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
  if (!focusables.length) {
    event.preventDefault()
    return
  }
  const active = document.activeElement
  const currentIndex = active instanceof HTMLElement ? focusables.indexOf(active) : -1
  if (currentIndex === -1) {
    event.preventDefault()
    ;(shiftKey ? focusables.at(-1)! : focusables[0]!).focus()
    return
  }
  const atBoundary = shiftKey ? currentIndex === 0 : currentIndex === focusables.length - 1
  if (atBoundary) {
    event.preventDefault()
    const nextIndex = (currentIndex + (shiftKey ? -1 : 1) + focusables.length) % focusables.length
    focusables[nextIndex]!.focus()
  }
}

function handleFullscreenEscape(event: KeyboardEvent) {
  if (event.defaultPrevented) {
    return
  }
  if (!isMobileFullscreen.value && shouldIgnoreDesktopMermaidEscape(event.target)) {
    return
  }
  event.preventDefault()
  event.stopPropagation()
  closeFullscreen(true)
}

function onFullscreenKeydown(event: KeyboardEvent) {
  if (!fullscreen.value) {
    return
  }
  syncMobileViewport()
  if (event.key === 'Tab' && isMobileFullscreen.value && modalRoot.value) {
    cycleModalFocus(modalRoot.value, event.shiftKey, event)
    event.stopPropagation()
    return
  }
  if (event.key === 'Escape') {
    handleFullscreenEscape(event)
  }
}

function bindFullscreenListeners(active: boolean) {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return
  }
  if (active) {
    document.addEventListener('keydown', onFullscreenKeydown, { capture: true })
    window.addEventListener('resize', syncMobileViewport)
    return
  }
  document.removeEventListener('keydown', onFullscreenKeydown, { capture: true })
  window.removeEventListener('resize', syncMobileViewport)
}

function openFullscreen() {
  if (!svg.value || phase.value !== 'ready') {
    return
  }
  syncMobileViewport()
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  if (root.value) {
    fullscreenStyle.value = readMermaidFullscreenStyle(root.value)
  }
  claimMermaidFullscreen(instanceId, () => closeFullscreen(false))
  fullscreen.value = true
  bindFullscreenListeners(true)
  void nextTick(() => {
    fullscreenCanvas.value?.focus()
  })
}

function closeFullscreen(restoreFocus: boolean) {
  if (!fullscreen.value) {
    return
  }
  fullscreen.value = false
  bindFullscreenListeners(false)
  releaseMermaidFullscreen(instanceId)
  const fallback = previousFocus
  previousFocus = null
  if (!restoreFocus) {
    return
  }
  void nextTick(() => {
    if (fallback?.isConnected) {
      fallback.focus({ preventScroll: true })
      return
    }
    svgBox.value?.focus({ preventScroll: true })
  })
}

async function applyRenderSuccess(
  revision: number,
  source: string,
  renderedTheme: string,
  result: string,
  inPlace: boolean,
) {
  if (revision !== renderRevision || isDisposed) {
    return
  }
  // 异步渲染返回前若站点主题已切换，丢弃旧配色产物并立即按新主题重绘。
  if (renderedTheme !== currentThemeKey()) {
    void runRender({ inPlace: phase.value === 'ready' })
    return
  }
  lastRenderedCode = source
  lastRenderedTheme = renderedTheme
  retrying.value = false
  if (inPlace && phase.value === 'ready') {
    svg.value = result
    errorMessage.value = ''
    return
  }
  await transitionStage(() => {
    svg.value = result
    errorMessage.value = ''
    phase.value = 'ready'
  }, true)
}

async function applyRenderFailure(revision: number, cause: unknown) {
  if (revision !== renderRevision || isDisposed) {
    return
  }
  retrying.value = false
  closeFullscreen(false)
  const message = formatMermaidFailure(cause)
  await transitionStage(() => {
    svg.value = ''
    errorMessage.value = message
    showSource.value = false
    phase.value = 'failed'
  }, false)
}

/** 执行安全 Mermaid 渲染；通过 revision 与主题快照丢弃过期异步响应，失败时优雅降级为源码展示。 */
async function runRender(options: { bypassCache?: boolean; inPlace?: boolean } = {}) {
  if (!root.value || isDisposed) {
    return
  }
  const source = props.code
  const targetTheme = currentThemeKey()
  const revision = ++renderRevision
  if (!source.trim()) {
    await applyRenderFailure(revision, new Error('图表内容为空，已保留源码。'))
    return
  }
  if (!options.inPlace) {
    phase.value = 'rendering'
    errorMessage.value = ''
  }
  const palette = readMermaidThemePalette(root.value)
  fullscreenStyle.value = readMermaidFullscreenStyle(root.value)
  try {
    const result = await renderBlogMermaid(source, palette, instanceId, {
      bypassCache: options.bypassCache,
    })
    await applyRenderSuccess(revision, source, targetTheme, result, Boolean(options.inPlace))
  } catch (cause) {
    await applyRenderFailure(revision, cause)
  }
}

function retryRender() {
  if (retrying.value) {
    return
  }
  retrying.value = true
  void runRender({ bypassCache: true })
}

function isRenderedCurrent(): boolean {
  return (
    phase.value === 'ready' &&
    props.code === lastRenderedCode &&
    currentThemeKey() === lastRenderedTheme
  )
}

function syncLifecycle() {
  if (isDisposed || !root.value) {
    return
  }
  const canRenderNow = props.closed || !props.streaming
  if (!canRenderNow) {
    // 围栏重新回到未闭合流式态时作废在途旧渲染，防止迟到结果覆盖当前预览。
    renderRevision++
    retrying.value = false
    phase.value = 'streaming'
    return
  }
  // 同一代码块且主题未变时保持已渲染 SVG 稳定，避免后续正文流式触发重复解析与闪烁。
  if (isRenderedCurrent()) {
    return
  }
  void runRender()
}

function onThemeChange() {
  if (isDisposed || !root.value) {
    return
  }
  if (phase.value === 'ready') {
    void runRender({ inPlace: true })
    return
  }
  // 首次渲染或重试期间切换主题时立即作废旧配色任务，按当前主题重排渲染。
  if (phase.value === 'rendering' || retrying.value) {
    void runRender({ bypassCache: retrying.value })
  }
}

watch([() => props.code, () => props.closed, () => props.streaming], syncLifecycle)

// 明暗主题切换时原地重绘已就绪图表，或在首次渲染/重试期间立即切换至新配色。
watch(theme, onThemeChange)

onMounted(() => {
  // 流式阶段即后台静默预载 mermaid 与 dompurify 分包，与吐字并行缩短冷加载等待。
  void preloadBlogMermaid().catch(() => {})
  syncLifecycle()
})

onBeforeUnmount(() => {
  isDisposed = true
  renderRevision++
  tweenToken++
  clearStageTweenArtifacts()
  closeFullscreen(false)
})
</script>

<template>
  <figure
    ref="root"
    class="assistant-mermaid"
    :aria-busy="isBusy"
    :aria-label="diagramAriaLabel"
    data-assistant-selection-ignore
  >
    <figcaption class="assistant-mermaid-head">
      <span class="assistant-mermaid-status">
        <template v-if="phase === 'streaming'">
          <span class="assistant-mermaid-breath-dot" aria-hidden="true" />
          <span>正在生成{{ diagramLabel }}…</span>
          <span class="assistant-mermaid-status-sub">后台预载分包</span>
        </template>
        <template v-else-if="phase === 'rendering'">
          <span class="assistant-mermaid-breath-dot" aria-hidden="true" />
          <span>正在渲染图表…</span>
          <span class="assistant-mermaid-status-sub">不阻塞下方正文</span>
        </template>
        <template v-else-if="phase === 'ready'">
          <span class="assistant-mermaid-ready-icon" aria-hidden="true">
            <UIcon name="i-lucide-workflow" class="size-3.5" />
          </span>
          <span>{{ cardTitle }}</span>
        </template>
        <template v-else>
          <span class="assistant-mermaid-warn-icon" aria-hidden="true">
            <UIcon name="i-lucide-triangle-alert" class="size-3.5" />
          </span>
          <span>Mermaid · 已降级为源码</span>
        </template>
      </span>

      <div class="assistant-mermaid-actions">
        <button
          v-if="phase !== 'failed'"
          type="button"
          class="assistant-mermaid-btn"
          :aria-expanded="showSource"
          @click="toggleSourceDrawer"
        >
          {{ showSource ? '收起源码' : '查看源码' }}
        </button>
        <button
          v-if="phase === 'ready' && svg"
          type="button"
          class="assistant-mermaid-btn is-accent"
          aria-label="放大查看图表"
          @click="openFullscreen"
        >
          <UIcon name="i-lucide-maximize-2" class="size-3.5" />
          <span>放大查看</span>
        </button>
        <button
          type="button"
          class="assistant-mermaid-btn"
          :aria-label="copied ? '已复制 Mermaid 源码' : '复制 Mermaid 源码'"
          @click="copy(code)"
        >
          {{ copied ? '已复制' : '复制' }}
        </button>
      </div>
    </figcaption>

    <div v-if="showSource && phase !== 'failed'" class="assistant-mermaid-source-wrap">
      <pre class="assistant-mermaid-source-pre"><code>{{ code }}</code></pre>
    </div>

    <div
      ref="stage"
      class="assistant-mermaid-stage"
      :class="{ 'is-tweening': isTweening }"
      :style="stageStyle"
    >
      <div v-if="phase === 'streaming' || phase === 'rendering'" class="assistant-mermaid-preview">
        <pre class="assistant-mermaid-stream-code"><code>{{ code || 'mermaid ...' }}</code></pre>
        <div
          v-if="phase === 'rendering'"
          class="assistant-mermaid-rendering-hint"
          role="status"
          aria-live="polite"
        >
          <span class="assistant-mermaid-breath-dot" aria-hidden="true" />
          <div class="assistant-mermaid-skeleton-bars" aria-hidden="true">
            <div class="assistant-mermaid-skeleton-bar is-wide" />
            <div class="assistant-mermaid-skeleton-bar is-short" />
          </div>
        </div>
      </div>

      <div
        v-else-if="phase === 'ready' && svg"
        ref="svgBox"
        class="assistant-mermaid-svg-box"
        :class="{ 'is-entering': svgEntering, 'is-entered': !svgEntering }"
        tabindex="0"
        role="button"
        aria-haspopup="dialog"
        aria-label="点击放大查看 Mermaid 图表"
        title="点击放大查看图表"
        @click="openFullscreen"
        @keydown.enter.prevent="openFullscreen"
        @keydown.space.prevent="openFullscreen"
      >
        <!-- 仅接收 renderBlogMermaid 经 DOMPurify 与 safeSvg 校验后的受控 SVG。 -->
        <!-- eslint-disable-next-line vue/no-v-html -- SVG 已由 DOMPurify 及 safeSvg 过滤脚本、外部引用与越界样式。 -->
        <div class="assistant-mermaid-svg-inner" v-html="svg" />
        <span class="assistant-mermaid-svg-hint" aria-hidden="true">点击放大查看</span>
      </div>

      <div v-else class="assistant-mermaid-failed">
        <div class="assistant-mermaid-source-wrap is-last">
          <pre class="assistant-mermaid-source-pre"><code>{{ code }}</code></pre>
        </div>
        <div class="assistant-mermaid-fallback-bar" role="status">
          <span class="assistant-mermaid-fallback-msg">{{ errorMessage }}</span>
          <button
            type="button"
            class="assistant-mermaid-retry-btn"
            :disabled="retrying"
            @click="retryRender"
          >
            {{ retrying ? '重试中…' : '重试渲染' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 桌面端采用非模态 Teleport 放大层遵守 --site-assistant-offset，移动端覆盖全屏并独立消费 Esc/Tab。 -->
    <Teleport to="body">
      <div
        v-if="fullscreen"
        ref="modalRoot"
        class="assistant-mermaid-modal"
        :style="fullscreenStyle"
        role="dialog"
        :aria-modal="isMobileFullscreen ? 'true' : 'false'"
        :aria-labelledby="modalTitleId"
        data-assistant-selection-ignore
      >
        <header class="assistant-mermaid-modal-head">
          <div class="assistant-mermaid-modal-title-group">
            <h2 :id="modalTitleId">{{ cardTitle }}</h2>
            <span class="assistant-mermaid-modal-pill">来自 AI 对话</span>
          </div>
          <UButton
            color="neutral"
            variant="ghost"
            size="sm"
            icon="i-lucide-x"
            aria-label="关闭全屏图表"
            @click="closeFullscreen(true)"
          />
        </header>
        <div class="assistant-mermaid-modal-body">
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

<style scoped>
.assistant-mermaid {
  margin: 12px 0;
  border-radius: 11px;
  border: 1px solid var(--site-line);
  background: var(--site-surface);
  overflow: hidden;
  transition: border-color 180ms ease;
}

.assistant-mermaid-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 7px 10px 7px 12px;
  border-bottom: 1px solid var(--site-line);
  background: color-mix(in srgb, var(--site-bg-muted) 55%, var(--site-surface));
  font-size: 12px;
  min-height: 36px;
}

.assistant-mermaid-status {
  margin-right: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--site-text);
  font-weight: 600;
}

.assistant-mermaid-status-sub {
  font-weight: 500;
  color: var(--site-muted);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.assistant-mermaid-breath-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--site-accent);
  flex-shrink: 0;
  animation: assistant-mermaid-pulse 1.5s ease-in-out infinite;
}

.assistant-mermaid-ready-icon {
  color: var(--site-accent);
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
}

.assistant-mermaid-warn-icon {
  color: var(--site-warning);
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
}

.assistant-mermaid-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.assistant-mermaid-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--site-muted);
  cursor: pointer;
  transition:
    background-color 140ms ease,
    color 140ms ease;
}

.assistant-mermaid-btn:hover,
.assistant-mermaid-btn:focus-visible {
  background: var(--site-bg-muted);
  color: var(--site-text);
}

.assistant-mermaid-btn.is-accent {
  color: var(--site-accent);
}

.assistant-mermaid-source-wrap {
  overflow: hidden;
  background: var(--site-bg-muted);
  border-bottom: 1px solid var(--site-line);
}

.assistant-mermaid-source-wrap.is-last {
  border-bottom: 0;
}

.assistant-mermaid-source-pre {
  margin: 0 !important;
  padding: 10px 12px !important;
  border: 0 !important;
  border-radius: 0 !important;
  background: transparent !important;
  max-height: 210px;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.58 !important;
  color: var(--site-text);
  white-space: pre;
}

.assistant-mermaid-source-pre code {
  display: block;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: inherit;
  white-space: pre;
}

.assistant-mermaid-stage {
  position: relative;
  overflow: hidden;
  will-change: height;
}

.assistant-mermaid-stage.is-tweening {
  transition: height 260ms cubic-bezier(0.22, 1, 0.36, 1);
}

.assistant-mermaid-preview {
  padding: 12px 14px 14px;
  background: var(--site-surface);
  min-height: 116px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.assistant-mermaid-stream-code {
  margin: 0 !important;
  padding: 8px 10px !important;
  border-radius: 8px !important;
  background: var(--site-bg-muted) !important;
  border: 1px solid var(--site-border-muted) !important;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55 !important;
  color: var(--site-muted);
  max-height: 92px;
  overflow: hidden !important;
  white-space: pre;
  mask-image: linear-gradient(to bottom, #000 62%, transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, #000 62%, transparent 100%);
}

.assistant-mermaid-stream-code code {
  display: block;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: inherit;
  white-space: pre;
}

.assistant-mermaid-rendering-hint {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--site-accent) 6%, var(--site-bg-muted));
  border: 1px dashed color-mix(in srgb, var(--site-accent) 28%, var(--site-line));
}

.assistant-mermaid-skeleton-bars {
  flex: 1;
  display: grid;
  gap: 6px;
}

.assistant-mermaid-skeleton-bar {
  height: 7px;
  border-radius: 99px;
  background: linear-gradient(
    90deg,
    var(--site-border-muted) 0%,
    color-mix(in srgb, var(--site-accent) 18%, var(--site-border-muted)) 50%,
    var(--site-border-muted) 100%
  );
  background-size: 200% 100%;
  animation: assistant-mermaid-shimmer 1.8s ease-in-out infinite;
}

.assistant-mermaid-skeleton-bar.is-wide {
  width: 72%;
}

.assistant-mermaid-skeleton-bar.is-short {
  width: 46%;
}

.assistant-mermaid-svg-box {
  position: relative;
  padding: 14px 12px 12px;
  background: var(--site-surface);
  cursor: zoom-in;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.assistant-mermaid-svg-box:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: -3px;
}

.assistant-mermaid-svg-box.is-entering {
  opacity: 0;
  transform: translateY(6px);
}

.assistant-mermaid-svg-box.is-entered {
  opacity: 1;
  transform: translateY(0);
  transition:
    opacity 260ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 260ms cubic-bezier(0.22, 1, 0.36, 1);
}

.assistant-mermaid-svg-inner {
  width: 100%;
  display: flex;
  justify-content: center;
}

.assistant-mermaid-svg-inner :deep(svg) {
  display: block;
  width: 100% !important;
  max-width: 100% !important;
  height: auto !important;
  max-height: 360px;
}

.assistant-mermaid-svg-hint {
  position: absolute;
  right: 10px;
  bottom: 8px;
  font-size: 11px;
  color: var(--site-muted);
  background: color-mix(in srgb, var(--site-surface) 88%, transparent);
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--site-border-muted);
  opacity: 0;
  transition: opacity 160ms ease;
  pointer-events: none;
}

.assistant-mermaid-svg-box:hover .assistant-mermaid-svg-hint,
.assistant-mermaid-svg-box:focus-visible .assistant-mermaid-svg-hint {
  opacity: 1;
}

.assistant-mermaid-fallback-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: color-mix(in srgb, var(--site-warning) 8%, var(--site-surface));
  border-top: 1px solid color-mix(in srgb, var(--site-warning) 24%, var(--site-line));
  font-size: 11.5px;
  color: var(--site-muted);
}

.assistant-mermaid-fallback-msg {
  color: var(--site-text);
  min-width: 0;
  flex: 1 1 auto;
}

.assistant-mermaid-retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--site-border-accented);
  background: var(--site-surface);
  color: var(--site-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background-color 140ms ease;
}

.assistant-mermaid-retry-btn:hover:not(:disabled),
.assistant-mermaid-retry-btn:focus-visible:not(:disabled) {
  border-color: var(--site-accent);
  background: color-mix(in srgb, var(--site-accent) 10%, var(--site-surface));
}

.assistant-mermaid-retry-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

@keyframes assistant-mermaid-pulse {
  0%,
  100% {
    opacity: 0.45;
    transform: scale(0.92);
  }
  50% {
    opacity: 1;
    transform: scale(1.08);
  }
}

@keyframes assistant-mermaid-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .assistant-mermaid-breath-dot,
  .assistant-mermaid-skeleton-bar {
    animation: none !important;
  }
  .assistant-mermaid-stage.is-tweening,
  .assistant-mermaid-svg-box.is-entered {
    transition: none !important;
  }
  .assistant-mermaid-svg-box.is-entering {
    opacity: 1;
    transform: none;
  }
}
</style>

<style>
/* Teleport 至 body 的非模态全屏查看层，桌面端遵守 --site-assistant-offset 避让侧边栏。 */
.assistant-mermaid-modal {
  position: fixed;
  inset-block: 0;
  inset-inline-start: 0;
  inset-inline-end: var(--site-assistant-offset, 0px);
  z-index: 34;
  display: flex;
  flex-direction: column;
  min-width: 0;
  height: 100vh;
  height: 100dvh;
  color: var(--ui-text, var(--site-text));
  background: var(--ui-bg, var(--site-surface));
  border-right: 1px solid var(--site-line);
  padding-bottom: env(safe-area-inset-bottom, 0px);
  transition: inset-inline-end 240ms cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-assistant-resizing='true'] .assistant-mermaid-modal {
  transition: none;
}

.assistant-mermaid-modal-head {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--site-line);
  background: var(--ui-bg, var(--site-surface));
}

.assistant-mermaid-modal-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.assistant-mermaid-modal-title-group h2 {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 650;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.assistant-mermaid-modal-pill {
  font-size: 0.6875rem;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--site-accent) 13%, transparent);
  color: var(--site-accent);
  white-space: nowrap;
}

.assistant-mermaid-modal-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}

@media (max-width: 899px) {
  .assistant-mermaid-modal {
    inset: 0;
    z-index: 50;
    border-right: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .assistant-mermaid-modal {
    transition: none;
  }
}
</style>
