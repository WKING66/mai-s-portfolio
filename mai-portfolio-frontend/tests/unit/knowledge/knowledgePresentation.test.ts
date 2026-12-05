import { describe, expect, it } from 'vitest'
import {
  buildModeCodeToMode,
  buildModeToCode,
  canPurgeOnPropertiesSave,
  canScheduleBuildModeOnPropertiesSave,
  describeBlogKnowledgeEffect,
  formatKnowledgeTimestamp,
  KNOWLEDGE_CLEANUP_ACTION_META,
  KNOWLEDGE_FAILURE_REASON_LABELS,
  KNOWLEDGE_INDEX_STATUS_META,
  KNOWLEDGE_PUBLISH_STATUS_FILTERS,
  KNOWLEDGE_QUEUE_STATUS_ORDER,
  KNOWLEDGE_VECTOR_STATUS_META,
  resolveVectorStatusPresentation,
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

  it('所有状态、清理动作、失败原因与向量状态均提供可读中文标签，不暴露代码标识符', () => {
    const allLabels = [
      ...Object.values(KNOWLEDGE_INDEX_STATUS_META).map((item) => item.label),
      ...KNOWLEDGE_PUBLISH_STATUS_FILTERS.map((item) => item.label),
      ...Object.values(KNOWLEDGE_CLEANUP_ACTION_META).map((item) => item.label),
      ...Object.values(KNOWLEDGE_FAILURE_REASON_LABELS),
      ...KNOWLEDGE_QUEUE_STATUS_ORDER.map((item) => item.label),
      ...Object.values(KNOWLEDGE_VECTOR_STATUS_META).map((item) => item.label),
    ]
    for (const label of allLabels) {
      expect(label.trim().length).toBeGreaterThan(0)
      expect(label).not.toMatch(/[A-Z_]{4,}/)
    }
    expect(KNOWLEDGE_PUBLISH_STATUS_FILTERS.map((item) => item.value)).toEqual([
      'ALL',
      'UNPUBLISHED',
      'PUBLISHED',
      'OFFLINE',
    ])
  })

  it('向量状态为可用时区分首选空间可用与备用空间承接文案', () => {
    const primarySpace = {
      fingerprint: 'aaaa1111bbbb2222',
      modelId: 1,
      modelRevision: 1,
      modelKey: 'text-embedding-3-small',
      dimensions: 1536,
      preprocessVersion: 'v1',
    }
    const fallbackSpace = {
      ...primarySpace,
      fingerprint: 'cccc3333dddd4444',
      modelKey: 'bge-m3',
      dimensions: 1024,
    }

    const aligned = resolveVectorStatusPresentation({
      status: 'AVAILABLE',
      configuredSpace: primarySpace,
      activeSpace: primarySpace,
    })
    expect(aligned.label).toBe('首选空间可用')
    expect(aligned.color).toBe('success')

    const fallback = resolveVectorStatusPresentation({
      status: 'AVAILABLE',
      configuredSpace: primarySpace,
      activeSpace: fallbackSpace,
    })
    expect(fallback.label).toBe('当前使用备用空间')
    expect(fallback.color).toBe('info')
    expect(fallback.description).toContain('备用')

    const unavailable = resolveVectorStatusPresentation(null)
    expect(unavailable.label).toBe('向量服务暂不可用')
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

  it('已下架文章勾选清理时明确提示本次保存即清理，不再误报待发布生效', () => {
    const offlineL1Purge = describeBlogKnowledgeEffect({
      visibilityLevel: 1,
      aiIndexEnabled: true,
      indexBuildMode: 1,
      purgeVectorPayload: true,
      documentStatus: 'OFFLINE',
      indexStatus: 'DISABLED',
      baselineVisibilityLevel: 1,
      baselineAiIndexEnabled: true,
    })
    expect(offlineL1Purge.canPurge).toBe(true)
    expect(offlineL1Purge.canScheduleBuildMode).toBe(false)
    expect(offlineL1Purge.actionLabel).toBe('本次保存即彻底清理历史向量')
    expect(offlineL1Purge.actionColor).toBe('error')
    expect(offlineL1Purge.cleanupText).toContain('已下架')

    const offlineNoPurge = describeBlogKnowledgeEffect({
      visibilityLevel: 1,
      aiIndexEnabled: true,
      indexBuildMode: 2,
      purgeVectorPayload: false,
      documentStatus: 'OFFLINE',
      indexStatus: 'DISABLED',
      baselineVisibilityLevel: 1,
      baselineAiIndexEnabled: true,
    })
    expect(offlineNoPurge.canPurge).toBe(true)
    expect(offlineNoPurge.canScheduleBuildMode).toBe(false)
    expect(offlineNoPurge.actionLabel).toBe('已保存策略，恢复上架后生效')
  })

  it('仅在本次保存确实会登记或调整构建任务时允许调度，避免草稿或已同步改标题误导', () => {
    // 1. 未发布草稿：不调度，也不可清理未入队草稿
    expect(
      canScheduleBuildModeOnPropertiesSave({
        documentStatus: 'UNPUBLISHED',
        indexStatus: 'DISABLED',
        visibilityLevel: 1,
        aiIndexEnabled: true,
      }),
    ).toBe(false)
    expect(
      canPurgeOnPropertiesSave({
        documentStatus: 'UNPUBLISHED',
        indexStatus: 'DISABLED',
        visibilityLevel: 1,
        aiIndexEnabled: true,
      }),
    ).toBe(false)

    // 2. 已发布且已同步、未改动可见性或开关（例如只改标题）：不预告入队
    const syncedTitleOnly = describeBlogKnowledgeEffect({
      visibilityLevel: 1,
      aiIndexEnabled: true,
      indexBuildMode: 1,
      purgeVectorPayload: false,
      documentStatus: 'PUBLISHED',
      indexStatus: 'SYNCED',
      baselineVisibilityLevel: 1,
      baselineAiIndexEnabled: true,
    })
    expect(syncedTitleOnly.canScheduleBuildMode).toBe(false)
    expect(syncedTitleOnly.canPurge).toBe(false)
    expect(syncedTitleOnly.actionLabel).toBe('保持当前索引状态')

    // 3. 已发布且尚未领取（DEFERRED/PENDING）或策略变化（L1 -> L2）：可调度
    const deferredReschedule = describeBlogKnowledgeEffect({
      visibilityLevel: 1,
      aiIndexEnabled: true,
      indexBuildMode: 1,
      purgeVectorPayload: false,
      documentStatus: 'PUBLISHED',
      indexStatus: 'DEFERRED',
      baselineVisibilityLevel: 1,
      baselineAiIndexEnabled: true,
    })
    expect(deferredReschedule.canScheduleBuildMode).toBe(true)
    expect(deferredReschedule.actionLabel).toBe('立即加入同步队列')

    const l1ToL2OffPeak = describeBlogKnowledgeEffect({
      visibilityLevel: 2,
      aiIndexEnabled: true,
      indexBuildMode: 2,
      purgeVectorPayload: false,
      documentStatus: 'PUBLISHED',
      indexStatus: 'SYNCED',
      baselineVisibilityLevel: 1,
      baselineAiIndexEnabled: true,
    })
    expect(l1ToL2OffPeak.canScheduleBuildMode).toBe(true)
    expect(l1ToL2OffPeak.actionLabel).toBe('排入离峰延迟同步')
    expect(l1ToL2OffPeak.citationText).toContain('不暴露正文链接')

    // 4. L3 + 清理开关
    const l3Purge = describeBlogKnowledgeEffect({
      visibilityLevel: 3,
      aiIndexEnabled: true,
      indexBuildMode: 1,
      purgeVectorPayload: true,
      documentStatus: 'PUBLISHED',
      indexStatus: 'SYNCED',
      baselineVisibilityLevel: 1,
      baselineAiIndexEnabled: true,
    })
    expect(l3Purge.canPurge).toBe(true)
    expect(l3Purge.canScheduleBuildMode).toBe(false)
    expect(l3Purge.actionLabel).toBe('撤销检索并清理历史向量')
    expect(l3Purge.actionColor).toBe('error')
  })
})
