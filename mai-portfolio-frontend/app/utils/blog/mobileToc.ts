import type { TocLink } from 'comark/plugins/toc'

export const DEFAULT_TOC_PET_URL = '/images/toc-pet.svg'
export const MOBILE_TOC_RING_RADIUS = 13.5
export const MOBILE_TOC_RING_CIRCUMFERENCE = 2 * Math.PI * MOBILE_TOC_RING_RADIUS
export const MOBILE_TOC_DONE_THRESHOLD = 98
export const MOBILE_TOC_RAIL_BASE_X = 8
export const MOBILE_TOC_RAIL_STEP_X = 12
export const MOBILE_TOC_ITEM_BASE_PADDING = 20
export const MOBILE_TOC_DROPDOWN_MAX_HEIGHT = 416
export const MOBILE_TOC_ASSISTANT_GAP = 12
export const MOBILE_TOC_VIEWPORT_BOTTOM_GAP = 16
export const MOBILE_TOC_DEFAULT_BOTTOM_RESERVE = 88
export const MOBILE_TOC_PET_NAV_DELAY_MS = 380

export interface MobileTocRingState {
  percent: number
  dashOffset: number
  isDone: boolean
}

export interface MobileTocVisibilityMetrics {
  scrollOffset: number
  anchorTop: number
  introBottom: number | null
  bodyTop: number | null
  maxScroll?: number | null
}

export interface MobileTocNavDelayOptions {
  isOpen: boolean
  isPetEnabled: boolean
  targetVisibleInList: boolean
  prefersReducedMotion: boolean
  targetId: string
  currentActiveId: string
}

export interface MobileDropdownHeightMetrics {
  viewportHeight: number
  barBottom: number
  assistantTop?: number | null
  maxHeight?: number
}

export interface SteppedRailPoint {
  id: string
  x: number
  yTop: number
  yMid: number
  yBot: number
}

