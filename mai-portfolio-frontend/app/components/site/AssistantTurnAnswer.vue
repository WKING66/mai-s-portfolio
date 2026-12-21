<script setup lang="ts">
import { computed, defineAsyncComponent, defineComponent, h, onBeforeUnmount, ref, watch } from 'vue'
import type { Component, ComponentPublicInstance, FunctionalComponent, VNodeChild } from 'vue'
import {
  filterReferencedCitations,
  formatCitationIndex,
  parseAnswerCitationSegments,
  resolveCitationItems,
} from '../../utils/site/assistantCitations'
import {
  collectAnswerMarkdownCitations,
  parseAnswerMarkdownNodes,
  type AnswerMarkdownNode,
  type AnswerMarkdownTag,
} from '../../utils/site/assistantMarkdown'

/**
 * 渲染单轮 AI 回答正文（安全 Markdown + 行内暖橙色脚注 [1]/[2]）与底部极简来源列表。
 * 正文脚注与底部来源按 sources 顺序严格一一对应；流式输出期间暂不展示底部来源列表，
 * 输出完成后仅展示正文中实际被引用的来源，点击脚注定位并短暂高亮来源行。
 */
const props = defineProps<{
  text: string
  sources: readonly string[]
  titles: Readonly<Record<string, string>>
  streaming?: boolean
  showCaret?: boolean
}>()

const emit = defineEmits<{
  navigate: []
  layoutChange: []
  reloadRenderer: []
}>()

// 仅在回答实际包含 Mermaid 围栏块时按需加载图表卡片与绘图引擎，普通文本回答保持零额外分包开销。
const MermaidCardLoading: FunctionalComponent<{ code: string }> = (loadingProps) =>
  h(
    'figure',
    { class: 'assistant-mermaid-boot', 'aria-busy': 'true', 'aria-label': 'Mermaid 图表加载中' },
    [
      h('figcaption', { class: 'assistant-mermaid-boot-head' }, '正在准备图表…'),
      h('pre', { class: 'assistant-mermaid-boot-code' }, [
        h('code', {}, loadingProps.code || 'mermaid ...'),
      ]),
    ],
  )

// 静态 ESM 卡片分块失败可能命中浏览器失败缓存或旧构建哈希 404，保留源码并提供整页刷新恢复入口。
const MermaidCardFallback: FunctionalComponent<{
  code: string
  onReloadRenderer?: () => void
}> = (fallbackProps) =>
  h('figure', { class: 'assistant-mermaid-boot', 'aria-label': 'Mermaid 源码' }, [
    h('figcaption', { class: 'assistant-mermaid-boot-head' }, 'Mermaid · 已降级为源码'),
    h('pre', { class: 'assistant-mermaid-boot-code' }, [h('code', {}, fallbackProps.code)]),
    h('div', { class: 'assistant-mermaid-boot-bar', role: 'status' }, [
      h('span', {}, '图表组件加载失败，已展示 Mermaid 源码。'),
      h(
        'button',
        {
          type: 'button',
          class: 'assistant-mermaid-boot-retry',
          onClick: () => fallbackProps.onReloadRenderer?.(),
        },
        '刷新页面恢复',
      ),
    ]),
  ])

const AssistantMermaidCard = defineAsyncComponent<Component>({
  loader: async () => {
    try {
      return await import('./AssistantMermaidCard.vue')
    } catch {
      return MermaidCardFallback
    }
  },
  loadingComponent: MermaidCardLoading,
  delay: 0,
})

// 仅在回答命中有效数学公式节点时按需加载公式组件与 KaTeX 样式，普通回答保持零额外分包开销。
const MathLoadingFallback: FunctionalComponent<{ raw: string; block: boolean }> = (loadingProps) =>
  h(
    'span',
    {
      class: ['assistant-math-pending', loadingProps.block && 'assistant-math-pending-block'],
      'aria-busy': 'true',
    },
    loadingProps.raw,
  )

