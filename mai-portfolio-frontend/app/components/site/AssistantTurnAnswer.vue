<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { ComponentPublicInstance } from 'vue'
import {
  filterReferencedCitations,
  formatCitationIndex,
  parseAnswerCitationSegments,
  resolveCitationItems,
} from '../../utils/site/assistantCitations'

/**
 * 渲染单轮 AI 回答正文、行内暖橙色脚注 [1]/[2] 与底部极简来源列表。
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
}>()

const HIGHLIGHT_DURATION_MS = 1_400

const segments = computed(() => parseAnswerCitationSegments(props.text, props.sources))
const citations = computed(() => resolveCitationItems(props.sources, props.titles))
const visibleCitations = computed(() =>
  filterReferencedCitations(segments.value, citations.value, Boolean(props.streaming)),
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

onBeforeUnmount(() => {
  clearHighlight()
  rowElements.clear()
})
</script>

<template>
  <p v-if="segments.length || caretVisible" class="stream-content">
    <template v-for="(segment, idx) in segments" :key="idx">
      <template v-if="segment.kind === 'text'">{{ segment.text }}</template>
      <button
        v-else-if="interactiveCitation(segment.index)"
        type="button"
        class="cite-ref"
        :aria-label="citationLabel(segment.index)"
        :title="interactiveCitation(segment.index)?.title"
        @click="focusCitation(segment.index)"
      >
        {{ segment.label }}
      </button>
      <span v-else class="cite-ref cite-ref-static">{{ segment.label }}</span>
    </template>
    <span v-if="caretVisible" class="stream-caret" aria-hidden="true" />
  </p>

  <section v-if="visibleCitations.length" class="source-section" aria-label="参考来源">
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
  white-space: pre-wrap;
  line-height: 1.9;
  margin: 12px 0;
}

.stream-caret {
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 3px;
  vertical-align: -0.1em;
  background: var(--site-accent);
  animation: caret-blink 1s steps(2) infinite;
}

.cite-ref {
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

.cite-ref-static {
  cursor: inherit;
}

button.cite-ref:hover,
button.cite-ref:focus-visible {
  background: color-mix(in srgb, var(--site-cite) 14%, transparent);
}

button.cite-ref:focus-visible {
  outline: 2px solid var(--site-cite);
  outline-offset: 1px;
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
  .stream-caret,
  .cite-ref,
  .source-row {
    animation: none;
    transition: none;
  }
}
</style>