export interface RailVertex {
  x: number
  y: number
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

const RAIL_EPSILON = 1e-6

/**
 * 计算移动端目录浮层的可用最大高度（px），短视口下自然继续收缩，不设强行下限。
 * 检测到可见的右下角 AI 悬浮按钮时按其实测顶边预留安全间隙；未挂载时退化为底部安全余量，避免重叠。
 */
export function computeMobileDropdownMaxHeight(metrics: MobileDropdownHeightMetrics): number {
  const ceiling = metrics.maxHeight ?? MOBILE_TOC_DROPDOWN_MAX_HEIGHT
  const hasAssistant =
    typeof metrics.assistantTop === 'number' &&
    Number.isFinite(metrics.assistantTop) &&
    metrics.assistantTop > 0
  const safeBottom = hasAssistant
    ? Math.min(
        metrics.viewportHeight - MOBILE_TOC_VIEWPORT_BOTTOM_GAP,
        metrics.assistantTop! - MOBILE_TOC_ASSISTANT_GAP,
      )
    : metrics.viewportHeight - MOBILE_TOC_DEFAULT_BOTTOM_RESERVE
  const available = Math.floor(safeBottom - metrics.barBottom)
  return Math.max(0, Math.min(ceiling, available))
}

function formatRailX(value: number): string {
  const rounded = Number(value.toFixed(1))
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function pushRailVertex(vertices: RailVertex[], x: number, y: number) {
  const prev = vertices.at(-1)
  if (prev && Math.abs(prev.x - x) < RAIL_EPSILON && Math.abs(prev.y - y) < RAIL_EPSILON) {
    return
  }
  vertices.push({ x, y })
}

/**
 * 计算相邻两行之间的斜角过渡纵坐标，严格约束在 [prev.yMid, cur.yMid] 内。
 * 纵向空间充足时保持严格 45°（|y2 - y1| === |dx|）；连续跨多级导致单行纵距不足时按可用纵距平滑收束，
 * 保证整条轨道纵向单调向下无回折，且每个节点的中心圆点始终落在底轨之上。
 */
function computeDiagonalTransition(
  prev: SteppedRailPoint,
  cur: SteppedRailPoint,
  dx: number,
): [number, number] {
  const minY = prev.yMid
  const maxY = Math.max(minY, cur.yMid)
  const dy = Math.min(dx, maxY - minY)
  const midY = (prev.yBot + cur.yTop) / 2
  const half = dy / 2
  let y1 = midY - half
  let y2 = midY + half
  if (y1 < minY) {
    y1 = minY
    y2 = Math.min(maxY, y1 + dy)
  }
  if (y2 > maxY) {
    y2 = maxY
    y1 = Math.max(minY, y2 - dy)
  }
  return [y1, y2]
}

/**
 * 生成全目录唯一共享的纵向单调向下 45° 阶梯折线顶点序列。
 * 底轨、已读段与激活段全部基于该几何序列格式化或切片生成，确保三层路径严格重合。
 */
export function buildSteppedRailVertices(points: readonly SteppedRailPoint[]): RailVertex[] {
  if (!points.length) {
    return []
  }
  const first = points[0]!
  const vertices: RailVertex[] = [{ x: first.x, y: first.yTop }]
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!
    const cur = points[i]!
    const dx = Math.abs(cur.x - prev.x)
    if (dx > 0) {
      const [y1, y2] = computeDiagonalTransition(prev, cur, dx)
      pushRailVertex(vertices, prev.x, y1)
      pushRailVertex(vertices, cur.x, y2)
    }
  }
  const last = points.at(-1)!
  pushRailVertex(vertices, last.x, Math.max(last.yBot, vertices.at(-1)!.y))
  return vertices
}

function formatRailPath(vertices: readonly RailVertex[]): string {
  if (vertices.length < 2) {
    return ''
  }
  const [first, ...rest] = vertices
  const head = `M ${formatRailX(first!.x)} ${first!.y.toFixed(1)}`
  return rest.reduce(
    (acc, vertex) => `${acc} L ${formatRailX(vertex.x)} ${vertex.y.toFixed(1)}`,
    head,
  )
}

function interpolateSegmentY(a: RailVertex, b: RailVertex, y: number): RailVertex {
  const span = b.y - a.y
  if (span <= RAIL_EPSILON) {
    return { x: b.x, y }
  }
  const ratio = (y - a.y) / span
  return { x: a.x + (b.x - a.x) * ratio, y }
}

function clipSegmentByY(
  a: RailVertex,
  b: RailVertex,
  startY: number,
  endY: number,
): [RailVertex, RailVertex] | null {
  if (b.y < startY || a.y > endY) {
    return null
  }
  const segStart = a.y < startY ? interpolateSegmentY(a, b, startY) : a
  const segEnd = b.y > endY ? interpolateSegmentY(a, b, endY) : b
  return [segStart, segEnd]
}

/**
 * 从单调向下的统一底轨顶点序列中按纵向区间 [startY, endY] 精确切出子折线。
 * 当斜线跨越区间端点时按线性插值取交点，确保切出的已读段与激活段与底轨严格重合。
 */
export function sliceRailVerticesByY(
  vertices: readonly RailVertex[],
  startY: number,
  endY: number,
): RailVertex[] {
  if (vertices.length < 2 || endY <= startY) {
    return []
  }
  const sliced: RailVertex[] = []
  for (let i = 1; i < vertices.length; i++) {
    const clipped = clipSegmentByY(vertices[i - 1]!, vertices[i]!, startY, endY)
    if (clipped) {
      pushRailVertex(sliced, clipped[0].x, clipped[0].y)
      pushRailVertex(sliced, clipped[1].x, clipped[1].y)
    }
  }
  return sliced
}

/**
 * 按目录节点实测坐标生成 45° 阶梯折线 SVG 路径。
 */
export function buildSteppedRailPath(points: readonly SteppedRailPoint[]): string {
  return formatRailPath(buildSteppedRailVertices(points))
}

/**
 * 计算移动端目录双态 SVG 轨道：先生成唯一单调向下底轨，再直接切片得到已读上层轨道与激活高亮段。
 */
export function computeMobileRailState(
  points: readonly SteppedRailPoint[],
  activeId: string,
): MobileRailState {
  if (!points.length) {
    return { trackPath: '', readPath: '', activePath: '', dot: null }
  }
  const vertices = buildSteppedRailVertices(points)
  const trackPath = formatRailPath(vertices)
  const activeIndex = points.findIndex((point) => point.id === activeId)
  if (activeIndex < 0) {
    return { trackPath, readPath: '', activePath: '', dot: null }
  }
  const first = points[0]!
  const current = points[activeIndex]!
  const readVertices =
    activeIndex > 0 ? sliceRailVerticesByY(vertices, first.yTop, current.yMid) : []
  const activeVertices = sliceRailVerticesByY(vertices, current.yTop, current.yBot)
  return {
    trackPath,
    readPath: formatRailPath(readVertices),
    activePath: formatRailPath(activeVertices),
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

const MOBILE_TOC_BOTTOM_TOLERANCE_PX = 2

function resolveVisibilityThreshold(metrics: MobileTocVisibilityMetrics): number | null {
  if (typeof metrics.introBottom === 'number' && Number.isFinite(metrics.introBottom)) {
    return metrics.introBottom
  }
  if (typeof metrics.bodyTop === 'number' && Number.isFinite(metrics.bodyTop)) {
    return metrics.bodyTop
  }
  return null
}

function isScrollThresholdUnreachable(
  metrics: MobileTocVisibilityMetrics,
  threshold: number | null,
): boolean {
  if (typeof metrics.maxScroll !== 'number' || !Number.isFinite(metrics.maxScroll)) {
    return false
  }
  const maxScroll = Math.max(0, metrics.maxScroll)
  if (maxScroll <= 0) {
    return true
  }
  if (threshold === null) {
    return false
  }
  const currentScroll = Number.isFinite(metrics.scrollOffset)
    ? Math.max(0, metrics.scrollOffset)
    : 0
  const remainingScroll = Math.max(0, maxScroll - currentScroll)
  return threshold - metrics.anchorTop > remainingScroll + MOBILE_TOC_BOTTOM_TOLERANCE_PX
}

function isScrolledToBottom(metrics: MobileTocVisibilityMetrics): boolean {
  if (typeof metrics.maxScroll !== 'number' || !Number.isFinite(metrics.maxScroll)) {
    return false
  }
  return (
    metrics.maxScroll > 0 &&
    metrics.scrollOffset >= metrics.maxScroll - MOBILE_TOC_BOTTOM_TOLERANCE_PX
  )
}

/**
 * 判断移动端/窄屏固定目录条是否应当出现：
 * - 长文/常规文章在首屏位于文章头部（BlogArticleIntro）时完全隐藏，滚过头部或触底后吸附于顶栏下方；
 * - 对可滚动余量为零或总滚动范围不足以将文章头部滚过顶栏底边的短文，判定阈值不可达后直接显现，
 *   确保读者始终保留目录、查找与唯一阅读进度指示。
 */
export function shouldShowMobileTocBar(metrics: MobileTocVisibilityMetrics): boolean {
  const threshold = resolveVisibilityThreshold(metrics)
  if (isScrollThresholdUnreachable(metrics, threshold)) {
    return true
  }
  if (!Number.isFinite(metrics.scrollOffset) || metrics.scrollOffset <= 0) {
    return false
  }
  if (isScrolledToBottom(metrics)) {
    return true
  }
  return threshold === null || threshold <= metrics.anchorTop
}

/**
 * 解析 CSS transform 计算值（matrix / matrix3d）中的纵向位移分量（px），
 * 用于在目录条入场 translateY 过渡期间还原其最终落位坐标，避免测得瞬时偏移值。
 */
export function parseTransformTranslateY(transform?: string | null): number {
  if (!transform || transform === 'none') {
    return 0
  }
  const match = /^matrix(?:3d)?\(([^)]+)\)$/.exec(transform)
  if (!match) {
    return 0
  }
  const values = match[1]!.split(',').map(Number)
  const ty = transform.startsWith('matrix3d(') ? values[13] : values[5]
  return Number.isFinite(ty) ? ty! : 0
}

function canAnimatePetNavigation(options: MobileTocNavDelayOptions): boolean {
  return (
    options.isOpen &&
    options.isPetEnabled &&
    options.targetVisibleInList &&
    !options.prefersReducedMotion
  )
}

/**
 * 计算移动端目录浮层点击章节后的桌宠过渡延迟（ms）。
 * 桌宠启用、目标在当前列表中可见且未开启减少动态效果时等待桌宠完成位移与跳跃后再跳转；
 * 点击当前已激活项、减少动态效果、或桌宠禁用/不可见时直接返回 0ms，不空等。
 */
export function computeMobileTocNavDelay(options: MobileTocNavDelayOptions): number {
  if (!canAnimatePetNavigation(options)) {
    return 0
  }
  if (!options.targetId || options.targetId === options.currentActiveId) {
    return 0
  }
  return MOBILE_TOC_PET_NAV_DELAY_MS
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
