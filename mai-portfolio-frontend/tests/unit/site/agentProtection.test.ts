import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_PROTECTION_ERROR_CODE,
  AGENT_PROTECTION_HTTP_STATUS,
  classifyProtectionError,
  PROTECTION_BLOCK_MODE,
  PROTECTION_LIMITS,
  PROTECTION_TEMPLATE_KIND,
  resolveProtectionErrorMessage,
  type ProtectionBlockView,
  type ProtectionTemplateView,
} from '../../../app/api/agentProtection'
import { ApiRequestError } from '../../../app/api/request'
import { useAgentProtectionAdmin } from '../../../app/composables/useAgentProtectionAdmin'
import {
  countCodePoints,
  filterProtectionBlocks,
  filterProtectionFaqs,
  getSystemTemplateMeta,
  normalizeProtectionPhrase,
  sortProtectionBlocks,
  validateAliasPhrase,
  validateBlockForm,
  validateBlockPhrase,
  validateBlockPriority,
  validateFaqAnswer,
  validateFaqForm,
  validateFaqTemplateKey,
  validateSingleAlias,
  validateSystemTemplateAnswer,
} from '../../../app/utils/agent/protectionRules'

const api = vi.hoisted(() => ({
  listTemplates: vi.fn(),
  getTemplate: vi.fn(),
  createTemplate: vi.fn(),
  updateTemplate: vi.fn(),
  deleteTemplate: vi.fn(),
  listBlocks: vi.fn(),
  getBlock: vi.fn(),
  createBlock: vi.fn(),
  updateBlock: vi.fn(),
  deleteBlock: vi.fn(),
}))

const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: () => ({ request: vi.fn() }),
}))

vi.mock('../../../app/api/agentProtection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../app/api/agentProtection')>()
  return {
    ...actual,
    useAgentProtectionApi: () => api,
  }
})
vi.mock('../../../app/composables/useFeedback', () => ({ useFeedback: () => feedback }))

function sampleSystemTemplate(
  overrides: Partial<ProtectionTemplateView> = {},
): ProtectionTemplateView {
  return {
    id: 1,
    kind: PROTECTION_TEMPLATE_KIND.SYSTEM_TEMPLATE,
    templateKey: 'system_refusal',
    answer: '当前问题超出站内导览范围，欢迎继续查看文章与项目。',
    enabled: true,
    aliases: [],
    ...overrides,
  }
}

function sampleFaq(overrides: Partial<ProtectionTemplateView> = {}): ProtectionTemplateView {
  return {
    id: 10,
    kind: PROTECTION_TEMPLATE_KIND.FAQ,
    templateKey: 'deploy-guide',
    answer: '可以在站内项目页查看部署说明与架构文档。',
    enabled: true,
    aliases: [
      { phrase: '部署说明', enabled: true },
      { phrase: '架构文档', enabled: false },
    ],
    ...overrides,
  }
}

