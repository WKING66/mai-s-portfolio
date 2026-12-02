import type { KnowledgeWorkspaceSection } from '../../composables/useAdminKnowledge'

export interface KnowledgeWorkspaceSectionMeta {
  id: KnowledgeWorkspaceSection
  anchorId: 'knowledge-overview' | 'knowledge-list'
  label: string
}

/** 知识与索引工作台的页内分区定义，供吸顶导航和路由锚点解析共用。 */
export const KNOWLEDGE_WORKSPACE_SECTIONS: readonly KnowledgeWorkspaceSectionMeta[] = [
  { id: 'overview', anchorId: 'knowledge-overview', label: '索引总览' },
  { id: 'list', anchorId: 'knowledge-list', label: '文档索引列表' },
] as const

export interface WorkspaceScrollMetrics {
  listTop: number
  stickyOffset: number
  scrollY: number
  innerHeight: number
  scrollHeight: number
  /** 点击或锚点跳转触达受 maxScrollTop 约束的列表位置时，记录受限目标分区。 */
  clampedSection?: KnowledgeWorkspaceSection | null
}

export interface WorkspaceHashScrollContext {
  hash: string
  currentPath: string
  historyState: unknown
  navigationType?: string
  savedSnapshotRaw?: string | null
  /** 当前浏览器文档是否已完成过首屏恢复判定，避免旧刷新快照阻断后续站内返回。 */
  initialLoadHandled: boolean
}

/** 将路由 hash 规范化为工作台分区标识，未知锚点返回 null。 */
export function resolveWorkspaceHashSection(hash: string): KnowledgeWorkspaceSection | null {
  if (!hash) {
    return null
  }
  let normalized: string
  try {
    normalized = decodeURIComponent(hash.startsWith('#') ? hash.slice(1) : hash)
  } catch {
    return null
  }
  if (normalized === 'knowledge-list') {
    return 'list'
  }
  if (normalized === 'knowledge-overview') {
    return 'overview'
  }
  return null
}

/**
 * 判断列表跳转目标是否受页面最大可滚高度（maxScrollTop）约束：
 * 在高视口短列表场景下，即使滚到页面底端，列表顶部仍可能低于吸顶激活线，
 * 甚至整页无需滚动（maxScrollTop === 0）。
 */
export function isListScrollTargetClamped(
  listTop: number,
  scrollMarginTop: number,
  scrollY: number,
  innerHeight: number,
  scrollHeight: number,
): boolean {
  const maxScrollTop = Math.max(0, scrollHeight - innerHeight)
  const desiredScrollTop = Math.max(0, scrollY + listTop - scrollMarginTop)
  return maxScrollTop === 0 || desiredScrollTop >= maxScrollTop - 2
}

/**
 * 计算当前应高亮的工作台分区：
 * 1. 列表顶部进入吸顶激活线以内 -> list；
 * 2. 页面已滚动至接近最大可滚底端（2px 误差内）且列表可见 -> list；
 * 3. 短列表处于近底区域（24px 内）且列表顶部进入视口 80% 以内 -> list；
 * 4. 点击或锚点跳转命中受 maxScrollTop 约束的列表位置且未明显向上离开底部 -> list；
 * 5. 其余情况保持 overview。
 */
export function computeWorkspaceActiveSection(
  metrics: WorkspaceScrollMetrics,
): KnowledgeWorkspaceSection {
  const { listTop, stickyOffset, scrollY, innerHeight, scrollHeight, clampedSection } = metrics
  const activationLine = stickyOffset + Math.min(180, innerHeight * 0.22)
  if (listTop <= activationLine) {
    return 'list'
  }
  const maxScrollTop = Math.max(0, scrollHeight - innerHeight)
  const atBottomEdge = maxScrollTop > 0 && scrollY + innerHeight >= scrollHeight - 2
  if (atBottomEdge && listTop < innerHeight) {
    return 'list'
  }
  const nearBottom = scrollY > 0 && scrollY + innerHeight >= scrollHeight - 24
  if (nearBottom && listTop < innerHeight * 0.8) {
    return 'list'
  }
  if (clampedSection === 'list' && (maxScrollTop === 0 || scrollY >= maxScrollTop - 24)) {
    return 'list'
  }
  return 'overview'
}

function hasHistorySavedScroll(historyState: unknown): boolean {
  if (!historyState || typeof historyState !== 'object') {
    return false
  }
  const scroll = (historyState as { scroll?: unknown }).scroll
  if (!scroll || typeof scroll !== 'object') {
    return false
  }
  const { top, left } = scroll as { top?: unknown; left?: unknown }
  return (
    typeof top === 'number' &&
    Number.isFinite(top) &&
    typeof left === 'number' &&
    Number.isFinite(left)
  )
}

function hasMatchingSavedSnapshot(raw: string | null | undefined, currentPath: string): boolean {
  if (!raw) {
    return false
  }
  try {
    const parsed = JSON.parse(raw) as { path?: unknown; top?: unknown; left?: unknown } | null
    return Boolean(
      parsed &&
      parsed.path === currentPath &&
      typeof parsed.top === 'number' &&
      Number.isFinite(parsed.top) &&
      parsed.top >= 0 &&
      typeof parsed.left === 'number' &&
      Number.isFinite(parsed.left) &&
      parsed.left >= 0,
    )
  } catch {
    return false
  }
}

/**
 * 决定工作台挂载时是否应主动滚动到路由 hash 指定分区：
 * - 浏览器前进/后退（history.state.scroll 存在，或首屏 back_forward）尊重既有恢复位置；
 * - 普通刷新（reload 且 sessionStorage 存在同路径快照）尊重 scrollPosition.ts 恢复位置；
 * - 站内跳转（如 BlogEditor 返回 `#knowledge-list`）或新标签直达则滚动定位并高亮目标分区。
 */
export function shouldScrollWorkspaceHashOnMount(context: WorkspaceHashScrollContext): boolean {
  if (!resolveWorkspaceHashSection(context.hash)) {
    return false
  }
  if (hasHistorySavedScroll(context.historyState)) {
    return false
  }
  if (!context.initialLoadHandled) {
    if (context.navigationType === 'back_forward') {
      return false
    }
    if (
      context.navigationType === 'reload' &&
      hasMatchingSavedSnapshot(context.savedSnapshotRaw, context.currentPath)
    ) {
      return false
    }
  }
  return true
}

/** 决定工作台已挂载期间 route.hash 变更时是否主动滚动，前进/后退带历史坐标时不二次抢占。 */
export function shouldScrollWorkspaceHashOnChange(hash: string, historyState: unknown): boolean {
  return resolveWorkspaceHashSection(hash) !== null && !hasHistorySavedScroll(historyState)
}

/** 记录已完成首屏滚动恢复判定的窗口实例，按模块作用域跨组件重挂载持久共享。 */
const initialLoadHandledWindows = new WeakSet<Window>()

/**
 * 读取并登记当前窗口的首屏恢复判定状态：
 * 同窗口首次挂载返回 false 并记录，后续重挂载（如从编辑器返回）返回 true，
 * 避免刷新遗留快照阻断站内锚点定位。
 */
export function claimWorkspaceInitialLoadHandled(win: Window): boolean {
  const handled = initialLoadHandledWindows.has(win)
  initialLoadHandledWindows.add(win)
  return handled
}
