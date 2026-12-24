<script setup lang="ts">
import type { ElementNode, Node } from 'comark'
import { h, type StyleValue, type VNodeChild } from 'vue'
import { textContent } from 'comark/utils'
import { useClipboard } from '@vueuse/core'
import { CODE_THEMES, CODE_FOLD, codeLabel, type CodeTheme } from '../../constants/codeThemes'
defineOptions({ inheritAttrs: false })
const props = defineProps<{
  // Comark 注入的属性名是固定协议，保留与正文 AST 的映射。
  // eslint-disable-next-line vue/prop-name-casing
  __node?: ElementNode
  code?: string
  language?: string
  filename?: string
  style?: StyleValue
}>()
const theme = ref<CodeTheme>('follow')
const label = computed(() => codeLabel(props.filename, props.language))
const source = computed(() => props.code ?? (props.__node ? textContent(props.__node) : ''))
const expanded = ref(false)
const isLongCodeBlock = computed(() => source.value.split(/\r?\n/).length > CODE_FOLD.threshold)
const codeViewport = useTemplateRef<HTMLElement>('codeViewport')
const highlighted = shallowRef<ElementNode>()
const coloredNodes = shallowRef<Node[]>([])
const remainingSource = ref(source.value)
let controller: AbortController | undefined
let frame = 0
let painting = false
let mounted = false
let nextNode = 0
let offset = 0
let prepared: Node[] = []
function renderToken(node: Node): VNodeChild {
  if (typeof node === 'string') {
    return node
  }
  // 只渲染高亮器生成的 span 和文本，既不解释 Markdown，也不使用 HTML 注入。
  return h('span', node[1], (node.slice(2) as Node[]).map(renderToken))
}
const CodeContent = () =>
  h('code', {}, [...coloredNodes.value.map(renderToken), remainingSource.value])
function selectionInCode() {
  const selection = window.getSelection()
  return Boolean(
    selection &&
    !selection.isCollapsed &&
    selection.rangeCount &&
    codeViewport.value &&
    selection.getRangeAt(0).intersectsNode(codeViewport.value),
  )
}
function schedulePaint() {
  if (!frame && nextNode < prepared.length) {
    frame = requestAnimationFrame(paintNext)
  }
}
function paintNext() {
  frame = 0
  // 阅读者正在拖选/复制时保留文本 DOM，选区释放后再继续补颜色。
  if (painting || selectionInCode()) {
    return
  }
  const end = Math.min(nextNode + 200, prepared.length)
  for (; nextNode < end; nextNode++) {
    offset += textContent(prepared[nextNode]!).length
  }
  coloredNodes.value = prepared.slice(0, nextNode)
  remainingSource.value = source.value.slice(offset)
  schedulePaint()
}
function pointerDown() {
  painting = true
  if (isLongCodeBlock.value) {
    expanded.value = true
  }
}
function pointerUp() {
  painting = false
  schedulePaint()
}
async function prepareHighlight() {
  controller?.abort()
  cancelAnimationFrame(frame)
  frame = 0
  nextNode = offset = 0
  prepared = []
  highlighted.value = undefined
  coloredNodes.value = []
  remainingSource.value = source.value
  const current = new AbortController()
  controller = current
  try {
    // 首帧完整纯文本可见后才请求后台高亮，不延迟正文的首次交付。
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    if (current.signal.aborted) {
      return
    }
    // 仅在已挂载代码块确实需要高亮时加载 Worker 客户端与高亮引擎，避免代码块/纯文本文章首屏预载。
    const { highlightCodeInWorker } = await import('../../utils/markdown/code/codeHighlightClient')
    if (current.signal.aborted) {
      return
    }
    const result = await highlightCodeInWorker(source.value, props.language || '', current.signal)
    if (current.signal.aborted) {
      return
    }
    highlighted.value = markRaw(result)
    const code = result[2] as ElementNode
    // 行容器不携带颜色；展开成 token 批次，单个很长的行也不会一次挂载全部颜色节点。
    prepared = (code.slice(2) as Node[]).flatMap((node) =>
      Array.isArray(node) &&
      node[0] === 'span' &&
      String(node[1].className) === 'line' &&
      Object.keys(node[1]).length === 1
        ? (node.slice(2) as Node[])
        : [node],
    )
    schedulePaint()
  } catch {
    /* 下载或分词失败仍保留已可见的完整源码。 */
  }
}
watch([source, () => props.language], () => {
  if (mounted) {
    void prepareHighlight()
  }
})
onMounted(() => {
  mounted = true
  document.addEventListener('selectionchange', schedulePaint)
  document.addEventListener('pointerup', pointerUp)
  void prepareHighlight()
})
onBeforeUnmount(() => {
  controller?.abort()
  cancelAnimationFrame(frame)
  document.removeEventListener('selectionchange', schedulePaint)
  document.removeEventListener('pointerup', pointerUp)
})
// 只切换代码视口高度，保留完整源码和高亮节点；收起时按原阅读位置做必要校正。
async function toggleCode() {
  const top = codeViewport.value?.getBoundingClientRect().top ?? 0
  expanded.value = !expanded.value
  await nextTick()
  if (!expanded.value && top < 96 && codeViewport.value) {
    window.scrollTo({
      top: codeViewport.value.getBoundingClientRect().top + scrollY - 96,
      behavior: 'instant',
    })
  }
}
const { copy, copied } = useClipboard({ legacy: true })
</script>

