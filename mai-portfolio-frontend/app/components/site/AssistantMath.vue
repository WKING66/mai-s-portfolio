<script lang="ts">
// 仅在 AI 助手回答实际包含数学公式时按需挂载本组件并引入 KaTeX 样式与字体声明，
// 避免无公式页面与普通文本对话首屏携带 KaTeX CSS/JS 分包体积。
import 'katex/dist/katex.min.css'
import {
  computed,
  createStaticVNode,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
} from 'vue'
import { peekSafeKatexHtml, renderSafeKatexHtml } from '../../utils/markdown/katexRender'

/**
 * AI 助手受控 LaTeX/KaTeX 数学公式渲染组件：
 * - 仅接收纯文本 LaTeX 源码，绝不接受外部 HTML prop，也不使用 v-html；
 * - 复用共享安全渲染核心（trust:false、独立宏环境、白名单过滤、MATH_LIMITS 限额）；
 * - 渲染失败时优雅降级为转义后的 LaTeX 原文，块级公式就绪后通知外层维持贴底跟随。
 */
export default defineComponent({
  name: 'AssistantMath',
  props: {
    source: { type: String, required: true },
    raw: { type: String, required: true },
    block: { type: Boolean, default: false },
  },
  emits: ['layoutChange'],
  setup(props, { emit }) {
    const initialHtml = peekSafeKatexHtml(props.source, props.block)
    const renderedHtml = shallowRef<string | null>(initialHtml)
    const failed = ref(false)
    let renderRevision = 0
    let disposed = false

    const staticMath = computed(() =>
      renderedHtml.value ? createStaticVNode(renderedHtml.value, 1) : null,
    )

    async function renderFormula(source: string, block: boolean) {
      const currentRevision = ++renderRevision
      const cached = peekSafeKatexHtml(source, block)
      if (cached !== null) {
        renderedHtml.value = cached
        failed.value = false
        return
      }
      // 仅在尚未渲染过该节点时清除旧输出，避免流式无关重渲染期间闪烁原文。
      renderedHtml.value = null
      failed.value = false
      const safeHtml = await renderSafeKatexHtml(source, block)
      if (disposed || currentRevision !== renderRevision) {
        return
      }
      if (safeHtml === null) {
        renderedHtml.value = null
        failed.value = true
        return
      }
      renderedHtml.value = safeHtml
      failed.value = false
      await nextTick()
      if (!disposed && currentRevision === renderRevision) {
        emit('layoutChange')
      }
    }

    watch(
      [() => props.source, () => props.block],
      ([source, block]) => {
        void renderFormula(source, block)
      },
      { immediate: initialHtml === null },
    )

    onBeforeUnmount(() => {
      disposed = true
      renderRevision++
    })

    return () => {
      if (staticMath.value) {
        return h(
          'span',
          { class: ['assistant-math', props.block && 'assistant-math-block'] },
          [staticMath.value],
        )
      }
      if (failed.value) {
        return h(
          'span',
          {
            class: ['assistant-math-fallback', props.block && 'assistant-math-fallback-block'],
            title: '公式无法渲染，保留 LaTeX 原文',
          },
          props.raw,
        )
      }
      return h(
        'span',
        {
          class: ['assistant-math-pending', props.block && 'assistant-math-pending-block'],
          'aria-busy': 'true',
        },
        props.raw,
      )
    }
  },
})
</script>

<style scoped>
.assistant-math {
  color: inherit;
  overflow-wrap: normal;
  word-break: normal;
}

.assistant-math:not(.assistant-math-block) {
  display: inline;
}

.assistant-math :deep(.katex) {
  font-size: 1.06em;
  color: inherit;
  overflow-wrap: normal;
  word-break: normal;
}

.assistant-math-block {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  margin: 0.75em 0;
  padding: 0.3em 0.15em;
  scrollbar-width: thin;
  scrollbar-color: var(--site-border-accented) transparent;
}

.assistant-math-block :deep(.katex-display) {
  margin: 0;
  padding: 0.15em 2px;
  width: max-content;
  min-width: 100%;
}

.assistant-math-pending {
  color: var(--site-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  overflow-wrap: anywhere;
}

.assistant-math-pending-block {
  display: block;
  margin: 0.65em 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--site-bg-muted);
  border: 1px solid color-mix(in srgb, var(--site-line) 75%, transparent);
  white-space: pre-wrap;
  line-height: 1.6;
}

.assistant-math-fallback {
  color: var(--site-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  padding: 0.08em 0.35em;
  border-radius: 4px;
  background: var(--site-bg-muted);
  border: 1px solid color-mix(in srgb, var(--site-line) 80%, transparent);
  overflow-wrap: anywhere;
}

.assistant-math-fallback-block {
  display: block;
  margin: 0.65em 0;
  padding: 8px 10px;
  border-radius: 8px;
  white-space: pre-wrap;
  line-height: 1.6;
}
</style>
