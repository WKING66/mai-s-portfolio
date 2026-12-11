import { computed, ref } from 'vue'
import {
  classifyProtectionError,
  isProtectionNotFoundError,
  PROTECTION_TEMPLATE_KIND,
  resolveProtectionErrorMessage,
  useAgentProtectionApi,
  type ProtectionBlockInput,
  type ProtectionBlockView,
  type ProtectionErrorKind,
  type ProtectionTemplateInput,
  type ProtectionTemplateView,
} from '../api/agentProtection'
import {
  filterProtectionBlocks,
  filterProtectionFaqs,
  hasEnabledAlias,
  splitProtectionTemplates,
  validateBlockForm,
  validateFaqForm,
  validateSystemTemplateAnswer,
  type ProtectionBlockModeFilter,
  type ProtectionStatusFilter,
} from '../utils/agent/protectionRules'
import { useFeedback } from './useFeedback'

export type ProtectionSection = 'blocks' | 'faqs'

export type ProtectionActionResult<T = void> =
  { ok: true; data: T } | { ok: false; message: string; errorKind: ProtectionErrorKind }

function addId<T>(list: T[], id: T): T[] {
  return list.includes(id) ? list : [...list, id]
}

function removeId<T>(list: T[], id: T): T[] {
  return list.filter((item) => item !== id)
}

/**
 * 协调数字人保护规则后台配置：系统模板正文编辑、拦截词与静态 FAQ 的加载、筛选、
 * 增删改与行内启停（含失败自动回滚与 404/409/422/503 错误语义处理）。
 */
