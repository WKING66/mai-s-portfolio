import {
  computed,
  defineAsyncComponent,
  defineComponent,
  h,
  type Component,
  type PropType,
  type StyleValue,
} from 'vue'
import { useClipboard } from '@vueuse/core'

/** 提取 Comark 节点中的纯文本，仅在组件分块加载失败兜底时使用。 */
export function readingNodeText(node: unknown): string {
  if (typeof node === 'string') {
    return node
  }
  if (!Array.isArray(node)) {
    return ''
  }
  let text = ''
  for (const child of node.slice(2)) {
    text += readingNodeText(child)
  }
  return text
}

/** 代码块兜底优先读取解析器投影的 code 字段，缺失时回退到原始 AST。 */
export function readingCodeSource(input: { code?: unknown; __node?: unknown }): string {
  return typeof input.code === 'string' ? input.code : readingNodeText(input.__node)
}

/** Mermaid 兜底读取节点 content 属性，缺失时回退到原始 AST。 */
export function readingMermaidSource(input: { content?: unknown; __node?: unknown }): string {
  return typeof input.content === 'string' ? input.content : readingNodeText(input.__node)
}

/** 异步阅读组件在分块加载失败时回退到常驻安全组件，原节点属性继续传入兜底组件。 */
export function defineAsyncReadingComponent(
  loader: () => Promise<Component | { default: Component }>,
  fallback: Component,
) {
  return defineAsyncComponent(async () => {
    try {
      return await loader()
    } catch {
      return fallback
    }
  })
}

function copyButton(label: string, copied: boolean, onCopy: () => void) {
  return h(
    'button',
    {
      type: 'button',
      class: 'cursor-pointer rounded-md border border-default px-2 py-1 text-xs',
      'aria-label': label,
      onClick: onCopy,
    },
    copied ? '已复制' : '复制',
  )
}

// 兜底组件必须静态可用；只渲染 Vue 文本节点，绝不解释 Markdown 或执行源码。
export const BlogCodeBlockFallback = defineComponent({
  name: 'BlogCodeBlockFallback',
  inheritAttrs: false,
  props: {
    __node: { type: [Array, Object] as PropType<unknown>, default: undefined },
    code: { type: String, default: undefined },
    language: { type: String, default: undefined },
    filename: { type: String, default: undefined },
    style: { type: [String, Object, Array] as PropType<StyleValue>, default: undefined },
  },
  setup(props) {
    const source = computed(() => readingCodeSource(props))
    const label = computed(() => props.filename?.trim() || props.language?.trim() || '代码')
    const { copy, copied } = useClipboard({ legacy: true })
    return () =>
      h(
        'section',
        {
          class: 'blog-code blog-code-fallback my-6 rounded-xl border border-default',
          style: props.style,
          'data-highlight': 'fallback',
          // 服务端分块正常渲染后客户端分块失败时，允许 Vue 用纯文本兜底替换原节点。
          'data-allow-mismatch': '',
          'aria-label': '代码块（纯文本）',
        },
        [
          h(
            'div',
            {
              class:
                'blog-code-toolbar flex min-w-0 flex-wrap items-center gap-2 rounded-t-xl border-b border-default px-3 py-2',
            },
            [
              h(
                'span',
                { class: 'min-w-[min(8rem,100%)] flex-1 truncate text-sm', title: label.value },
                label.value,
              ),
              copyButton('复制 ' + label.value, copied.value, () => void copy(source.value)),
            ],
          ),
          h(
            'p',
            {
              class: 'border-b border-default px-3 py-2 text-xs text-muted',
              role: 'status',
            },
            '代码块组件未能加载，已显示完整纯文本源码。',
          ),
          h('div', { class: 'blog-code-viewport' }, [
            h(
              'pre',
              {
                class: 'm-0 max-w-full overflow-x-auto p-4 text-sm',
                tabindex: 0,
                'aria-label': label.value + '代码内容（纯文本）',
              },
              [h('code', {}, source.value)],
            ),
          ]),
        ],
      )
  },
})

export const BlogMermaidFallback = defineComponent({
  name: 'BlogMermaidFallback',
  inheritAttrs: false,
  props: {
    __node: { type: [Array, Object] as PropType<unknown>, default: undefined },
    content: { type: String, default: undefined },
  },
  setup(props) {
    const source = computed(() => readingMermaidSource(props))
    const { copy, copied } = useClipboard({ legacy: true })
    return () =>
      h(
        'section',
        {
          class:
            'blog-mermaid blog-mermaid-fallback my-6 min-w-0 overflow-hidden rounded-xl border border-default',
          'data-allow-mismatch': '',
          'aria-label': 'Mermaid 图表源码',
        },
        [
          h(
            'div',
            {
              class: 'flex flex-wrap items-center gap-2 border-b border-default px-3 py-2 text-sm',
            },
            [
              h('span', { class: 'mr-auto font-medium' }, 'Mermaid'),
              copyButton('复制 Mermaid 源码', copied.value, () => void copy(source.value)),
            ],
          ),
          h(
            'p',
            {
              class: 'border-b border-default px-3 py-2 text-xs text-muted',
              role: 'status',
            },
            '图表组件未能加载，已显示完整纯文本源码。',
          ),
          h('pre', { class: 'blog-mermaid-source m-0 max-w-full overflow-x-auto p-4 text-xs' }, [
            h('code', {}, source.value),
          ]),
        ],
      )
  },
})