const MathErrorFallback: FunctionalComponent<{ raw: string; block: boolean }> = (fallbackProps) =>
  h(
    'span',
    {
      class: ['assistant-math-fallback', fallbackProps.block && 'assistant-math-fallback-block'],
      title: '公式渲染组件加载失败，保留 LaTeX 原文',
    },
    fallbackProps.raw,
  )

const AssistantMath = defineAsyncComponent<Component>({
  loader: async () => {
    try {
      return await import('./AssistantMath.vue')
    } catch {
      return MathErrorFallback
    }
  },
  loadingComponent: MathLoadingFallback,
  delay: 0,
})

const HIGHLIGHT_DURATION_MS = 1_400
const INLINE_CARET_CONTAINERS = new Set<AnswerMarkdownTag>([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'ul',
  'ol',
])

const segments = computed(() => parseAnswerCitationSegments(props.text, props.sources))
const markdownNodes = computed(() =>
  parseAnswerMarkdownNodes(props.text, props.sources, {
    segments: segments.value,
    streaming: Boolean(props.streaming),
  }),
)
const renderedCitationSegments = computed(() =>
  collectAnswerMarkdownCitations(markdownNodes.value, props.sources),
)
const citations = computed(() => resolveCitationItems(props.sources, props.titles))
const visibleCitations = computed(() =>
  filterReferencedCitations(
    renderedCitationSegments.value,
    citations.value,
    Boolean(props.streaming),
  ),
)
const visibleCitationMap = computed(
  () => new Map(visibleCitations.value.map((item) => [item.index, item])),
)
const caretVisible = computed(() => props.showCaret ?? Boolean(props.streaming))

const highlightedIndex = ref<number | null>(null)
const rowElements = new Map<number, HTMLElement>()
let highlightTimer: ReturnType<typeof setTimeout> | undefined

function clearHighlight() {
  if (highlightTimer) {
    clearTimeout(highlightTimer)
    highlightTimer = undefined
  }
  highlightedIndex.value = null
}

watch([() => Boolean(props.streaming), () => props.sources.join('\0')], () => {
  clearHighlight()
})

function setSourceRowRef(index: number, element: Element | ComponentPublicInstance | null) {
  if (element instanceof HTMLElement) {
    rowElements.set(index, element)
  } else {
    rowElements.delete(index)
  }
}

function interactiveCitation(index: number) {
  return !props.streaming ? visibleCitationMap.value.get(index) : undefined
}

function citationLabel(index: number): string {
  const item = interactiveCitation(index)
  const displayIndex = formatCitationIndex(index)
  return item ? `定位至来源 ${displayIndex}：${item.title}` : `定位至来源 ${displayIndex}`
}

function focusCitation(index: number) {
  if (!interactiveCitation(index)) {
    return
  }
  const row = rowElements.get(index)
  if (!row) {
    return
  }
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  row.scrollIntoView({
    behavior: reducedMotion ? 'auto' : 'smooth',
    block: 'nearest',
  })
  highlightedIndex.value = index
  if (highlightTimer) {
    clearTimeout(highlightTimer)
  }
  highlightTimer = setTimeout(() => {
    highlightedIndex.value = null
    highlightTimer = undefined
  }, HIGHLIGHT_DURATION_MS)
}

function handleSourceClick(event: MouseEvent) {
  if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    emit('navigate')
  }
}

function createCaretVNode() {
  return h('span', { class: 'stream-caret', 'aria-hidden': 'true' })
}

function findLastNonBlankIndex(nodes: readonly AnswerMarkdownNode[]): number {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!
    if (node.kind === 'text' && !node.text.trim()) {
      continue
    }
    return i
  }
  return -1
}

function notifyLayoutChange() {
  emit('layoutChange')
}

function notifyReloadRenderer() {
  emit('reloadRenderer')
}

function renderMermaidNode(node: Extract<AnswerMarkdownNode, { kind: 'mermaid' }>): VNodeChild {
  return h(AssistantMermaidCard, {
    key: `mermaid-${node.index}`,
    code: node.code,
    closed: node.closed,
    streaming: Boolean(props.streaming),
    onLayoutChange: notifyLayoutChange,
    onReloadRenderer: notifyReloadRenderer,
  })
}

