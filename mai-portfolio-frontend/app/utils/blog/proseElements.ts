import { h, type FunctionalComponent } from 'vue'

const CELL_ALIGN_CLASS: Record<string, string> = {
  left: 'text-start',
  center: 'text-center',
  right: 'text-end',
}

const CODE_COLOR_CLASS: Record<string, string> = {
  primary: 'border border-primary/25 bg-primary/10 text-primary',
  secondary: 'border border-secondary/25 bg-secondary/10 text-secondary',
  success: 'border border-success/25 bg-success/10 text-success',
  info: 'border border-info/25 bg-info/10 text-info',
  warning: 'border border-warning/25 bg-warning/10 text-warning',
  error: 'border border-error/25 bg-error/10 text-error',
  neutral: 'border border-muted text-highlighted bg-muted',
}

/**
 * 构建零状态、零 Proxy 的静态正文函数式元素，复用 @nuxt/ui Prose 默认类名，
 * 避免每段文字/列表项/单元格在 SSR 热路径创建组件实例与运行 tailwind-variants。
 */
function staticProseElement(
  tag: string,
  baseClass: string,
  voidElement = false,
): FunctionalComponent {
  const render: FunctionalComponent = (_props, { attrs, slots }) => {
    const { class: incomingClass, ...rest } = attrs
    const mergedClass = incomingClass ? [baseClass, incomingClass] : baseClass
    const nextAttrs = { ...rest, class: mergedClass }
    if (voidElement) {
      return h(tag, nextAttrs)
    }
    return h(tag, nextAttrs, slots.default?.())
  }
  render.inheritAttrs = false
  render.displayName = `BlogProse_${tag}`
  return render
}

function tableCellElement(tag: 'th' | 'td', baseClass: string): FunctionalComponent {
  const render: FunctionalComponent = (_props, { attrs, slots }) => {
    const { align, class: incomingClass, ...rest } = attrs
    const alignClass =
      typeof align === 'string' && CELL_ALIGN_CLASS[align]
        ? CELL_ALIGN_CLASS[align]
        : CELL_ALIGN_CLASS.left
    return h(tag, { ...rest, class: [baseClass, alignClass, incomingClass] }, slots.default?.())
  }
  render.inheritAttrs = false
  render.displayName = `BlogProse_${tag}`
  return render
}

const BlogProseTable: FunctionalComponent = (_props, { attrs, slots }) => {
  const { class: incomingClass, ...rest } = attrs
  return h(
    'div',
    {
      class: [
        'relative my-5 overflow-x-auto rounded-md outline-primary/25 focus-visible:outline-3',
        incomingClass,
      ],
    },
    [
      h(
        'table',
        { ...rest, class: 'w-full border-separate border-spacing-0 rounded-md' },
        slots.default?.(),
      ),
    ],
  )
}
BlogProseTable.inheritAttrs = false
BlogProseTable.displayName = 'BlogProse_table'

const BlogProseCode: FunctionalComponent = (_props, { attrs, slots }) => {
  const { lang: _lang, color, class: incomingClass, ...rest } = attrs
  const normalizedClass =
    typeof incomingClass === 'string' ? incomingClass.replaceAll(',', ' ') : incomingClass
  const colorClass =
    typeof color === 'string' && CODE_COLOR_CLASS[color]
      ? CODE_COLOR_CLASS[color]
      : CODE_COLOR_CLASS.neutral
  return h(
    'code',
    {
      ...rest,
      class: [
        'px-1.5 py-0.5 text-sm font-mono font-medium rounded-md inline-block',
        colorClass,
        normalizedClass,
      ],
    },
    slots.default?.(),
  )
}
BlogProseCode.inheritAttrs = false
BlogProseCode.displayName = 'BlogProse_code'

/**
 * 公开与预览正文静态标签映射；strong/em/tbody 本身无额外类名，交由 Comark 直出原生标签。
 */
export const BLOG_PROSE_COMPONENTS = {
  p: staticProseElement('p', 'my-5 leading-7 text-pretty'),
  h1: staticProseElement(
    'h1',
    'text-4xl text-highlighted font-bold mb-8 scroll-mt-[calc(45px+var(--ui-header-height))] lg:scroll-mt-(--ui-header-height)',
  ),
  h2: staticProseElement(
    'h2',
    'relative text-2xl text-highlighted font-bold mt-12 mb-6 scroll-mt-[calc(48px+45px+var(--ui-header-height))] lg:scroll-mt-[calc(48px+var(--ui-header-height))] [&>a]:rounded-sm [&>a]:outline-primary/25 [&>a]:focus-visible:outline-3 [&>a>code]:border-dashed hover:[&>a>code]:border-primary hover:[&>a>code]:text-primary [&>a>code]:text-xl/7 [&>a>code]:font-bold [&>a>code]:transition-colors',
  ),
  h3: staticProseElement(
    'h3',
    'relative text-xl text-highlighted font-bold mt-8 mb-3 scroll-mt-[calc(32px+45px+var(--ui-header-height))] lg:scroll-mt-[calc(32px+var(--ui-header-height))] [&>a]:rounded-sm [&>a]:outline-primary/25 [&>a]:focus-visible:outline-3 [&>a>code]:border-dashed hover:[&>a>code]:border-primary hover:[&>a>code]:text-primary [&>a>code]:text-lg/6 [&>a>code]:font-bold [&>a>code]:transition-colors',
  ),
  h4: staticProseElement(
    'h4',
    'text-lg text-highlighted font-bold mt-6 mb-2 scroll-mt-[calc(24px+45px+var(--ui-header-height))] lg:scroll-mt-[calc(24px+var(--ui-header-height))] [&>a]:rounded-sm [&>a]:outline-primary/25 [&>a]:focus-visible:outline-3',
  ),
  ol: staticProseElement('ol', 'list-decimal ps-6 my-5 marker:text-muted'),
  ul: staticProseElement('ul', 'list-disc ps-6 my-5 marker:text-(--ui-border-accented)'),
  li: staticProseElement('li', 'my-1.5 ps-1.5 leading-7 [&>ul]:my-0'),
  blockquote: staticProseElement('blockquote', 'border-s-4 border-accented ps-4 italic'),
  hr: staticProseElement('hr', 'border-t border-default my-12', true),
  table: BlogProseTable,
  thead: staticProseElement('thead', 'bg-muted'),
  tr: staticProseElement(
    'tr',
    '[&:first-child>th:first-child]:rounded-ss-md [&:first-child>th:last-child]:rounded-se-md [&:last-child>td:first-child]:rounded-es-md [&:last-child>td:last-child]:rounded-ee-md',
  ),
  th: tableCellElement(
    'th',
    'py-3 px-4 font-semibold text-sm border-e border-b first:border-s border-t border-muted',
  ),
  td: tableCellElement(
    'td',
    'py-3 px-4 text-sm align-top border-e border-b first:border-s border-muted [&_code]:text-xs/5 [&_p]:my-0 [&_p]:leading-6 [&_ul]:my-0 [&_ol]:my-0 [&_ul]:ps-4.5 [&_ol]:ps-4.5 [&_li]:leading-6 [&_li]:my-0.5',
  ),
  code: BlogProseCode,
} as const