export function useAgentProtectionAdmin() {
  const api = useAgentProtectionApi()
  const feedback = useFeedback()

  const templates = ref<ProtectionTemplateView[]>([])
  const blocks = ref<ProtectionBlockView[]>([])
  const loading = ref(false)
  const loadedOnce = ref(false)
  const loadError = ref('')
  const loadErrorKind = ref<ProtectionErrorKind | null>(null)
  const saving = ref(false)
  const togglingBlockIds = ref<number[]>([])
  const togglingFaqIds = ref<number[]>([])
  const deletingKeys = ref<string[]>([])

  const activeSection = ref<ProtectionSection>('blocks')
  const keyword = ref('')
  const statusFilter = ref<ProtectionStatusFilter>('ALL')
  const blockModeFilter = ref<ProtectionBlockModeFilter>('ALL')

  let loadSequence = 0
  let disposed = false

  const splitResult = computed(() => splitProtectionTemplates(templates.value))
  const systemTemplates = computed(() => splitResult.value.systemTemplates)
  const faqs = computed(() => splitResult.value.faqs)

  const filteredBlocks = computed(() =>
    filterProtectionBlocks(blocks.value, {
      keyword: keyword.value,
      status: statusFilter.value,
      mode: blockModeFilter.value,
    }),
  )

  const filteredFaqs = computed(() =>
    filterProtectionFaqs(faqs.value, {
      keyword: keyword.value,
      status: statusFilter.value,
    }),
  )

  const totalRuleCount = computed(
    () => blocks.value.length + faqs.value.reduce((total, faq) => total + faq.aliases.length, 0),
  )

  const hasActiveFilters = computed(
    () =>
      keyword.value.trim().length > 0 ||
      statusFilter.value !== 'ALL' ||
      (activeSection.value === 'blocks' && blockModeFilter.value !== 'ALL'),
  )

  const pending = computed(
    () =>
      saving.value ||
      togglingBlockIds.value.length > 0 ||
      togglingFaqIds.value.length > 0 ||
      deletingKeys.value.length > 0,
  )

  function replaceTemplate(updated: ProtectionTemplateView) {
    const index = templates.value.findIndex((item) => item.id === updated.id)
    if (index === -1) {
      templates.value = [...templates.value, updated]
      return
    }
    const next = [...templates.value]
    next[index] = updated
    templates.value = next
  }

  function replaceBlock(updated: ProtectionBlockView) {
    const index = blocks.value.findIndex((item) => item.id === updated.id)
    if (index === -1) {
      blocks.value = [...blocks.value, updated]
      return
    }
    const next = [...blocks.value]
    next[index] = updated
    blocks.value = next
  }

  async function loadAll(): Promise<boolean> {
    const sequence = ++loadSequence
    loading.value = true
    loadError.value = ''
    loadErrorKind.value = null
    try {
      const [templateList, blockList] = await Promise.all([api.listTemplates(), api.listBlocks()])
      if (disposed || sequence !== loadSequence) {
        return false
      }
      templates.value = templateList
      blocks.value = blockList
      loadedOnce.value = true
      return true
    } catch (failure) {
      if (disposed || sequence !== loadSequence) {
        return false
      }
      loadErrorKind.value = classifyProtectionError(failure)
      loadError.value = resolveProtectionErrorMessage(failure, '读取保护规则失败，请稍后重试。')
      return false
    } finally {
      if (!disposed && sequence === loadSequence) {
        loading.value = false
      }
    }
  }

  async function saveSystemTemplate(
    template: ProtectionTemplateView,
    answer: string,
  ): Promise<ProtectionActionResult<ProtectionTemplateView>> {
    const answerError = validateSystemTemplateAnswer(answer)
    if (answerError) {
      return { ok: false, message: answerError, errorKind: 'validation' }
    }
    saving.value = true
    try {
      // 系统模板只允许修改 answer，PUT 须原样保留 kind、templateKey、enabled 与空 aliases。
      const updated = await api.updateTemplate(template.id, {
        kind: PROTECTION_TEMPLATE_KIND.SYSTEM_TEMPLATE,
        templateKey: template.templateKey,
        answer,
        enabled: true,
        aliases: [],
      })
      replaceTemplate(updated)
      feedback.success('已更新系统文案。')
      return { ok: true, data: updated }
    } catch (failure) {
      const errorKind = classifyProtectionError(failure)
      const message = resolveProtectionErrorMessage(failure, '保存系统文案失败。')
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return { ok: false, message, errorKind }
    } finally {
      saving.value = false
    }
  }

  async function saveBlock(
    input: ProtectionBlockInput,
    editingId?: number,
  ): Promise<ProtectionActionResult<ProtectionBlockView>> {
    const validation = validateBlockForm(input)
    if (!validation.valid) {
      return {
        ok: false,
        message: validation.phraseError || validation.priorityError,
        errorKind: 'validation',
      }
    }
    const payload: ProtectionBlockInput = {
      mode: input.mode,
      phrase: validation.normalizedPhrase,
      priority: input.priority,
      enabled: input.enabled,
    }
    saving.value = true
    try {
      const saved =
        editingId === undefined
          ? await api.createBlock(payload)
          : await api.updateBlock(editingId, payload)
      replaceBlock(saved)
      feedback.success(editingId === undefined ? '已新增拦截词。' : '已更新拦截词。')
      return { ok: true, data: saved }
    } catch (failure) {
      const errorKind = classifyProtectionError(failure)
      const message = resolveProtectionErrorMessage(failure, '保存拦截词失败。')
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return { ok: false, message, errorKind }
    } finally {
      saving.value = false
    }
  }

  async function toggleBlock(block: ProtectionBlockView, nextEnabled: boolean): Promise<boolean> {
    if (block.enabled === nextEnabled || togglingBlockIds.value.includes(block.id)) {
      return false
    }
    const previous = block.enabled
    togglingBlockIds.value = addId(togglingBlockIds.value, block.id)
    replaceBlock({ ...block, enabled: nextEnabled })
    try {
      const updated = await api.updateBlock(block.id, {
        mode: block.mode,
        phrase: block.phrase,
        priority: block.priority,
        enabled: nextEnabled,
      })
      replaceBlock(updated)
      feedback.success(nextEnabled ? '已启用拦截词。' : '已停用拦截词。')
      return true
    } catch (failure) {
      // 写失败时立即回滚行内开关状态，保持列表与服务端一致。
      replaceBlock({ ...block, enabled: previous })
      feedback.error(resolveProtectionErrorMessage(failure, '切换拦截词状态失败。'))
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return false
    } finally {
      togglingBlockIds.value = removeId(togglingBlockIds.value, block.id)
    }
  }

  async function removeBlock(block: ProtectionBlockView): Promise<ProtectionActionResult> {
    const deleteKey = `block-${block.id}`
    if (deletingKeys.value.includes(deleteKey)) {
      return { ok: false, message: '删除处理中。', errorKind: 'unknown' }
    }
    deletingKeys.value = addId(deletingKeys.value, deleteKey)
    try {
      await api.deleteBlock(block.id)
      blocks.value = blocks.value.filter((item) => item.id !== block.id)
      feedback.success('已删除拦截词。')
      return { ok: true, data: undefined }
    } catch (failure) {
      const errorKind = classifyProtectionError(failure)
      const message = resolveProtectionErrorMessage(failure, '删除拦截词失败。')
      feedback.error(message)
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return { ok: false, message, errorKind }
    } finally {
      deletingKeys.value = removeId(deletingKeys.value, deleteKey)
    }
  }

  async function saveFaq(
    input: ProtectionTemplateInput,
    editingId?: number,
  ): Promise<ProtectionActionResult<ProtectionTemplateView>> {
    const validation = validateFaqForm(input)
    if (!validation.valid) {
      return {
        ok: false,
        message: validation.keyError || validation.aliasError || validation.answerError,
        errorKind: 'validation',
      }
    }
    const payload: ProtectionTemplateInput = {
      kind: PROTECTION_TEMPLATE_KIND.FAQ,
      templateKey: validation.key,
      answer: input.answer,
      enabled: input.enabled,
      aliases: validation.normalizedAliases,
    }
    saving.value = true
    try {
      const saved =
        editingId === undefined
          ? await api.createTemplate(payload)
          : await api.updateTemplate(editingId, payload)
      replaceTemplate(saved)
      feedback.success(editingId === undefined ? '已新增 FAQ。' : '已更新 FAQ。')
      return { ok: true, data: saved }
    } catch (failure) {
      const errorKind = classifyProtectionError(failure)
      const message = resolveProtectionErrorMessage(failure, '保存 FAQ 失败。')
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return { ok: false, message, errorKind }
    } finally {
      saving.value = false
    }
  }

  async function toggleFaq(faq: ProtectionTemplateView, nextEnabled: boolean): Promise<boolean> {
    if (faq.enabled === nextEnabled || togglingFaqIds.value.includes(faq.id)) {
      return false
    }
    if (nextEnabled && !hasEnabledAlias(faq)) {
      feedback.error('启用 FAQ 至少需要 1 条启用的触发词。')
      return false
    }
    const previous = faq.enabled
    togglingFaqIds.value = addId(togglingFaqIds.value, faq.id)
    replaceTemplate({ ...faq, enabled: nextEnabled })
    try {
      const updated = await api.updateTemplate(faq.id, {
        kind: PROTECTION_TEMPLATE_KIND.FAQ,
        templateKey: faq.templateKey,
        answer: faq.answer,
        enabled: nextEnabled,
        aliases: faq.aliases,
      })
      replaceTemplate(updated)
      feedback.success(nextEnabled ? '已启用 FAQ。' : '已停用 FAQ。')
      return true
    } catch (failure) {
      // 写失败时立即回滚行内开关状态，保持列表与服务端一致。
      replaceTemplate({ ...faq, enabled: previous })
      feedback.error(resolveProtectionErrorMessage(failure, '切换 FAQ 状态失败。'))
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return false
    } finally {
      togglingFaqIds.value = removeId(togglingFaqIds.value, faq.id)
    }
  }

  async function removeFaq(faq: ProtectionTemplateView): Promise<ProtectionActionResult> {
    if (faq.kind === PROTECTION_TEMPLATE_KIND.SYSTEM_TEMPLATE) {
      const message = '系统模板不可删除。'
      feedback.error(message)
      return { ok: false, message, errorKind: 'conflict' }
    }
    const deleteKey = `faq-${faq.id}`
    if (deletingKeys.value.includes(deleteKey)) {
      return { ok: false, message: '删除处理中。', errorKind: 'unknown' }
    }
    deletingKeys.value = addId(deletingKeys.value, deleteKey)
    try {
      await api.deleteTemplate(faq.id)
      templates.value = templates.value.filter((item) => item.id !== faq.id)
      feedback.success('已删除 FAQ。')
      return { ok: true, data: undefined }
    } catch (failure) {
      const errorKind = classifyProtectionError(failure)
      const message = resolveProtectionErrorMessage(failure, '删除 FAQ 失败。')
      feedback.error(message)
      if (isProtectionNotFoundError(failure)) {
        void loadAll()
      }
      return { ok: false, message, errorKind }
    } finally {
      deletingKeys.value = removeId(deletingKeys.value, deleteKey)
    }
  }

  function resetFilters() {
    keyword.value = ''
    statusFilter.value = 'ALL'
    blockModeFilter.value = 'ALL'
  }

  function dispose() {
    disposed = true
    loadSequence += 1
  }

  return {
    templates,
    blocks,
    systemTemplates,
    faqs,
    filteredBlocks,
    filteredFaqs,
    totalRuleCount,
    loading,
    loadedOnce,
    loadError,
    loadErrorKind,
    saving,
    pending,
    togglingBlockIds,
    togglingFaqIds,
    deletingKeys,
    activeSection,
    keyword,
    statusFilter,
    blockModeFilter,
    hasActiveFilters,
    loadAll,
    saveSystemTemplate,
    saveBlock,
    toggleBlock,
    removeBlock,
    saveFaq,
    toggleFaq,
    removeFaq,
    resetFilters,
    dispose,
  }
}
