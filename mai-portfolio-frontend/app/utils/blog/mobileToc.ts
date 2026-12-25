import type { TocLink } from 'comark/plugins/toc'

export const DEFAULT_TOC_PET_URL = '/images/toc-pet.svg'
export const MOBILE_TOC_RING_RADIUS = 13.5
export const MOBILE_TOC_RING_CIRCUMFERENCE = 2 * Math.PI * MOBILE_TOC_RING_RADIUS
export const MOBILE_TOC_DONE_THRESHOLD = 98
export const MOBILE_TOC_RAIL_BASE_X = 8
export const MOBILE_TOC_RAIL_STEP_X = 12
export const MOBILE_TOC_ITEM_BASE_PADDING = 20

export interface MobileTocRingState {
  percent: number
  dashOffset: number
  isDone: boolean
}

export interface SteppedRailPoint {
  id: string
  x: number
  yTop: number
  yMid: number
  yBot: number
}

export interface MobileRailState {
  trackPath: string
  readPath: string
  activePath: string
  dot: { x: number; y: number } | null
}

export interface MobileTocEntry {
  id: string
  text: string
  depth: number
  indentLevel: number
  fullIndex: number
  isChapterCollapsed: boolean
  isFoldedDescendant: boolean
}

/**
 * 解析移动端目录桌宠的最终静态资源地址。
 * 显式传入的 prop 优先级最高（含空字符串用于局部禁用），其次读取站点公共运行时配置，缺省回落至默认静态图。
 */
export function normalizeTocPetUrl(explicitUrl?: string | null, configUrl?: string | null): string {
  if (explicitUrl !== undefined) {
    return (explicitUrl ?? '').trim()
  }
  if (configUrl !== undefined) {
    return (configUrl ?? '').trim()
  }
  return DEFAULT_TOC_PET_URL
}

/**
 * 将归一化阅读进度（0 至 1）换算为 30×30 环形进度圈的百分比、描边偏移与完读状态。
 * 读至 98% 以上视为已读完并切换为完成勾选，避免移动浏览器地址栏弹性误差卡在 99%。
 */
export function computeMobileTocRing(progress: number): MobileTocRingState {
  const clamped = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0
  const percent = Math.round(clamped * 100)
  const dashOffset = Number((MOBILE_TOC_RING_CIRCUMFERENCE * (1 - clamped)).toFixed(2))
  return {
    percent,
    dashOffset,
    isDone: percent >= MOBILE_TOC_DONE_THRESHOLD,
  }
}

/**
 * 计算单段层级切换的 45° 斜角过渡纵坐标。
 * 正常行距下严格保持 |y2 - y1| === |dx| 形成 45° 折线；跨多级骤缩时钳制在两行安全区间内防止回折。
 */
function computeDiagonalTransition(
  prev: SteppedRailPoint,
  cur: SteppedRailPoint,
  dx: number,
): [number, number] {
  const midY = (prev.yBot + cur.yTop) / 2
  const diagHalf = Math.min(dx / 2, Math.max(3, (cur.yTop - prev.yBot + 10) / 2))
  let y1 = Math.max(prev.yMid, midY - diagHalf)
  let y2 = y1 + dx
  if (y2 > cur.yBot - 2) {
    y2 = cur.yMid
    y1 = Math.max(prev.yTop + 2, y2 - dx)
  }
  return [y1, y2]
}

/**
 * 按目录节点实测坐标生成 45° 阶梯折线 SVG 路径。
 * 同级章节垂直顺延，层级缩进或回退时在过渡点直接切入 45° 斜线，避免半透明已读轨在折角处回折重叠。
 */
export function buildSteppedRailPath(points: readonly SteppedRailPoint[]): string {
  if (!points.length) {
    return ''
  }
  const first = points[0]!
  let path = `M ${first.x} ${first.yTop.toFixed(1)}`
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!
    const cur = points[i]!
    const dx = Math.abs(cur.x - prev.x)
    if (dx > 0) {
      const [y1, y2] = computeDiagonalTransition(prev, cur, dx)
      path += ` L ${prev.x} ${y1.toFixed(1)} L ${cur.x} ${y2.toFixed(1)}`
    }
  }
  const last = points.at(-1)!
  return `${path} L ${last.x} ${last.yBot.toFixed(1)}`
}

/**
 * 计算移动端目录双态 SVG 轨道：完整未读底轨、已读上层轨道、当前章节高亮段及圆点坐标。
 */
export function computeMobileRailState(
  points: readonly SteppedRailPoint[],
  activeId: string,
): MobileRailState {
  if (!points.length) {
    return { trackPath: '', readPath: '', activePath: '', dot: null }
  }
  const trackPath = buildSteppedRailPath(points)
  const activeIndex = points.findIndex((point) => point.id === activeId)
  if (activeIndex < 0) {
    return { trackPath, readPath: '', activePath: '', dot: null }
  }
  const current = points[activeIndex]!
  const readPath = activeIndex > 0 ? buildSteppedRailPath(points.slice(0, activeIndex + 1)) : ''
  const activePath = `M ${current.x} ${current.yTop.toFixed(1)} L ${current.x} ${current.yBot.toFixed(1)}`
  return {
    trackPath,
    readPath,
    activePath,
    dot: { x: current.x, y: Number(current.yMid.toFixed(1)) },
  }
}

/**
 * 将目录树扁平化并附带正文折叠联动标记与筛选结果，供移动端目录浮层直接渲染。
 * 折叠章本身标记「已折叠」，其后代节点仍可点击以自动展开并定位正文。
 */
export function buildMobileTocEntries(
  items: readonly TocLink[],
  contentCollapsedIds: ReadonlySet<string>,
  minimumDepth: number,
  filterQuery = '',
): MobileTocEntry[] {
  const entries: MobileTocEntry[] = []
  function visit(nodes: readonly TocLink[], ancestorFolded: boolean) {
    for (const node of nodes) {
      const isChapterCollapsed = contentCollapsedIds.has(node.id)
      entries.push({
        id: node.id,
        text: node.text,
        depth: node.depth,
        indentLevel: Math.max(0, node.depth - minimumDepth),
        fullIndex: entries.length,
        isChapterCollapsed,
        isFoldedDescendant: ancestorFolded,
      })
      if (node.children?.length) {
        visit(node.children, ancestorFolded || isChapterCollapsed)
      }
    }
  }
  visit(items, false)
  const keyword = filterQuery.trim().toLowerCase()
  if (!keyword) {
    return entries
  }
  return entries.filter((entry) => entry.text.toLowerCase().includes(keyword))
}

/**
 * 计算桌宠趴在当前高亮目录项行尾的像素坐标，确保不越界且不遮挡标题文字。
 */
export function computePetPosition(metrics: {
  itemTop: number
  itemHeight: number
  buttonRight: number
  containerWidth: number
  petWidth: number
  petHeight: number
}): { x: number; y: number } {
  const maxX = Math.max(24, metrics.containerWidth - metrics.petWidth - 2)
  const x = Math.max(24, Math.min(Math.round(metrics.buttonRight + 5), maxX))
  const y = Math.round(metrics.itemTop + metrics.itemHeight - metrics.petHeight - 1)
  return { x, y }
}