function renderMathNode(node: Extract<AnswerMarkdownNode, { kind: 'math' }>): VNodeChild {
  // 触发单条或整条回答防 DoS 上限时直接降级为转义原文，避免继续触发 KaTeX 异步分包与运算。
  if (node.overLimit) {
    return h(
      'span',
      {
        key: `math-limit-${node.index}`,
        class: ['assistant-math-fallback', node.block && 'assistant-math-fallback-block'],
        title: '公式超过安全渲染上限，保留 LaTeX 原文',
      },
      node.raw,
    )
  }
  return h(AssistantMath, {
    key: `math-${node.index}`,
    source: node.source,
    raw: node.raw,
    block: node.block,
    onLayoutChange: notifyLayoutChange,
  })
}

function renderMarkdownNode(
  node: AnswerMarkdownNode,
  key: number,
  attachCaret: boolean,
): VNodeChild {
  if (node.kind === 'text') {
    return node.text
  }
  if (node.kind === 'mermaid') {
    return renderMermaidNode(node)
  }
  if (node.kind === 'math') {
    return renderMathNode(node)
  }
  if (node.kind === 'citation') {
    const item = interactiveCitation(node.index)
    if (item) {
      return h(
        'button',
        {
          key: `cite-${key}-${node.index}`,
          type: 'button',
          class: 'cite-ref',
          'aria-label': citationLabel(node.index),
          title: item.title,
          onClick: () => focusCitation(node.index),
        },
        node.label,
      )
    }
    return h(
      'span',
      { key: `cite-${key}-${node.index}`, class: 'cite-ref cite-ref-static' },
      node.label,
    )
  }
  const children = renderMarkdownNodeList(node.children, attachCaret)
  return h(node.tag, { key: `el-${key}-${node.tag}`, ...node.attrs }, children)
}

function shouldSuppressTrailingCaret(lastNode: AnswerMarkdownNode | undefined): boolean {
  return lastNode?.kind === 'mermaid' && !lastNode.closed
}

function renderMarkdownNodeList(
  nodes: readonly AnswerMarkdownNode[],
  attachCaret: boolean,
): VNodeChild[] {
  if (!attachCaret) {
    return nodes.map((node, index) => renderMarkdownNode(node, index, false))
  }
  const lastIndex = findLastNonBlankIndex(nodes)
  const lastNode = lastIndex >= 0 ? nodes[lastIndex] : undefined
  if (lastNode?.kind === 'element' && INLINE_CARET_CONTAINERS.has(lastNode.tag)) {
    return nodes.map((node, index) => renderMarkdownNode(node, index, index === lastIndex))
  }
  const rendered = nodes.map((node, index) => renderMarkdownNode(node, index, false))
  if (!shouldSuppressTrailingCaret(lastNode)) {
    rendered.push(createCaretVNode())
  }
  return rendered
}

const MarkdownAnswerContent = defineComponent({
  name: 'MarkdownAnswerContent',
  render() {
    return renderMarkdownNodeList(markdownNodes.value, caretVisible.value)
  },
})

onBeforeUnmount(() => {
  clearHighlight()
  rowElements.clear()
})
</script>

