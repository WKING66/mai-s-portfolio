/**
 * 判断当前浏览器是否需要启用 JS 阅读进度兜底监听。
 * 支持原生 CSS animation-timeline: scroll() 且未开启减少动态效果时交由合成器驱动，避免多余主线程工作。
 */
export function shouldUseJsReadingProgress(
  supportsScrollTimeline: boolean,
  prefersReducedMotion: boolean,
): boolean {
  return prefersReducedMotion || !supportsScrollTimeline
}

/**
 * 计算文章页顶部阅读进度条的归一化比例（0 至 1）。
 * 当文档高度未超出视口时返回 0，避免除以 0 或短文初始即满格。
 */
export function computeReadingProgress(
  scrollY: number,
  scrollHeight: number,
  viewportHeight: number,
): number {
  const scrollable = scrollHeight - viewportHeight
  if (!Number.isFinite(scrollY) || !Number.isFinite(scrollable) || scrollable <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, scrollY / scrollable))
}

/**
 * 依据正文 Markdown 估算阅读时长（分钟，最少 1 分钟）。
 * 中日韩字符按 400 字/分钟、英文词按 200 词/分钟折算，仅作阅读参考。
 */
export function estimateReadingMinutes(markdown: string): number {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_~\-|]/g, ' ')
  const cjkCount = (stripped.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length
  const latinWords = stripped
    .replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length
  const minutes = cjkCount / 400 + latinWords / 200
  return Math.max(1, Math.round(minutes))
}
