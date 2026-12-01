import { describe, expect, it } from 'vitest'
import {
  buildModeCodeToMode,
  buildModeToCode,
  describeBlogKnowledgeEffect,
  formatKnowledgeTimestamp,
  KNOWLEDGE_FAILURE_REASON_LABELS,
  KNOWLEDGE_INDEX_STATUS_META,
  KNOWLEDGE_QUEUE_STATUS_ORDER,
  KNOWLEDGE_VECTOR_STATUS_META,
  shortVectorFingerprint,
  visibilityCodeToLevel,
  visibilityLevelToCode,
} from '../../../app/utils/knowledge/presentation'

describe('知识索引展示映射与属性策略规则', () => {
  it('在枚举与博客属性数值编码之间无损互转', () => {
    expect(visibilityLevelToCode('L1')).toBe(1)
    expect(visibilityLevelToCode('L2')).toBe(2)
    expect(visibilityLevelToCode('L3')).toBe(3)
    expect(visibilityCodeToLevel(1)).toBe('L1')
    expect(visibilityCodeToLevel(2)).toBe('L2')
    expect(visibilityCodeToLevel(3)).toBe('L3')

    expect(buildModeToCode('IMMEDIATE')).toBe(1)
    expect(buildModeToCode('OFF_PEAK')).toBe(2)
    expect(buildModeCodeToMode(1)).toBe('IMMEDIATE')
    expect(buildModeCodeToMode(2)).toBe('OFF_PEAK')
  })

  it('所有状态、失败原因与向量状态均提供可读中文标签，不暴露代码标识符', () => {
    const allLabels = [
      ...Object.values(KNOWLEDGE_INDEX_STATUS_META).map((item) => item.label),
      ...Object.values(KNOWLEDGE_FAILURE_REASON_LABELS),
      ...KNOWLEDGE_QUEUE_STATUS_ORDER.map((item) => item.label),
      ...Object.values(KNOWLEDGE_VECTOR_STATUS_META).map((item) => item.label),
    ]
    for (const label of allLabels) {
      expect(label.trim().length).toBeGreaterThan(0)
      expect(label).not.toMatch(/[A-Z_]{4,}/)
    }
  })

  it('格式化时间与空间指纹具备安全兜底', () => {
    expect(formatKnowledgeTimestamp(null)).toBe('暂无时间记录')
    expect(formatKnowledgeTimestamp('not-a-date')).toBe('not-a-date')
    expect(formatKnowledgeTimestamp('2026-12-01T08:05:00Z')).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
    )

    expect(shortVectorFingerprint(null)).toBe('未生成')
    expect(shortVectorFingerprint('short')).toBe('short')
    expect(shortVectorFingerprint('abcdef1234567890')).toBe('abcdef12')
  })

  it('准确描述不同可见等级、构建时机与清理开关的保存预期', () => {
    const l1Immediate = describeBlogKnowledgeEffect({
      visibilityLevel: 1,
      aiIndexEnabled: true,
      indexBuildMode: 1,
      purgeVectorPayload: false,
      documentStatus: 'PUBLISHED',
    })
    expect(l1Immediate.actionLabel).toBe('立即加入同步队列')
    expect(l1Immediate.citationText).toContain('来源入口')

    const l2OffPeak = describeBlogKnowledgeEffect({
      visibilityLevel: 2,
      aiIndexEnabled: true,
      indexBuildMode: 2,
      purgeVectorPayload: false,
      documentStatus: 'PUBLISHED',
    })
    expect(l2OffPeak.actionLabel).toBe('排入离峰延迟同步')
    expect(l2OffPeak.citationText).toContain('不暴露正文链接')

    const l3Purge = describeBlogKnowledgeEffect({
      visibilityLevel: 3,
      aiIndexEnabled: true,
      indexBuildMode: 1,
      purgeVectorPayload: true,
      documentStatus: 'PUBLISHED',
    })
    expect(l3Purge.actionLabel).toBe('撤销检索并清理历史向量')
    expect(l3Purge.actionColor).toBe('error')
    expect(l3Purge.cleanupText).toContain('彻底清除')

    const unpublished = describeBlogKnowledgeEffect({
      visibilityLevel: 1,
      aiIndexEnabled: true,
      indexBuildMode: 2,
      purgeVectorPayload: false,
      documentStatus: 'UNPUBLISHED',
    })
    expect(unpublished.actionLabel).toBe('已保存策略，待发布生效')
  })
})