function sampleBlock(overrides: Partial<ProtectionBlockView> = {}): ProtectionBlockView {
  return {
    id: 101,
    mode: PROTECTION_BLOCK_MODE.CONTAINS,
    phrase: '示例短语',
    priority: 100,
    enabled: true,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.listTemplates.mockResolvedValue([
    sampleSystemTemplate(),
    sampleSystemTemplate({
      id: 2,
      templateKey: 'system_offline',
      answer: 'AI 向导暂时离线，可以先浏览站内文章。',
    }),
    sampleFaq(),
  ])
  api.listBlocks.mockResolvedValue([
    sampleBlock({ id: 201, phrase: '第二示例', priority: 200 }),
    sampleBlock({ id: 102, phrase: 'alpha_word', mode: PROTECTION_BLOCK_MODE.WORD, priority: 50 }),
    sampleBlock({ id: 101, phrase: '第一示例', priority: 50 }),
  ])
  api.createBlock.mockImplementation(async (body) => ({
    id: 301,
    ...body,
    phrase: normalizeProtectionPhrase(body.phrase),
  }))
  api.updateBlock.mockImplementation(async (id, body) => ({
    id,
    ...body,
    phrase: normalizeProtectionPhrase(body.phrase),
  }))
  api.deleteBlock.mockResolvedValue(undefined)
  api.createTemplate.mockImplementation(async (body) => ({
    id: 30,
    kind: PROTECTION_TEMPLATE_KIND.FAQ,
    ...body,
    aliases: body.aliases.map((alias: { phrase: string; enabled: boolean }) => ({
      phrase: normalizeProtectionPhrase(alias.phrase),
      enabled: alias.enabled,
    })),
  }))
  api.updateTemplate.mockImplementation(async (id, body) => ({
    id,
    kind: body.kind ?? PROTECTION_TEMPLATE_KIND.FAQ,
    ...body,
    aliases: body.aliases.map((alias: { phrase: string; enabled: boolean }) => ({
      phrase: normalizeProtectionPhrase(alias.phrase),
      enabled: alias.enabled,
    })),
  }))
  api.deleteTemplate.mockResolvedValue(undefined)
})