<template>
  <div
    class="blog-code my-6 rounded-xl border border-default"
    :data-code-theme="theme"
    :data-highlight="highlighted ? highlighted[1]['data-highlight'] || 'ready' : 'pending'"
    :style="[props.style, highlighted?.[1].style as StyleValue]"
  >
    <!-- 使用原生 select/button 与内联 SVG 替代 Reka UI USelect/UButton/ProsePre，消除代码块 SSR 热路径组件开销与 Portal 水合风险。 -->
    <div
      class="blog-code-toolbar flex min-w-0 flex-wrap items-center gap-2 rounded-t-xl border-b border-default px-3 py-2"
    >
      <svg
        class="size-4 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M10 12.5 8 15l2 2.5" />
        <path d="m14 12.5 2 2.5-2 2.5" />
        <path d="M14 2v4a2 2 0 0 0 2 2h4" />
        <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" />
      </svg>
      <span class="min-w-[min(8rem,100%)] flex-1 truncate text-sm" :title="label">{{ label }}</span>
      <span class="relative inline-flex w-32 max-w-[calc(100%-2.5rem)] shrink-0 items-center">
        <select
          v-model="theme"
          class="blog-code-theme-select w-full cursor-pointer appearance-none truncate rounded-lg py-1 ps-2 pe-7 text-xs/4 ring ring-inset transition-colors"
          :aria-label="label + '代码主题'"
        >
          <option v-for="item in CODE_THEMES" :key="item.value" :value="item.value">
            {{ item.label }}
          </option>
        </select>
        <svg
          class="pointer-events-none absolute end-2 size-4 shrink-0 opacity-75"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </span>
      <button
        v-if="isLongCodeBlock"
        type="button"
        class="blog-code-btn inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors"
        :aria-expanded="expanded"
        @click="toggleCode"
      >
        <svg
          class="size-4 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path :d="expanded ? 'm18 15-6-6-6 6' : 'm6 9 6 6 6-6'" />
        </svg>
        <span class="truncate">{{ expanded ? '收起代码' : '展开全部代码' }}</span>
      </button>
      <button
        type="button"
        class="blog-code-btn blog-code-btn-outline inline-flex size-6 cursor-pointer items-center justify-center rounded-lg p-1 text-xs font-medium ring ring-inset transition-colors"
        :aria-label="'复制 ' + label"
        @click="copy(source)"
      >
        <svg
          v-if="copied"
          class="size-4 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m12 15 2 2 4-4" />
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
        </svg>
        <svg
          v-else
          class="size-4 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
        </svg>
      </button>
    </div>
    <div
      ref="codeViewport"
      class="blog-code-viewport"
      :data-code-collapsed="isLongCodeBlock && !expanded"
      :style="{ '--code-preview-lines': CODE_FOLD.previewLines }"
      @pointerdown="pointerDown"
      @document-search-reveal="expanded = true"
    >
      <div class="group relative my-0 overflow-hidden rounded-b-xl">
        <pre
          tabindex="0"
          :aria-label="label + '代码内容'"
          class="group m-0 overflow-x-auto rounded-none border-0 bg-transparent px-4 py-3 font-mono text-sm/6 outline-primary/25 focus-visible:outline-3"
        ><CodeContent /></pre>
      </div>
    </div>
  </div>
</template>
