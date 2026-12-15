import { describe, expect, it } from 'vitest'
import {
  computeReadingProgress,
  estimateReadingMinutes,
} from '../../../app/utils/blog/readingProgress'

describe('阅读进度与阅读时长计算', () => {
  it('将滚动进度归一化并钳制在 0 至 1', () => {
    expect(computeReadingProgress(0, 2000, 800)).toBe(0)
    expect(computeReadingProgress(600, 2000, 800)).toBe(0.5)
    expect(computeReadingProgress(1200, 2000, 800)).toBe(1)
    expect(computeReadingProgress(-50, 2000, 800)).toBe(0)
    expect(computeReadingProgress(1800, 2000, 800)).toBe(1)
  })

  it('页面高度未超出视口或参数异常时稳定返回 0', () => {
    expect(computeReadingProgress(0, 600, 800)).toBe(0)
    expect(computeReadingProgress(100, 800, 800)).toBe(0)
    expect(computeReadingProgress(Number.NaN, 2000, 800)).toBe(0)
  })

  it('按中英文字数估算阅读时长并至少返回 1 分钟', () => {
    expect(estimateReadingMinutes('')).toBe(1)
    expect(estimateReadingMinutes('短文测试')).toBe(1)
    expect(estimateReadingMinutes('字'.repeat(1200))).toBe(3)
    expect(estimateReadingMinutes('word '.repeat(600))).toBe(3)
  })
})
