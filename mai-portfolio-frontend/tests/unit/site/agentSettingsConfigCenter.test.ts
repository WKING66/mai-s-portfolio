import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_SETTINGS_ERROR_CODE,
  AGENT_SETTINGS_HTTP_STATUS,
  classifyAgentSettingsError,
  resolveAgentSettingsErrorMessage,
  shouldRefreshCatalogOnError,
  useAgentSettingsApi,
  type AgentModel,
  type AgentModelCatalog,
  type AgentProvider,
} from '../../../app/api/agentSettings'
import { ApiRequestError } from '../../../app/api/request'
import { AUTH_ACCESS } from '../../../app/constants/auth'
import {
  useAgentConfigCenter,
  type TabDirtyHandler,
} from '../../../app/composables/useAgentConfigCenter'
import {
  AGENT_CONFIG_TABS,
  checkModelDeletionGuard,
  checkProviderDeletionGuard,
  countRouteChanges,
  filterProviderModels,
  filterProviders,
  formatModelConfigSummary,
  getModelRouteReferences,
  promoteRoutePrimary,
  reorderRouteIds,
} from '../../../app/utils/agent/configCenter'

const authRequest = vi.hoisted(() => vi.fn())
const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: () => ({ request: authRequest }),
}))
vi.mock('../../../app/composables/useFeedback', () => ({
  useFeedback: () => feedback,
}))

function readFrontendSource(relativePath: string): string {
  return readFileSync(new URL(`../../../${relativePath}`, import.meta.url), 'utf8')
}

function sampleProvider(overrides: Partial<AgentProvider> = {}): AgentProvider {
  return {
    id: 1,
    title: '阿里云百炼',
    providerCode: 'bailian',
    apiProtocol: 1,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    walletKey: 'bailian-main',
    keyConfigured: true,
    revision: 3,
    ...overrides,
  }
}

function sampleModel(overrides: Partial<AgentModel> = {}): AgentModel {
  return {
    id: 101,
    modelProviderId: 1,
    modelKey: 'qwen-plus',
    modelNickname: 'Qwen Plus',
    modelType: 1,
    config: { maxOutputTokens: 2048, enableThink: false },
    isActive: true,
    revision: 2,
    ...overrides,
  }
}