<template>
  <div
    v-if="markdownNodes.length || caretVisible"
    class="stream-content"
    data-assistant-source-type="assistant"
    data-assistant-source-title="AI对话回复"
  >
    <MarkdownAnswerContent />
  </div>

  <section
    v-if="visibleCitations.length"
    class="source-section"
    aria-label="参考来源"
    data-assistant-source-type="assistant"
    data-assistant-source-title="参考来源"
  >
    <div class="source-head">
      <span>来源</span>
      <span class="source-count">引用 {{ visibleCitations.length }} 条</span>
    </div>
    <ol class="source-list">
      <li
        v-for="item in visibleCitations"
        :key="item.slug"
        :ref="(el) => setSourceRowRef(item.index, el)"
        class="source-item"
      >
        <NuxtLink
          :to="item.href"
          class="source-row"
          :class="{ 'is-highlight': highlightedIndex === item.index }"
          @click="handleSourceClick"
        >
          <span class="source-idx">{{ item.displayIndex }}</span>
          <span class="source-title">{{ item.title }}</span>
          <span class="source-type">{{ item.typeLabel }}</span>
        </NuxtLink>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.stream-content {
  line-height: 1.85;
  margin: 12px 0;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.stream-content :deep(:is(p, ul, ol, pre, blockquote, table, hr)) {
  margin: 0.65em 0;
}

.stream-content :deep(:is(h1, h2, h3, h4, h5, h6)) {
  margin: 0.9em 0 0.45em;
  font-weight: 650;
  line-height: 1.45;
  color: var(--site-text);
}

.stream-content :deep(h1) {
  font-size: 1.15em;
}

.stream-content :deep(h2) {
  font-size: 1.08em;
}

.stream-content :deep(:is(h3, h4, h5, h6)) {
  font-size: 1em;
}

.stream-content :deep(:first-child) {
  margin-top: 0;
}

.stream-content :deep(:last-child) {
  margin-bottom: 0;
}

.stream-content :deep(:is(strong, b)) {
  font-weight: 650;
  color: var(--site-text);
}

.stream-content :deep(:is(em, i)) {
  font-style: italic;
}

.stream-content :deep(ul),
.stream-content :deep(ol) {
  padding-inline-start: 1.35em;
}

.stream-content :deep(ul) {
  list-style: disc;
}

.stream-content :deep(ol) {
  list-style: decimal;
}

.stream-content :deep(li) {
  margin: 0.25em 0;
}

.stream-content :deep(li > :is(ul, ol)) {
  margin: 0.25em 0;
}

.stream-content :deep(code) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  padding: 0.12em 0.4em;
  border-radius: 4px;
  background: var(--site-bg-muted);
  border: 1px solid color-mix(in srgb, var(--site-line) 75%, transparent);
}

.stream-content :deep(pre) {
  overflow-x: auto;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--site-bg-muted);
  border: 1px solid var(--site-line);
  line-height: 1.6;
}

.stream-content :deep(pre code) {
  display: block;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-size: 0.84em;
  white-space: pre;
}

.stream-content :deep(blockquote) {
  padding: 2px 0 2px 12px;
  border-inline-start: 2px solid var(--site-accent);
  color: var(--site-muted);
}

