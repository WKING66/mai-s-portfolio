import type { ConversationSummary, SavedTurn } from '../../api/agentChat'
import { parseAssistantQuestion } from './assistantQuestion'

/** 历史会话菜单默认收起展示条数，避免长历史列表一次撑满视口。 */
export const ASSISTANT_HISTORY_INITIAL_VISIBLE = 6
/** 桌面端并排推挤模式默认宽度（px）。 */
export const ASSISTANT_PANEL_DEFAULT_WIDTH = 420
/** 桌面端并排推挤模式最小宽度（px）。 */
export const ASSISTANT_PANEL_MIN_WIDTH = 330
/** 桌面端并排推挤模式最大宽度（px）。 */
export const ASSISTANT_PANEL_MAX_WIDTH = 640
/** 桌面端推挤时左侧主页面保留的最小阅读宽度（px）。 */
export const ASSISTANT_PANEL_MIN_MAIN_WIDTH = 420
/** 小于该宽度时切换为移动端底部抽屉模式，不横向挤压正文。 */
export const ASSISTANT_MOBILE_BREAKPOINT = 900
/** 桌面端用户偏好侧边栏宽度的本地持久化键。 */
export const ASSISTANT_PANEL_WIDTH_STORAGE_KEY = 'mai-assistant-panel-width'
/** AI 向导抽屉开关状态变更事件名，供阅读端在移动端主动互斥关闭浮层（如查找面板、目录浮层）。 */
export const SITE_ASSISTANT_DRAWER_EVENT = 'site-assistant:drawer-state'

export interface RectOffsetLike {
  left: number
  top: number
}

export interface PopoverRectLike {
  left: number
  top: number
  bottom: number
}

export interface PopoverFallbackPosition {
  left: number
  top: number
}

export type HistoryGroupLabel = '今天' | '昨天' | '最近 7 天' | '更早'

export interface HistoryGroupBucket {
  label: HistoryGroupLabel
  items: ConversationSummary[]
}

export interface HistoryMenuView {
  groups: HistoryGroupBucket[]
  filteredCount: number
  hiddenCount: number
}

const GROUP_ORDER: readonly HistoryGroupLabel[] = ['今天', '昨天', '最近 7 天', '更早']
const SHANGHAI_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const SHANGHAI_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})
const DAY_MS = 86_400_000

/** 计算桌面端侧边栏允许的安全宽度，确保左侧主页面保留基础可读空间。 */
export function clampAssistantPanelWidth(requested: number, viewportWidth: number): number {
  const maxByViewport = Math.max(
    ASSISTANT_PANEL_MIN_WIDTH,
    viewportWidth - ASSISTANT_PANEL_MIN_MAIN_WIDTH,
  )
  const upperBound = Math.min(ASSISTANT_PANEL_MAX_WIDTH, maxByViewport)
  return Math.round(Math.min(upperBound, Math.max(ASSISTANT_PANEL_MIN_WIDTH, requested)))
}

/** 读取本地记住的桌面侧边栏偏好宽度；存储受限或值无效时回退默认宽度。 */
export function readStoredAssistantPanelWidth(): number {
  try {
    if (typeof localStorage === 'undefined') {
      return ASSISTANT_PANEL_DEFAULT_WIDTH
    }
    const raw = localStorage.getItem(ASSISTANT_PANEL_WIDTH_STORAGE_KEY)
    const parsed = raw ? Number(raw) : Number.NaN
    if (!Number.isFinite(parsed)) {
      return ASSISTANT_PANEL_DEFAULT_WIDTH
    }
    return Math.round(
      Math.min(ASSISTANT_PANEL_MAX_WIDTH, Math.max(ASSISTANT_PANEL_MIN_WIDTH, parsed)),
    )
  } catch {
    return ASSISTANT_PANEL_DEFAULT_WIDTH
  }
}

/** 持久化桌面侧边栏用户拖拽后的偏好宽度；存储受限时静默忽略不阻塞交互。 */
export function writeStoredAssistantPanelWidth(width: number): void {
  try {
    if (typeof localStorage === 'undefined') {
      return
    }
    const normalized = Math.round(
      Math.min(ASSISTANT_PANEL_MAX_WIDTH, Math.max(ASSISTANT_PANEL_MIN_WIDTH, width)),
    )
    localStorage.setItem(ASSISTANT_PANEL_WIDTH_STORAGE_KEY, String(normalized))
  } catch {
    // 隐私模式或存储受限环境不阻断拖拽调宽。
  }
}

/**
 * 计算不支持 CSS Anchor Positioning 时的回退弹窗坐标：
 * 先按视口边界钳制并处理底部空间不足时的向上翻转，再扣除潜在非视口包含块（如动画期 transform 祖先）的偏移，
 * 避免 fixed 定位相对包含块重复叠加导致菜单飞出屏幕外。
 */
