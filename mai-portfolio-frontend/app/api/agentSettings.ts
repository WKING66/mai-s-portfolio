import { useAuthState } from '../composables/useAuthState'
import { AUTH_ACCESS } from '../constants/auth'
import { ApiRequestError, LONG_API_TIMEOUT_MS } from './request'

export const AGENT_SETTINGS_HTTP_STATUS = {
  NOT_FOUND: 404,
  CONFLICT: 409,
} as const

/** 数字人模型目录与配置协议错误码，集中收口在 API 层供状态协调与弹窗统一判别。 */
export const AGENT_SETTINGS_ERROR_CODE = {
  MODEL_IN_ROUTE: 'AI_SETTINGS_MODEL_IN_ROUTE',
  PROVIDER_HAS_MODELS: 'AI_SETTINGS_PROVIDER_HAS_MODELS',
  CONFLICT: 'AI_SETTINGS_CONFLICT',
  NOT_FOUND: 'AI_SETTINGS_NOT_FOUND',
} as const

export type AgentSettingsErrorKind =
  'model_in_route' | 'provider_has_models' | 'conflict' | 'not_found' | 'unknown'

const settingsEndpoint = '/api/v1/admin/agent/settings'
const endpoint = `${settingsEndpoint}/catalog`
const siteEndpoint = `${settingsEndpoint}/site`
export type AgentModelType = 1 | 2

export interface AgentProvider {
  id: number
  title: string
  providerCode: string
  apiProtocol: 1
  baseUrl: string
  walletKey: string | null
  keyConfigured: boolean
  revision: number
}
export interface AgentProviderWrite {
  title: string
  providerCode: string
  apiProtocol: 1
  baseUrl: string
  walletKey: string | null
  apiKey?: string
  expectedRevision?: number
}
export interface AgentModel {
  id: number
  modelProviderId: number
  modelKey: string
  modelNickname: string
  modelType: AgentModelType
  config: { maxOutputTokens?: number; dimensions?: number | null; enableThink?: boolean | null }
  isActive: boolean
  revision: number
}
export type AgentModelWrite = Omit<AgentModel, 'id' | 'revision'> & { expectedRevision?: number }
export interface AgentModelRoute {
  type: AgentModelType
  modelIds: number[]
}
export interface AgentModelCatalog {
  providers: AgentProvider[]
  models: AgentModel[]
  routes: AgentModelRoute[]
}
export interface AgentCatalogDeleteResult {
  id: number
  deleted: true
}

export interface AgentSitePolicy {
  agentEnabled: boolean
  globalWindowHours: number
  globalRequestLimit: number
  visitorDailyTurnLimit: number
  accountDailyTurnLimit: number
}

export interface AgentSiteSettings extends AgentSitePolicy {
  updatedAt: string
}

export interface AgentModelProbe {
  ok: boolean
  code: string | null
  dimensions: number | null
}
export interface AgentPrompt {
  id: number
  promptKey: string
  description: string
  activeVersionId: number | null
  updatedAt: string
}
export interface AgentPromptVersion {
  id: number
  promptConfigId: number
  versionNo: number
  content: string
  createdAt: string
}

export interface AgentWallet {
  providerCode: string
  walletKey: string | null
  providerIds: number[]
  status: 'available' | 'stale' | 'unavailable' | 'unsupported'
  balances: { currency: string; totalBalance: string }[]
  queriedAt: string | null
}

/** 统一归类模型目录写/删请求的协议错误，避免组件散落硬编码 HTTP 状态码或业务码。 */
export function classifyAgentSettingsError(failure: unknown): AgentSettingsErrorKind {
  if (!(failure instanceof ApiRequestError)) {
    return 'unknown'
  }
  if (failure.code === AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE) {
    return 'model_in_route'
  }
  if (failure.code === AGENT_SETTINGS_ERROR_CODE.PROVIDER_HAS_MODELS) {
    return 'provider_has_models'
  }
  if (
    failure.status === AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND ||
    failure.code === AGENT_SETTINGS_ERROR_CODE.NOT_FOUND
  ) {
    return 'not_found'
  }
  if (
    failure.status === AGENT_SETTINGS_HTTP_STATUS.CONFLICT ||
    failure.code === AGENT_SETTINGS_ERROR_CODE.CONFLICT
  ) {
    return 'conflict'
  }
  return 'unknown'
}

/** 409 冲突类与 404 不存在均说明前端快照已落后服务端，需要回源刷新目录以保持一致。 */
export function shouldRefreshCatalogOnError(failure: unknown): boolean {
  const kind = classifyAgentSettingsError(failure)
  return (
    kind === 'model_in_route' ||
    kind === 'provider_has_models' ||
    kind === 'conflict' ||
    kind === 'not_found'
  )
}