function sampleCatalog(overrides: Partial<AgentModelCatalog> = {}): AgentModelCatalog {
  return {
    providers: [
      sampleProvider({ id: 1, title: '阿里云百炼', providerCode: 'bailian' }),
      sampleProvider({
        id: 2,
        title: 'DeepSeek 官方',
        providerCode: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        walletKey: null,
        keyConfigured: false,
      }),
    ],
    models: [
      sampleModel({ id: 101, modelProviderId: 1, modelNickname: 'Qwen Plus', modelType: 1 }),
      sampleModel({
        id: 102,
        modelProviderId: 1,
        modelKey: 'text-embedding-v3',
        modelNickname: '百炼向量 v3',
        modelType: 2,
        config: { dimensions: 1024 },
      }),
      sampleModel({
        id: 103,
        modelProviderId: 1,
        modelKey: 'qwen-turbo',
        modelNickname: 'Qwen Turbo',
        modelType: 1,
        isActive: false,
      }),
    ],
    routes: [
      { type: 1, modelIds: [101] },
      { type: 2, modelIds: [102] },
    ],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('数字人配置中心 API 与协议错误码契约', () => {
  it('deleteProvider 与 deleteModel 调用受保护 DELETE 端点并要求 OWNER 权限', async () => {
    authRequest.mockResolvedValue(null)
    const api = useAgentSettingsApi()

    await api.deleteProvider(12)
    expect(authRequest).toHaveBeenLastCalledWith(
      '/api/v1/admin/agent/settings/catalog/providers/12',
      { method: 'DELETE' },
      AUTH_ACCESS.OWNER,
      '删除供应商失败',
    )

    await api.deleteModel(88)
    expect(authRequest).toHaveBeenLastCalledWith(
      '/api/v1/admin/agent/settings/catalog/models/88',
      { method: 'DELETE' },
      AUTH_ACCESS.OWNER,
      '删除模型失败',
    )
  })

  it('集中识别 409/404 与业务错误码并决策自动刷新目录与中文提示', () => {
    const inRoute = new ApiRequestError(
      '模型仍在执行链中引用，无法删除。',
      AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
      AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE,
    )
    const hasModels = new ApiRequestError(
      '',
      AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
      AGENT_SETTINGS_ERROR_CODE.PROVIDER_HAS_MODELS,
    )
    const conflict = new ApiRequestError(
      '目录已被其他操作更新',
      AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
      AGENT_SETTINGS_ERROR_CODE.CONFLICT,
    )
    const notFound = new ApiRequestError(
      '',
      AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND,
      AGENT_SETTINGS_ERROR_CODE.NOT_FOUND,
    )
    const unknown = new Error('网络超时')

    expect(classifyAgentSettingsError(inRoute)).toBe('model_in_route')
    expect(shouldRefreshCatalogOnError(inRoute)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(inRoute, '兜底')).toBe(
      '模型仍在执行链中引用，无法删除。',
    )

    expect(classifyAgentSettingsError(hasModels)).toBe('provider_has_models')
    expect(shouldRefreshCatalogOnError(hasModels)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(hasModels, '兜底')).toContain('先删除其下全部模型')

    expect(classifyAgentSettingsError(conflict)).toBe('conflict')
    expect(shouldRefreshCatalogOnError(conflict)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(conflict, '兜底')).toBe('目录已被其他操作更新')

    expect(classifyAgentSettingsError(notFound)).toBe('not_found')
    expect(shouldRefreshCatalogOnError(notFound)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(notFound, '兜底')).toContain('不存在或已被删除')

    expect(classifyAgentSettingsError(unknown)).toBe('unknown')
    expect(shouldRefreshCatalogOnError(unknown)).toBe(false)
    expect(resolveAgentSettingsErrorMessage(unknown, '兜底')).toBe('网络超时')
  })
})

describe('5 Tab 收口、界面去内部术语与固定视口工作台结构', () => {
  it('收口为 5 个清晰 Tab 且顺序与文案准确', () => {
    expect(AGENT_CONFIG_TABS.map((item) => [item.value, item.label])).toEqual([
      ['providers', '供应商与模型'],
      ['routes', '执行链'],
      ['wallets', '钱包'],
      ['prompts', 'Prompt'],
      ['site-protection', '站点与保护'],
    ])
  })

  it('所有配置中心界面文件均不出现内部架构术语，且保留固定视口、顶部执行链操作栏与离开守卫', () => {
    const uiFiles = [
      'app/pages/admin/agent-settings.vue',
      'app/components/admin/AgentSettingsEditor.vue',
      'app/components/admin/AgentProvidersWorkspace.vue',
      'app/components/admin/AgentCatalogDeleteModal.vue',
      'app/components/admin/AgentExecutionChain.vue',
      'app/components/admin/AgentUnsavedSwitchModal.vue',
      'app/components/admin/AgentWallets.vue',
      'app/components/admin/AgentPromptEditor.vue',
      'app/components/admin/AgentSiteProtectionPanel.vue',
      'app/components/admin/AgentSiteSettings.vue',
    ]

    for (const file of uiFiles) {
      const content = readFrontendSource(file)
      expect(content).not.toContain('模型网关域')
      expect(content).not.toContain('站点业务域')
    }

    const pageSource = readFrontendSource('app/pages/admin/agent-settings.vue')
    expect(pageSource).toContain('contained')

    const routeSource = readFrontendSource('app/components/admin/AgentExecutionChain.vue')
    const headerMatch = routeSource.match(/<header[\s\S]*?<\/header>/)
    expect(headerMatch?.[0]).toContain('撤销更改')
    expect(headerMatch?.[0]).toContain('保存执行链')
    expect(routeSource).not.toContain('撤销未保存修改')

    const editorSource = readFrontendSource('app/components/admin/AgentSettingsEditor.vue')
    expect(editorSource).toContain('useAdminFormLeave(dirty, saving)')
    expect(editorSource).toContain('AgentUnsavedSwitchModal')
    expect(editorSource).toContain('AgentSiteProtectionPanel')
  })
})

describe('Master-Detail 筛选、执行链辅助与受保护删除纯规则', () => {
  it('按关键词与能力类型筛选供应商和模型，并格式化模型摘要', () => {
    const catalog = sampleCatalog()
    expect(filterProviders(catalog.providers, 'deepseek').map((p) => p.id)).toEqual([2])
    expect(filterProviders(catalog.providers, 'bailian-main').map((p) => p.id)).toEqual([1])

    expect(filterProviderModels(catalog.models, 1, '', '2').map((m) => m.id)).toEqual([102])
    expect(filterProviderModels(catalog.models, 1, 'turbo', '1').map((m) => m.id)).toEqual([103])

    expect(formatModelConfigSummary(catalog.models[0]!)).toBe('最大输出 2048 · 思考关闭')
    expect(formatModelConfigSummary(catalog.models[1]!)).toBe('1024 维向量')
  })

  it('准确识别执行链引用、计算顺位变更与调整主备顺序', () => {
    const catalog = sampleCatalog({
      routes: [
        { type: 1, modelIds: [101, 103] },
        { type: 2, modelIds: [102] },
      ],
    })

    expect(getModelRouteReferences(catalog.routes, 101)).toEqual([
      expect.objectContaining({ type: 1, rank: 1, label: 'Chat 主用' }),
    ])
    expect(getModelRouteReferences(catalog.routes, 103)).toEqual([
      expect.objectContaining({ type: 1, rank: 2, label: 'Chat 备用 #1' }),
    ])
    expect(checkModelDeletionGuard(catalog, 101).blocked).toBe(true)
    expect(checkProviderDeletionGuard(catalog, 1)).toEqual(
      expect.objectContaining({ blocked: true, modelCount: 3 }),
    )
    expect(checkProviderDeletionGuard(catalog, 2)).toEqual({ blocked: false, modelCount: 0 })

    expect(reorderRouteIds([101, 103, 104], 1, -1)).toEqual([103, 101, 104])
    expect(promoteRoutePrimary([101, 103, 104], 2)).toEqual([104, 101, 103])
    expect(countRouteChanges([101, 103], [103, 101])).toBe(1)
    expect(countRouteChanges([101], [101, 103])).toBe(1)
  })
})

describe('配置中心状态协调：Master-Detail 切换、受保护删除与未保存切 Tab 守卫', () => {
  it('加载目录后默认选中首家供应商，切换供应商时自动重置模型筛选条件', async () => {
    const catalog = sampleCatalog()
    authRequest.mockResolvedValueOnce(catalog)

    const center = useAgentConfigCenter()
    expect(await center.readCatalog()).toBe(true)
    expect(center.selectedProvider.value?.id).toBe(1)
    expect(center.selectedProviderModels.value).toHaveLength(3)

    center.modelQuery.value = 'turbo'
    center.modelTypeFilter.value = '1'
    expect(center.selectedProviderModels.value.map((m) => m.id)).toEqual([103])

    center.selectProvider(2)
    expect(center.selectedProvider.value?.id).toBe(2)
    expect(center.modelQuery.value).toBe('')
    expect(center.modelTypeFilter.value).toBe('all')
    expect(center.selectedProviderModels.value).toEqual([])
  })

  it('删除执行链占用模型或非空供应商时在本地直接拦截，并支持一键跳转执行链定位', async () => {
    const catalog = sampleCatalog()
    authRequest.mockResolvedValueOnce(catalog)

    const center = useAgentConfigCenter()
    await center.readCatalog()

    // 1. 占用中的模型在本地拦截，不触发 DELETE 请求
    const usedModel = catalog.models[0]!
    center.requestDeleteModel(usedModel)
    expect(center.deleteModal.value?.kind).toBe('blocked-model')
    if (center.deleteModal.value?.kind === 'blocked-model') {
      expect(center.deleteModal.value.references[0]?.detail).toContain('对话回答（CHAT）')
    }
    expect(authRequest).toHaveBeenCalledTimes(1)

    // 点击「前往执行链」切换至 routes Tab 并记录高亮定位目标
    const cleanHandler: TabDirtyHandler = { isDirty: () => false, isPending: () => false }
    center.jumpToRouteForModel(usedModel, 1, cleanHandler)
    expect(center.deleteModal.value).toBeNull()
    expect(center.activeTab.value).toBe('routes')
    expect(center.routeFocus.value).toEqual({ type: 1, modelId: 101 })

    // 2. 仍有模型的供应商在本地拦截，不触发 DELETE 请求
    center.requestDeleteProvider(catalog.providers[0]!)
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({ kind: 'blocked-provider', modelCount: 3 }),
    )
    expect(authRequest).toHaveBeenCalledTimes(1)
  })

  it('未占用模型与空供应商经二次确认后调用 DELETE 并刷新目录；服务端 409/404 自动回源同步', async () => {
    const initial = sampleCatalog()
    const afterDeleteModel = sampleCatalog({
      models: initial.models.filter((m) => m.id !== 103),
    })
    const afterDeleteProvider = sampleCatalog({
      providers: [initial.providers[0]!],
      models: afterDeleteModel.models,
    })

    authRequest
      .mockResolvedValueOnce(initial) // 初始 read
      .mockResolvedValueOnce(null) // DELETE model 103
      .mockResolvedValueOnce(afterDeleteModel) // 删后自动刷新
      .mockResolvedValueOnce(null) // DELETE provider 2
      .mockResolvedValueOnce(afterDeleteProvider) // 删后自动刷新

    const center = useAgentConfigCenter()
    await center.readCatalog()

    // 删除未占用的模型 103
    center.requestDeleteModel(initial.models[2]!)
    expect(center.deleteModal.value?.kind).toBe('confirm-model')
    expect((await center.confirmDelete()).ok).toBe(true)
    expect(center.deleteModal.value).toBeNull()
    expect(center.catalog.value?.models.map((m) => m.id)).toEqual([101, 102])
    expect(feedback.success).toHaveBeenCalledWith('已删除模型「Qwen Turbo」。')

    // 删除空供应商 2
    center.selectProvider(2)
    center.requestDeleteProvider(initial.providers[1]!)
    expect(center.deleteModal.value?.kind).toBe('confirm-provider')
    expect((await center.confirmDelete()).ok).toBe(true)
    expect(center.selectedProvider.value?.id).toBe(1)
    expect(feedback.success).toHaveBeenCalledWith('已删除供应商「DeepSeek 官方」。')

    // 服务端返回 409 AI_SETTINGS_MODEL_IN_ROUTE（并发竞态）：展示服务端提示并自动回源刷新
    const freeCatalog = sampleCatalog({ routes: [] })
    const syncedCatalog = sampleCatalog({ routes: [{ type: 1, modelIds: [101] }] })
    authRequest
      .mockResolvedValueOnce(freeCatalog)
      .mockRejectedValueOnce(
        new ApiRequestError(
          '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
          AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
          AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE,
        ),
      )
      .mockResolvedValueOnce(syncedCatalog)

    await center.readCatalog()
    center.requestDeleteModel(freeCatalog.models[0]!)
    const conflictOutcome = await center.confirmDelete()
    expect(conflictOutcome).toEqual({
      ok: false,
      message: '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
      errorKind: 'model_in_route',
      refreshed: true,
    })
    expect(center.deleteErrorKind.value).toBe('model_in_route')
    expect(center.catalog.value?.routes[0]?.modelIds).toEqual([101])

    // 服务端返回 404 AI_SETTINGS_NOT_FOUND：自动刷新目录并关闭失效确认弹窗
    authRequest
      .mockRejectedValueOnce(
        new ApiRequestError(
          '目标模型不存在或已被删除。',
          AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND,
          AGENT_SETTINGS_ERROR_CODE.NOT_FOUND,
        ),
      )
      .mockResolvedValueOnce(afterDeleteModel)

    const notFoundOutcome = await center.confirmDelete()
    expect(notFoundOutcome.ok).toBe(false)
    expect(notFoundOutcome.errorKind).toBe('not_found')
    expect(notFoundOutcome.refreshed).toBe(true)
    expect(center.deleteModal.value).toBeNull()
  })

  it('未保存修改切换内部 Tab 时弹出确认守卫，支持留在当前页、放弃更改与保存并继续（含站点与保护 Tab）', async () => {
    const center = useAgentConfigCenter()
    const clean: TabDirtyHandler = { isDirty: () => false, isPending: () => false }

    // 1. 干净状态直接切换至执行链
    expect(center.requestTabSwitch('routes', clean)).toBe(true)
    expect(center.activeTab.value).toBe('routes')

    // 2. 执行链有未保存修改时切向钱包：挂起切换
    let routeDirty = true
    const discardRoute = vi.fn(() => {
      routeDirty = false
    })
    const saveRoute = vi.fn(async () => {
      routeDirty = false
      return true
    })
    const routeHandler: TabDirtyHandler = {
      isDirty: () => routeDirty,
      isPending: () => false,
      discard: discardRoute,
      save: saveRoute,
    }

    expect(center.requestTabSwitch('wallets', routeHandler)).toBe(false)
    expect(center.activeTab.value).toBe('routes')
    expect(center.pendingTab.value).toBe('wallets')

    // 选择「留在当前页」
    expect(await center.decideTabSwitch('stay', routeHandler)).toBe(false)
    expect(center.activeTab.value).toBe('routes')
    expect(center.pendingTab.value).toBeNull()
    expect(discardRoute).not.toHaveBeenCalled()

    // 再次尝试切换并选择「放弃未保存更改」
    expect(center.requestTabSwitch('site-protection', routeHandler)).toBe(false)
    expect(await center.decideTabSwitch('discard', routeHandler)).toBe(true)
    expect(discardRoute).toHaveBeenCalledTimes(1)
    expect(center.activeTab.value).toBe('site-protection')
    expect(center.visitedTabs.value['site-protection']).toBe(true)

    // 3. 在「站点与保护」合并 Tab 有未保存修改时，测试「保存并继续」失败留页与成功切页
    let siteDirty = true
    const saveSite = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        siteDirty = false
        return true
      })
    const siteHandler: TabDirtyHandler = {
      isDirty: () => siteDirty,
      isPending: () => false,
      discard: () => {
        siteDirty = false
      },
      save: saveSite,
    }

    expect(center.requestTabSwitch('prompts', siteHandler)).toBe(false)
    expect(await center.decideTabSwitch('save', siteHandler)).toBe(false)
    expect(center.activeTab.value).toBe('site-protection')
    expect(center.pendingTab.value).toBeNull()

    expect(center.requestTabSwitch('prompts', siteHandler)).toBe(false)
    expect(await center.decideTabSwitch('save', siteHandler)).toBe(true)
    expect(saveSite).toHaveBeenCalledTimes(2)
    expect(center.activeTab.value).toBe('prompts')

    // 4. 正在保存期间阻止切换 Tab
    const savingHandler: TabDirtyHandler = { isDirty: () => true, isPending: () => true }
    expect(center.requestTabSwitch('providers', savingHandler)).toBe(false)
    expect(center.pendingTab.value).toBeNull()
    expect(center.activeTab.value).toBe('prompts')
  })
})