.stream-content :deep(a) {
  color: var(--site-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.stream-content :deep(a:hover),
.stream-content :deep(a:focus-visible) {
  color: var(--site-primary-hover);
}

.stream-content :deep(hr) {
  border: 0;
  border-top: 1px solid var(--site-line);
}

.stream-content :deep(table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.9em;
}

.stream-content :deep(:is(th, td)) {
  padding: 6px 8px;
  border: 1px solid var(--site-line);
  text-align: start;
}

.stream-content :deep(th) {
  background: var(--site-bg-muted);
  font-weight: 600;
}

.stream-content :deep(.stream-caret) {
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 3px;
  vertical-align: -0.1em;
  background: var(--site-accent);
  animation: caret-blink 1s steps(2) infinite;
}

.stream-content :deep(.cite-ref) {
  display: inline;
  border: 0;
  background: transparent;
  color: var(--site-cite);
  font-size: 0.6875rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  vertical-align: super;
  line-height: 1;
  padding: 1px 3px;
  margin-left: 1px;
  border-radius: 4px;
  cursor: pointer;
  transition: background-color 140ms ease;
}

.stream-content :deep(.cite-ref-static) {
  cursor: inherit;
}

.stream-content :deep(button.cite-ref:hover),
.stream-content :deep(button.cite-ref:focus-visible) {
  background: color-mix(in srgb, var(--site-cite) 14%, transparent);
}

.stream-content :deep(button.cite-ref:focus-visible) {
  outline: 2px solid var(--site-cite);
  outline-offset: 1px;
}

.stream-content :deep(.assistant-mermaid-boot) {
  margin: 12px 0;
  border-radius: 11px;
  border: 1px solid var(--site-line);
  background: var(--site-surface);
  overflow: hidden;
}

.stream-content :deep(.assistant-mermaid-boot-head) {
  padding: 7px 12px;
  border-bottom: 1px solid var(--site-line);
  background: color-mix(in srgb, var(--site-bg-muted) 55%, var(--site-surface));
  font-size: 12px;
  font-weight: 600;
  color: var(--site-text);
}

.stream-content :deep(.assistant-mermaid-boot-code) {
  margin: 0;
  border: 0;
  border-radius: 0;
  background: var(--site-bg-muted);
  max-height: 180px;
  font-size: 11.5px;
}

.stream-content :deep(.assistant-mermaid-boot-bar) {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--site-line);
  font-size: 11.5px;
  color: var(--site-muted);
}

.stream-content :deep(.assistant-mermaid-boot-retry) {
  padding: 3px 9px;
  border: 1px solid var(--site-border-accented);
  border-radius: 6px;
  background: var(--site-surface);
  color: var(--site-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.stream-content :deep(.assistant-mermaid-boot-retry:hover),
.stream-content :deep(.assistant-mermaid-boot-retry:focus-visible) {
  border-color: var(--site-accent);
  background: color-mix(in srgb, var(--site-accent) 10%, var(--site-surface));
}

/* 异步公式分包加载前或超限降级时复用一致的回退样式，不依赖 KaTeX 样式加载。 */
.stream-content :deep(.assistant-math-pending) {
  color: var(--site-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  overflow-wrap: anywhere;
}

.stream-content :deep(.assistant-math-pending-block) {
  display: block;
  margin: 0.65em 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--site-bg-muted);
  border: 1px solid color-mix(in srgb, var(--site-line) 75%, transparent);
  white-space: pre-wrap;
  line-height: 1.6;
}

.stream-content :deep(.assistant-math-fallback) {
  color: var(--site-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  padding: 0.08em 0.35em;
  border-radius: 4px;
  background: var(--site-bg-muted);
  border: 1px solid color-mix(in srgb, var(--site-line) 80%, transparent);
  overflow-wrap: anywhere;
}

.stream-content :deep(.assistant-math-fallback-block) {
  display: block;
  margin: 0.65em 0;
  padding: 8px 10px;
  border-radius: 8px;
  white-space: pre-wrap;
  line-height: 1.6;
}

.source-section {
  margin-top: 8px;
  border-top: 1px solid var(--site-line);
  padding-top: 10px;
}

.source-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.75rem;
  color: var(--site-muted);
  padding-bottom: 9px;
  border-bottom: 1px solid color-mix(in srgb, var(--site-line) 65%, transparent);
}

.source-count {
  font-variant-numeric: tabular-nums;
}

.source-list {
  list-style: none;
  margin: 0;
  padding: 4px 0 0;
  display: flex;
  flex-direction: column;
}

.source-item {
  margin: 0;
  padding: 0;
}

.source-row {
  display: grid;
  grid-template-columns: 30px minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 10px;
  width: calc(100% + 16px);
  margin-inline: -8px;
  padding: 9px 8px;
  border-radius: 6px;
  background: transparent;
  text-decoration: none;
  transition: background-color 150ms ease;
}

.source-row:hover,
.source-row:focus-visible {
  background: color-mix(in srgb, var(--site-text) 5%, transparent);
}

.source-row.is-highlight {
  background: color-mix(in srgb, var(--site-cite) 13%, transparent);
}

.source-idx {
  font-size: 0.78125rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--site-cite);
}

.source-title {
  font-size: 0.84375rem;
  color: var(--site-text);
  line-height: 1.5;
  min-width: 0;
  overflow-wrap: anywhere;
}

.source-type {
  font-size: 0.75rem;
  color: var(--site-muted);
  white-space: nowrap;
}

@keyframes caret-blink {
  50% {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .stream-content :deep(.stream-caret),
  .stream-content :deep(.cite-ref),
  .source-row {
    animation: none;
    transition: none;
  }
}
</style>
