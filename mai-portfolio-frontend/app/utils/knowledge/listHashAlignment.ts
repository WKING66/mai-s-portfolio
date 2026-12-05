/** `#knowledge-list` 锚点挂载判定所需的路由与浏览器恢复上下文。 */
export interface KnowledgeListHashMountContext {
  hash: string
  currentPath: string
  historyState: unknown
  navigationType?: string
  savedSnapshotRaw?: string | null
  /** 当前浏览器窗口是否已完成首屏恢复判定，避免旧刷新快照阻断同窗从编辑器返回列表。 */
  initialLoadHandled: boolean
}

/** 判断路由 hash 是否指向文档索引列表锚点 `#knowledge-list`。 */
export function isKnowledgeListHash(hash: string): boolean {
  if (!hash) {
    return false
  }
  try {
    const normalized = decodeURIComponent(hash.startsWith('#') ? hash.slice(1) : hash)
    return normalized === 'knowledge-list'
  } catch {
    return false
  }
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
 * 决定工作台挂载时是否应主动对齐到 `#knowledge-list` 并聚焦列表标题：
 * - 浏览器前进/后退（`history.state.scroll` 存在，或首屏 `back_forward`）尊重既有历史滚动位置；
 * - 普通刷新（`reload` 且 `sessionStorage` 存在同路径快照）尊重 `scrollPosition.ts` 恢复位置；
 * - 站内跳转（如 `BlogEditor` 返回 `#knowledge-list`）或新标签直达则定位并聚焦列表标题。
 */
export function shouldAlignKnowledgeListOnMount(context: KnowledgeListHashMountContext): boolean {
  if (!isKnowledgeListHash(context.hash)) {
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

/** 决定工作台已挂载期间 `route.hash` 变更为 `#knowledge-list` 时是否主动对齐，不抢占 popstate 历史坐标。 */
export function shouldAlignKnowledgeListOnHashChange(hash: string, historyState: unknown): boolean {
  return isKnowledgeListHash(hash) && !hasHistorySavedScroll(historyState)
}

const initialLoadHandledWindows = new WeakSet<Window>()

/**
 * 记录当前窗口是否已完成首屏恢复判定：
 * 同窗口首次挂载返回 `false` 并登记，后续同窗重挂载（如进编辑器后再返回）返回 `true`。
 */
export function claimKnowledgeListInitialLoadHandled(win: Window): boolean {
  const handled = initialLoadHandledWindows.has(win)
  initialLoadHandledWindows.add(win)
  return handled
}
