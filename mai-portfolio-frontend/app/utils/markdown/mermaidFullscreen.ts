/**
 * 全站 Mermaid 全屏查看互斥协调器。
 * 文章正文（BlogMermaid）与 AI 助手（AssistantMermaidCard）均使用非模态放大层，
 * 通过此轻量状态保证任意时刻最多只打开一个全屏图表，切换时静默关闭旧实例而不抢夺焦点。
 */
interface FullscreenOwner {
  readonly id: string
  readonly close: () => void
}

let activeFullscreenOwner: FullscreenOwner | null = null

/** 声明当前图表为全屏展示持有者；若已有其他图表处于全屏态，则先关闭旧实例。 */
export function claimMermaidFullscreen(id: string, close: () => void): void {
  const previous = activeFullscreenOwner
  activeFullscreenOwner = { id, close }
  if (previous && previous.id !== id) {
    previous.close()
  }
}

/** 释放当前图表的全屏持有权；仅当自己仍是活动持有者时清空，避免误清已切换的新实例。 */
export function releaseMermaidFullscreen(id: string): void {
  if (activeFullscreenOwner?.id === id) {
    activeFullscreenOwner = null
  }
}

/** 判断指定实例当前是否仍持有全屏展示权（用于区分主动关闭与被其他图表互斥替换）。 */
export function isMermaidFullscreenOwner(id: string): boolean {
  return activeFullscreenOwner?.id === id
}
