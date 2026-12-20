import type { MermaidPalette } from '../markdown/blogMermaid'

const UI_THEME_TOKEN_NAMES = [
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
] as const

const SIDEBAR_ESCAPE_SELECTOR =
  '.assistant-panel, .assistant-history-popover, [role="menu"], [role="listbox"], .selection-tools'

const CHUNK_LOAD_ERROR_PATTERN =
  /chunkloaderror|loading chunk|failed to fetch dynamically imported module|importing a module script failed|networkerror/i

const CHINESE_TEXT_PATTERN = /[\u4e00-\u9fff]/

/** 从节点当前计算样式读取全站 Mermaid 语义配色，确保浅/深色主题与渲染结果一致。 */
export function readMermaidThemePalette(element: HTMLElement): MermaidPalette {
  const styles = getComputedStyle(element)
  return {
    background: styles.getPropertyValue('--site-bg').trim() || '#f4f7f6',
    surface: styles.getPropertyValue('--site-surface').trim() || '#ffffff',
    text: styles.getPropertyValue('--site-text').trim() || '#1f2d2b',
    primary: styles.getPropertyValue('--site-accent').trim() || '#36776d',
    border: styles.getPropertyValue('--site-line').trim() || '#d8e2dd',
  }
}

/** 收集 `--ui-*` 变量供 Teleport 放大层透传，避免脱离局部主题容器后颜色失真。 */
export function readMermaidFullscreenStyle(element: HTMLElement): Record<string, string> {
  const styles = getComputedStyle(element)
  const result: Record<string, string> = {}
  for (const name of UI_THEME_TOKEN_NAMES) {
    const value = styles.getPropertyValue('--ui-' + name).trim()
    if (value) {
      result['--ui-' + name] = value
    }
  }
  return result
}

/**
 * 规范化 Mermaid 渲染/分包异常为用户可读的简短中文提示。
 * 安全限额与消毒校验抛出的中文业务提示直接保留；底层解析或网络分包错误折叠为明确降级文案。
 */
export function formatMermaidFailure(cause: unknown): string {
  const rawMessage = cause instanceof Error ? cause.message.split('\n')[0]?.trim() || '' : ''
  if (!rawMessage) {
    return '图表暂时无法渲染，已保留源码。'
  }
  if (CHUNK_LOAD_ERROR_PATTERN.test(rawMessage)) {
    return '图表引擎加载失败，请检查网络后重试。'
  }
  if (CHINESE_TEXT_PATTERN.test(rawMessage)) {
    return rawMessage
  }
  return '图表语法解析失败，已保留源码。'
}

/**
 * 桌面端非模态全屏查看期间，若焦点位于 AI 侧边栏或其弹出菜单/划词条内，
 * 将 Esc 留给侧边栏和弹出层消费，避免误关左侧图表。
 */
export function shouldIgnoreDesktopMermaidEscape(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) {
    return false
  }
  return Boolean(target.closest(SIDEBAR_ESCAPE_SELECTOR))
}

/** 判断用户是否启用了系统级减弱动态效果偏好。 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}