export function computeFallbackPopoverPosition(
  triggerRect: PopoverRectLike,
  popoverSize: { width: number; height: number },
  viewport: { width: number; height: number },
  containingBlockOffset?: RectOffsetLike | null,
): PopoverFallbackPosition {
  const padding = 10
  const gap = 6
  const viewportLeft = Math.max(
    padding,
    Math.min(viewport.width - popoverSize.width - padding, triggerRect.left),
  )
  let viewportTop = triggerRect.bottom + gap
  if (viewportTop + popoverSize.height > viewport.height - padding) {
    viewportTop = Math.max(padding, triggerRect.top - popoverSize.height - gap)
  }
  const offsetLeft = containingBlockOffset?.left ?? 0
  const offsetTop = containingBlockOffset?.top ?? 0
  return {
    left: Math.round(viewportLeft - offsetLeft),
    top: Math.round(viewportTop - offsetTop),
  }
}

/** 规范化单条历史会话标题，空标题回退为统一占位文案。 */
export function resolveConversationLabel(item: Pick<ConversationSummary, 'title'>): string {
  return item.title?.trim() || '新对话'
}

/** 解析当前激活会话在侧边栏头部展示的标题，优先取服务端历史标题，其次取首条提问摘要。 */
export function resolveCurrentConversationTitle(
  histories: readonly ConversationSummary[],
  conversationId: string | undefined,
  turns: readonly Pick<SavedTurn, 'question'>[],
  openedTitle?: string,
): string {
  const matched = histories.find((item) => item.conversationId === conversationId)
  const title = matched?.title?.trim() || openedTitle
  if (title) {
    return title
  }
  const firstTurn = turns[0]
  if (firstTurn) {
    const plainQuestion = parseAssistantQuestion(firstTurn.question).question.trim()
    if (plainQuestion) {
      return plainQuestion.length > 18 ? `${plainQuestion.slice(0, 18)}…` : plainQuestion
    }
  }
  return '新对话'
}

function parseShanghaiCalendarDay(timestampMs: number): {
  year: number
  month: number
  day: number
  epochDay: number
} {
  const parts = SHANGHAI_DAY_FORMATTER.format(new Date(timestampMs)).split('-')
  const year = Number(parts[0])
  const month = Number(parts[1])
  const day = Number(parts[2])
  return { year, month, day, epochDay: Math.floor(Date.UTC(year, month - 1, day) / DAY_MS) }
}

/** 按上海时区日历日差划分历史会话时间分组（今天 / 昨天 / 最近 7 天 / 更早）。 */
export function resolveHistoryGroupLabel(isoValue: string, now = Date.now()): HistoryGroupLabel {
  const timestamp = Date.parse(isoValue)
  if (Number.isNaN(timestamp)) {
    return '更早'
  }
  const dayDiff =
    parseShanghaiCalendarDay(now).epochDay - parseShanghaiCalendarDay(timestamp).epochDay
  if (dayDiff <= 0) {
    return '今天'
  }
  if (dayDiff === 1) {
    return '昨天'
  }
  if (dayDiff < 7) {
    return '最近 7 天'
  }
  return '更早'
}

/** 将会话更新时间格式化为紧凑可读文案（刚刚 / N分钟前 / N小时前 / 昨天 HH:mm / M月D日）。 */
export function formatHistoryTimeLabel(isoValue: string, now = Date.now()): string {
  const timestamp = Date.parse(isoValue)
  if (Number.isNaN(timestamp)) {
    return ''
  }
  const nowDay = parseShanghaiCalendarDay(now)
  const targetDay = parseShanghaiCalendarDay(timestamp)
  const dayDiff = nowDay.epochDay - targetDay.epochDay
  if (dayDiff <= 0) {
    return formatSameDayLabel(Math.max(0, now - timestamp))
  }
  if (dayDiff === 1) {
    return `昨天 ${SHANGHAI_TIME_FORMATTER.format(new Date(timestamp))}`
  }
  if (targetDay.year === nowDay.year) {
    return `${targetDay.month}月${targetDay.day}日`
  }
  return `${targetDay.year}年${targetDay.month}月${targetDay.day}日`
}

function formatSameDayLabel(elapsedMs: number): string {
  const minutes = Math.floor(elapsedMs / 60_000)
  if (minutes < 1) {
    return '刚刚'
  }
  if (minutes < 60) {
    return `${minutes}分钟前`
  }
  return `${Math.floor(minutes / 60)}小时前`
}

/** 按关键词过滤、折叠数量与时间分桶组装历史会话菜单视图数据。 */
export function buildHistoryMenuGroups(
  histories: readonly ConversationSummary[],
  options: { query: string; showAll: boolean; now?: number },
): HistoryMenuView {
  const keyword = options.query.trim().toLowerCase()
  const filtered = keyword
    ? histories.filter((item) => resolveConversationLabel(item).toLowerCase().includes(keyword))
    : [...histories]
  const visible =
    keyword || options.showAll ? filtered : filtered.slice(0, ASSISTANT_HISTORY_INITIAL_VISIBLE)
  const hiddenCount = Math.max(0, filtered.length - visible.length)
  const buckets = new Map<HistoryGroupLabel, ConversationSummary[]>()
  for (const item of visible) {
    const label = resolveHistoryGroupLabel(item.updatedAt, options.now)
    const bucket = buckets.get(label)
    if (bucket) {
      bucket.push(item)
    } else {
      buckets.set(label, [item])
    }
  }
  const groups = GROUP_ORDER.flatMap((label) => {
    const items = buckets.get(label)
    return items?.length ? [{ label, items }] : []
  })
  return { groups, filteredCount: filtered.length, hiddenCount }
}