const ERROR_KIND_FALLBACKS: Readonly<Record<Exclude<AgentSettingsErrorKind, 'unknown'>, string>> = {
  model_in_route: '该模型正在执行链中引用，请先从执行链移出并保存后再删除。',
  provider_has_models: '该供应商下仍有模型，请先删除其下全部模型后再删除供应商。',
  conflict: '配置已发生变化，请核对最新目录后重试。',
  not_found: '目标配置不存在或已被删除，已为您同步最新目录。',
}

/** 优先透传后端精准中文提示，缺失时按协议错误归类提供可读兜底文案。 */
export function resolveAgentSettingsErrorMessage(failure: unknown, fallback: string): string {
  const kind = classifyAgentSettingsError(failure)
  if (failure instanceof ApiRequestError) {
    if (failure.message.trim()) {
      return failure.message.trim()
    }
    if (kind !== 'unknown') {
      return ERROR_KIND_FALLBACKS[kind]
    }
    return fallback
  }
  if (failure instanceof Error && failure.message.trim()) {
    return failure.message.trim()
  }
  return fallback
}

export function useAgentSettingsApi() {
  const { request } = useAuthState()
  return {
    readSite: () =>
      request<AgentSiteSettings>(siteEndpoint, {}, AUTH_ACCESS.OWNER, '读取站点配置失败'),
    saveSite: (policy: AgentSitePolicy, expectedUpdatedAt: string) =>
      request<AgentSiteSettings>(
        siteEndpoint,
        { method: 'PUT', body: { ...policy, expectedUpdatedAt } },
        AUTH_ACCESS.OWNER,
        '保存站点配置失败',
      ),
    wallets: () =>
      request<{ wallets: AgentWallet[] }>(
        `${endpoint}/wallets`,
        {},
        AUTH_ACCESS.OWNER,
        '读取供应商钱包失败',
      ),
    testModel: (id: number) =>
      request<AgentModelProbe>(
        `${endpoint}/models/${id}/test`,
        { method: 'POST', body: {}, timeout: LONG_API_TIMEOUT_MS },
        AUTH_ACCESS.OWNER,
        '模型测试失败',
      ),
    prompts: () =>
      request<{ prompts: AgentPrompt[] }>(
        `${endpoint}/prompts`,
        {},
        AUTH_ACCESS.OWNER,
        '读取 Prompt 失败',
      ),
    versions: (id: number) =>
      request<{ versions: AgentPromptVersion[] }>(
        `${endpoint}/prompts/${id}/versions`,
        {},
        AUTH_ACCESS.OWNER,
        '读取历史版本失败',
      ),
    publish: (id: number, content: string, expectedActiveVersionId: number | null) =>
      request<AgentPromptVersion>(
        `${endpoint}/prompts/${id}/versions`,
        { method: 'POST', body: { content, expectedActiveVersionId } },
        AUTH_ACCESS.OWNER,
        '发布 Prompt 失败',
      ),
    activate: (id: number, versionId: number, expectedActiveVersionId: number | null) =>
      request<AgentPrompt>(
        `${endpoint}/prompts/${id}/active-version`,
        { method: 'PUT', body: { versionId, expectedActiveVersionId } },
        AUTH_ACCESS.OWNER,
        '切换 Prompt 版本失败',
      ),
    read: () => request<AgentModelCatalog>(endpoint, {}, AUTH_ACCESS.OWNER, '读取模型目录失败'),
    saveProvider: (body: AgentProviderWrite, id?: number) =>
      request<AgentProvider>(
        id === undefined ? `${endpoint}/providers` : `${endpoint}/providers/${id}`,
        { method: id === undefined ? 'POST' : 'PUT', body },
        AUTH_ACCESS.OWNER,
        '保存供应商失败',
      ),
    deleteProvider: (id: number) =>
      request<AgentCatalogDeleteResult>(
        `${endpoint}/providers/${id}`,
        { method: 'DELETE' },
        AUTH_ACCESS.OWNER,
        '删除供应商失败',
      ),
    saveModel: (body: AgentModelWrite, id?: number) =>
      request<AgentModel>(
        id === undefined ? `${endpoint}/models` : `${endpoint}/models/${id}`,
        { method: id === undefined ? 'POST' : 'PUT', body },
        AUTH_ACCESS.OWNER,
        '保存模型失败',
      ),
    deleteModel: (id: number) =>
      request<AgentCatalogDeleteResult>(
        `${endpoint}/models/${id}`,
        { method: 'DELETE' },
        AUTH_ACCESS.OWNER,
        '删除模型失败',
      ),
    saveRoute: (type: AgentModelType, modelIds: number[], expectedModelIds: number[]) =>
      request<AgentModelRoute>(
        `${endpoint}/routes/${type}`,
        { method: 'PUT', body: { modelIds, expectedModelIds } },
        AUTH_ACCESS.OWNER,
        '保存执行链失败',
      ),
  }
}