describe('保护规则短语归一化与纯校验', () => {
  it('按 NFKC、小写、去零宽字符、折叠空白与仅去首尾空格归一化，并覆盖组合字符与码点边界', () => {
    expect(
      normalizeProtectionPhrase(
        '  Ａｌｐｈａ\u200B\u200C\u200D\u2060\uFEFF\t\n  Ｂｅｔａ　１２３  ',
      ),
    ).toBe('alpha beta 123')
    // U+001F 控制字符不得被首尾裁剪静默吞掉，留待校验层拒绝
    expect(normalizeProtectionPhrase(' \u001F示例短语 ')).toBe('\u001F示例短语')
    // a + ZWSP + 组合上圆圈：单次归一化结果为 2 个码点 'a\u030A'（合法 CONTAINS），不可二次 NFKC 塌缩为单码点 'å'
    const zwspCombining = 'a\u200B\u030A'
    expect(normalizeProtectionPhrase(zwspCombining)).toBe('a\u030A')
    expect(countCodePoints(normalizeProtectionPhrase(zwspCombining))).toBe(2)
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, zwspCombining).error).toBe('')
    expect(validateAliasPhrase(zwspCombining)).toEqual({ normalized: 'a\u030A', error: '' })

    expect(countCodePoints('示例😀短语')).toBe(5)
    expect('示例😀短语'.length).toBe(6)
  })

  it('校验系统模板元信息映射与未知 key 回落', () => {
    expect(getSystemTemplateMeta('system_refusal').label).toBe('拒答文案')
    expect(getSystemTemplateMeta('system_offline').label).toBe('离线导览')
    expect(getSystemTemplateMeta('system_custom').label).toBe('system_custom')
  })

  it('校验拦截词 WORD 与 CONTAINS 模式、控制字符、长度与优先级边界', () => {
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.WORD, 'Alpha_01').error).toBe('')
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.WORD, 'alpha-01').error).toContain('英文整词')
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.WORD, '示例短语').error).toContain('英文整词')

    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, 'alpha_word').error).toContain(
      '英文整词',
    )
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, '测').error).toContain('2')
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, '示例短语').error).toBe('')
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, 'alpha beta').error).toBe('')

    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, '示例\u0007短语').error).toContain(
      '控制字符',
    )
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, '\u001F示例短语').error).toContain(
      '控制字符',
    )

    // 120 个码点（含代理对）应通过，121 个码点应拒绝
    const exact120 = '😀'.repeat(PROTECTION_LIMITS.MAX_BLOCK_PHRASE_LENGTH)
    const over120 = `${exact120}😀`
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, exact120).error).toBe('')
    expect(validateBlockPhrase(PROTECTION_BLOCK_MODE.CONTAINS, over120).error).toContain('120')

    expect(validateBlockPriority(0)).toBe('')
    expect(validateBlockPriority(999)).toBe('')
    expect(validateBlockPriority(-1)).toContain('0–999')
    expect(validateBlockPriority(1000)).toContain('0–999')
    expect(validateBlockPriority(10.5)).toContain('整数')
    expect(validateBlockPriority(Number.NaN)).toContain('整数')

    const formResult = validateBlockForm({
      mode: PROTECTION_BLOCK_MODE.WORD,
      phrase: '  ALPHA_WORD  ',
      priority: 100,
    })
    expect(formResult.valid).toBe(true)
    expect(formResult.normalizedPhrase).toBe('alpha_word')
  })

  it('校验模板标识、Unicode White_Space 空白正文判定、码点长度、别名上限与启用约束', () => {
    expect(validateFaqTemplateKey('deploy-guide_01').error).toBe('')
    expect(validateFaqTemplateKey('system_custom').error).toContain('system_')
    expect(validateFaqTemplateKey('UpperCase').error).toContain('小写字母')
    expect(validateFaqTemplateKey('1invalid').error).toContain('小写字母')
    expect(validateFaqTemplateKey(`a${'b'.repeat(64)}`).error).toContain('64')

    expect(validateSystemTemplateAnswer('   ')).toContain('不能为空')
    // 对齐 Java UNICODE_CHARACTER_CLASS：U+0085 属于 White_Space 须拒绝，U+FEFF 非 White_Space 须放行
    expect(validateSystemTemplateAnswer('\u0085')).toContain('不能为空')
    expect(validateFaqAnswer('\u0085')).toContain('不能为空')
    expect(validateSystemTemplateAnswer('\uFEFF')).toBe('')
    expect(validateFaqAnswer('\uFEFF')).toBe('')

    expect(validateSystemTemplateAnswer('示例\0正文')).toContain('空字符')
    expect(validateSystemTemplateAnswer('😀'.repeat(400))).toBe('')
    expect(validateSystemTemplateAnswer('😀'.repeat(401))).toContain('400')

    expect(validateFaqAnswer('😀'.repeat(2000))).toBe('')
    expect(validateFaqAnswer('😀'.repeat(2001))).toContain('2000')

    // 别名重复、超 80 码点、超 16 条均拒绝
    expect(
      validateSingleAlias(' 部署说明 ', [{ phrase: '部署说明', enabled: true }]).error,
    ).toContain('已存在')
    expect(validateSingleAlias('😀'.repeat(80), []).error).toBe('')
    expect(validateSingleAlias('😀'.repeat(81), []).error).toContain('80')
    expect(validateSingleAlias('含控制\u0007符', []).error).toContain('控制字符')

    const sixteenAliases = Array.from({ length: PROTECTION_LIMITS.MAX_ALIASES }, (_, index) => ({
      phrase: `示例触发词 ${index + 1}`,
      enabled: true,
    }))
    expect(validateSingleAlias('第十七条触发词', sixteenAliases).error).toContain('16')

    // 启用 FAQ 无启用触发词拒绝；停用 FAQ 允许空触发词
    expect(
      validateFaqForm({
        templateKey: 'deploy-guide',
        answer: '部署说明正文',
        enabled: true,
        aliases: [{ phrase: '部署说明', enabled: false }],
      }).aliasError,
    ).toContain('至少需要 1 条启用的触发词')

    expect(
      validateFaqForm({
        templateKey: 'deploy-guide',
        answer: '部署说明正文',
        enabled: false,
        aliases: [],
      }).valid,
    ).toBe(true)
  })

  it('按 priority ASC、同优先级 WORD 先于 CONTAINS、再按 id ASC 排序，并支持关键词/状态/模式筛选', () => {
    const blocks = [
      sampleBlock({ id: 3, phrase: '第三示例', priority: 20, enabled: true }),
      sampleBlock({
        id: 2,
        phrase: 'beta_token',
        mode: PROTECTION_BLOCK_MODE.WORD,
        priority: 10,
        enabled: false,
      }),
      sampleBlock({
        id: 1,
        phrase: '第一示例',
        mode: PROTECTION_BLOCK_MODE.CONTAINS,
        priority: 10,
        enabled: true,
      }),
      sampleBlock({
        id: 5,
        phrase: 'alpha_token',
        mode: PROTECTION_BLOCK_MODE.WORD,
        priority: 10,
        enabled: true,
      }),
    ]
    // priority=10 时 WORD(id=2, 5) 排在 CONTAINS(id=1) 之前，再排 priority=20(id=3)
    expect(sortProtectionBlocks(blocks).map((item) => item.id)).toEqual([2, 5, 1, 3])
    expect(
      filterProtectionBlocks(blocks, {
        keyword: '  BETA_TOKEN ',
        status: 'DISABLED',
        mode: PROTECTION_BLOCK_MODE.WORD,
      }).map((item) => item.id),
    ).toEqual([2])

    const faqs = [
      sampleFaq({ id: 10, templateKey: 'deploy-guide', enabled: true }),
      sampleFaq({
        id: 11,
        templateKey: 'contact-note',
        answer: '联系站长说明',
        enabled: false,
        aliases: [{ phrase: '联系方式', enabled: true }],
      }),
    ]
    expect(filterProtectionFaqs(faqs, { keyword: '联系方式', status: 'DISABLED' })).toHaveLength(1)
    expect(filterProtectionFaqs(faqs, { keyword: 'deploy', status: 'ENABLED' })).toHaveLength(1)
  })
})

describe('协议错误码分类与提示解析', () => {
  it('集中识别 404、409、422、503 状态码与业务码并提供兜底文案', () => {
    const notFound = new ApiRequestError(
      '',
      AGENT_PROTECTION_HTTP_STATUS.NOT_FOUND,
      AGENT_PROTECTION_ERROR_CODE.NOT_FOUND,
    )
    const conflict = new ApiRequestError(
      '规则已存在',
      AGENT_PROTECTION_HTTP_STATUS.CONFLICT,
      AGENT_PROTECTION_ERROR_CODE.DATA_CONFLICT,
    )
    const validation = new ApiRequestError(
      '',
      AGENT_PROTECTION_HTTP_STATUS.UNPROCESSABLE_ENTITY,
      AGENT_PROTECTION_ERROR_CODE.VALIDATION_FAILED,
    )
    const unavailable = new ApiRequestError(
      '',
      AGENT_PROTECTION_HTTP_STATUS.SERVICE_UNAVAILABLE,
      AGENT_PROTECTION_ERROR_CODE.AGENT_UNAVAILABLE,
    )

    expect(classifyProtectionError(notFound)).toBe('not_found')
    expect(resolveProtectionErrorMessage(notFound, '兜底')).toContain('不存在')

    expect(classifyProtectionError(conflict)).toBe('conflict')
    expect(resolveProtectionErrorMessage(conflict, '兜底')).toBe('规则已存在')

    expect(classifyProtectionError(validation)).toBe('validation')
    expect(resolveProtectionErrorMessage(validation, '兜底')).toContain('不符合规则')

    expect(classifyProtectionError(unavailable)).toBe('unavailable')
    expect(resolveProtectionErrorMessage(unavailable, '兜底')).toContain('暂不可用')
  })
})

describe('数字人保护规则后台状态协调', () => {
  it('并发加载丢弃陈旧响应、按后端匹配顺序排序并按全量口径统计总规则容量', async () => {
    const admin = useAgentProtectionAdmin()
    let resolveSlowTemplates!: (value: ProtectionTemplateView[]) => void
    api.listTemplates.mockReturnValueOnce(
      new Promise<ProtectionTemplateView[]>((resolve) => {
        resolveSlowTemplates = resolve
      }),
    )

    const slowLoad = admin.loadAll()
    await admin.loadAll()

    expect(admin.systemTemplates.value.map((item) => item.templateKey)).toEqual([
      'system_refusal',
      'system_offline',
    ])
    expect(admin.faqs.value.map((item) => item.templateKey)).toEqual(['deploy-guide'])
    // priority=50 时 WORD(id=102) 排在 CONTAINS(id=101) 之前，再排 priority=200(id=201)
    expect(admin.filteredBlocks.value.map((item) => item.id)).toEqual([102, 101, 201])
    // 3 条拦截词 + 2 条 FAQ 别名（含停用项）= 5
    expect(admin.totalRuleCount.value).toBe(5)

    // 迟到的旧响应不能覆盖已加载的新数据
    resolveSlowTemplates([sampleSystemTemplate({ id: 99, answer: '陈旧内容' })])
    await slowLoad
    expect(admin.systemTemplates.value.map((item) => item.id)).toEqual([1, 2])
  })

  it('更新系统模板时严格保留原 kind、templateKey、enabled 与空 aliases', async () => {
    const admin = useAgentProtectionAdmin()
    await admin.loadAll()
    const target = admin.systemTemplates.value[0]!

    const result = await admin.saveSystemTemplate(target, '新的系统兜底回复正文')
    expect(result.ok).toBe(true)
    expect(api.updateTemplate).toHaveBeenCalledWith(target.id, {
      kind: PROTECTION_TEMPLATE_KIND.SYSTEM_TEMPLATE,
      templateKey: 'system_refusal',
      answer: '新的系统兜底回复正文',
      enabled: true,
      aliases: [],
    })
    expect(admin.systemTemplates.value[0]?.answer).toBe('新的系统兜底回复正文')
    expect(feedback.success).toHaveBeenCalled()
  })

  it('拦截词与 FAQ 写接口提交原始输入（不重复归一化），确保 a\\u200B\\u030A 等组合字符交由后端单次归一化', async () => {
    const admin = useAgentProtectionAdmin()
    await admin.loadAll()

    const rawCombining = 'a\u200B\u030A'
    const blockResult = await admin.saveBlock({
      mode: PROTECTION_BLOCK_MODE.CONTAINS,
      phrase: rawCombining,
      priority: 10,
      enabled: true,
    })
    expect(blockResult.ok).toBe(true)
    expect(api.createBlock).toHaveBeenCalledWith({
      mode: PROTECTION_BLOCK_MODE.CONTAINS,
      phrase: rawCombining,
      priority: 10,
      enabled: true,
    })

    const faqResult = await admin.saveFaq({
      templateKey: 'combining-demo',
      answer: '组合字符示例回复',
      enabled: true,
      aliases: [{ phrase: rawCombining, enabled: true }],
    })
    expect(faqResult.ok).toBe(true)
    expect(api.createTemplate).toHaveBeenCalledWith({
      kind: PROTECTION_TEMPLATE_KIND.FAQ,
      templateKey: 'combining-demo',
      answer: '组合字符示例回复',
      enabled: true,
      aliases: [{ phrase: rawCombining, enabled: true }],
    })
  })

  it('同行写入互斥：启停进行中拦截同行编辑/删除；迟到的旧刷新响应不能覆盖新写入或复活已删行', async () => {
    const admin = useAgentProtectionAdmin()
    await admin.loadAll()

    // 1. 同一拦截词在 toggle 进行中时，同行 saveBlock / removeBlock 须被互斥阻断
    const block101 = admin.blocks.value.find((item) => item.id === 101)!
    let resolveToggle!: (value: ProtectionBlockView) => void
    api.updateBlock.mockReturnValueOnce(
      new Promise<ProtectionBlockView>((resolve) => {
        resolveToggle = resolve
      }),
    )
    const togglePromise = admin.toggleBlock(block101, false)
    expect(admin.isBlockBusy(101)).toBe(true)

    const concurrentEdit = await admin.saveBlock(
      { mode: block101.mode, phrase: '同行并发编辑', priority: 10, enabled: true },
      101,
    )
    const concurrentDelete = await admin.removeBlock(block101)
    expect(concurrentEdit.ok).toBe(false)
    expect(concurrentDelete.ok).toBe(false)
    expect(api.deleteBlock).not.toHaveBeenCalled()

    resolveToggle({ ...block101, enabled: false })
    expect(await togglePromise).toBe(true)
    expect(admin.isBlockBusy(101)).toBe(false)

    // 2. 同一 FAQ 在 toggle 进行中时，同行 saveFaq / removeFaq 须被互斥阻断
    const faq10 = admin.faqs.value.find((item) => item.id === 10)!
    let resolveFaqToggle!: (value: ProtectionTemplateView) => void
    api.updateTemplate.mockReturnValueOnce(
      new Promise<ProtectionTemplateView>((resolve) => {
        resolveFaqToggle = resolve
      }),
    )
    const faqTogglePromise = admin.toggleFaq(faq10, false)
    expect(admin.isFaqBusy(10)).toBe(true)

    const concurrentFaqEdit = await admin.saveFaq(
      {
        templateKey: faq10.templateKey,
        answer: '同行并发编辑正文',
        enabled: true,
        aliases: faq10.aliases,
      },
      10,
    )
    const concurrentFaqDelete = await admin.removeFaq(faq10)
    expect(concurrentFaqEdit.ok).toBe(false)
    expect(concurrentFaqDelete.ok).toBe(false)
    expect(api.deleteTemplate).not.toHaveBeenCalled()

    resolveFaqToggle({ ...faq10, enabled: false })
    expect(await faqTogglePromise).toBe(true)
    expect(admin.isFaqBusy(10)).toBe(false)

    // 3. 发起慢 loadAll，期间删除 block 101；旧 loadAll 晚到返回含 101 的快照时不得复活该行
    let resolveStaleBlocks!: (value: ProtectionBlockView[]) => void
    api.listBlocks.mockReturnValueOnce(
      new Promise<ProtectionBlockView[]>((resolve) => {
        resolveStaleBlocks = resolve
      }),
    )
    const staleLoad = admin.loadAll()
    const latestBlock101 = admin.blocks.value.find((item) => item.id === 101)!
    const removeResult = await admin.removeBlock(latestBlock101)
    expect(removeResult.ok).toBe(true)
    expect(admin.blocks.value.some((item) => item.id === 101)).toBe(false)

    resolveStaleBlocks([
      sampleBlock({ id: 101, phrase: '陈旧快照中的已删行', priority: 50 }),
      sampleBlock({ id: 201, phrase: '第二示例', priority: 200 }),
    ])
    expect(await staleLoad).toBe(false)
    expect(admin.blocks.value.some((item) => item.id === 101)).toBe(false)
    expect(admin.loading.value).toBe(false)
  })

  it('拦截词行内启停写失败时自动回滚，404 时触发回源刷新', async () => {
    const admin = useAgentProtectionAdmin()
    await admin.loadAll()

    const target = admin.blocks.value.find((item) => item.id === 101)!
    api.updateBlock.mockRejectedValueOnce(
      new ApiRequestError(
        '暂时无法保存配置',
        AGENT_PROTECTION_HTTP_STATUS.SERVICE_UNAVAILABLE,
        AGENT_PROTECTION_ERROR_CODE.AGENT_UNAVAILABLE,
      ),
    )
    expect(await admin.toggleBlock(target, false)).toBe(false)
    expect(admin.blocks.value.find((item) => item.id === 101)?.enabled).toBe(true)
    expect(feedback.error).toHaveBeenCalledWith('暂时无法保存配置')

    const listCallsBefore = api.listBlocks.mock.calls.length
    // 404 时即便后续回源尚未完成，也必须先从本地移除已删项，避免旧行残留
    let resolveReloadBlocks!: (value: ProtectionBlockView[]) => void
    api.listBlocks.mockReturnValueOnce(
      new Promise<ProtectionBlockView[]>((resolve) => {
        resolveReloadBlocks = resolve
      }),
    )
    api.updateBlock.mockRejectedValueOnce(
      new ApiRequestError(
        '黑名单规则不存在。',
        AGENT_PROTECTION_HTTP_STATUS.NOT_FOUND,
        AGENT_PROTECTION_ERROR_CODE.NOT_FOUND,
      ),
    )
    expect(await admin.toggleBlock(target, false)).toBe(false)
    expect(admin.blocks.value.some((item) => item.id === 101)).toBe(false)
    expect(api.listBlocks.mock.calls.length).toBeGreaterThan(listCallsBefore)
    resolveReloadBlocks([
      sampleBlock({ id: 201, phrase: '第二示例', priority: 200 }),
      sampleBlock({
        id: 102,
        phrase: 'alpha_word',
        mode: PROTECTION_BLOCK_MODE.WORD,
        priority: 50,
      }),
    ])
  })

  it('FAQ 保存处理 409/422 错误，行内启用校验至少 1 条启用触发词且失败回滚，禁止删除系统模板', async () => {
    const admin = useAgentProtectionAdmin()
    await admin.loadAll()

    api.createTemplate.mockRejectedValueOnce(
      new ApiRequestError(
        '模板键或规则已存在。',
        AGENT_PROTECTION_HTTP_STATUS.CONFLICT,
        AGENT_PROTECTION_ERROR_CODE.DATA_CONFLICT,
      ),
    )
    const conflictResult = await admin.saveFaq({
      templateKey: 'deploy-guide',
      answer: '重复键测试正文',
      enabled: true,
      aliases: [{ phrase: '部署说明', enabled: true }],
    })
    expect(conflictResult).toEqual({
      ok: false,
      message: '模板键或规则已存在。',
      errorKind: 'conflict',
    })

    // 停用且无启用触发词的 FAQ 禁止直接行内启用
    const noActiveAliasFaq = sampleFaq({
      id: 20,
      templateKey: 'draft-faq',
      enabled: false,
      aliases: [{ phrase: '示例草稿词', enabled: false }],
    })
    admin.templates.value = [...admin.templates.value, noActiveAliasFaq]
    expect(await admin.toggleFaq(noActiveAliasFaq, true)).toBe(false)
    expect(api.updateTemplate).not.toHaveBeenCalled()

    // 有效 FAQ 行内停用失败时自动回滚
    const activeFaq = admin.faqs.value.find((item) => item.id === 10)!
    api.updateTemplate.mockRejectedValueOnce(
      new ApiRequestError(
        '字段校验未通过',
        AGENT_PROTECTION_HTTP_STATUS.UNPROCESSABLE_ENTITY,
        AGENT_PROTECTION_ERROR_CODE.VALIDATION_FAILED,
      ),
    )
    expect(await admin.toggleFaq(activeFaq, false)).toBe(false)
    expect(admin.faqs.value.find((item) => item.id === 10)?.enabled).toBe(true)

    // 尝试删除系统模板在本地即被阻断
    const systemTemplate = admin.systemTemplates.value[0]!
    const blockedDelete = await admin.removeFaq(systemTemplate)
    expect(blockedDelete.ok).toBe(false)
    expect(api.deleteTemplate).not.toHaveBeenCalled()

    // 删除普通 FAQ 成功
    const deleteFaqResult = await admin.removeFaq(activeFaq)
    expect(deleteFaqResult.ok).toBe(true)
    expect(admin.faqs.value.some((item) => item.id === 10)).toBe(false)
  })
})
