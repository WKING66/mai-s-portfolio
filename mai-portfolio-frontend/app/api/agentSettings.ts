import { useAuthState } from '../composables/useAuthState'
import { AUTH_ACCESS } from '../constants/auth'
import { ApiRequestError, LONG_API_TIMEOUT_MS } from './request'

export const AGENT_SETTINGS_HTTP_STATUS = {
  NOT_FOUND: 404,
  CONFLICT: 409,
} as const

export const AGENT_SETTINGS_ERROR = {
  MODEL_IN_ROUTE: 'AI_SETTINGS_MODEL_IN_ROUTE',
  PROVIDER_HAS_MODELS: 'AI_SETTINGS_PROVIDER_HAS_MODELS',
  CONFLICT: 'AI_SETTINGS_CONFLICT',
  NOT_FOUND: 'AI_SETTINGS_NOT_FOUND',
} as const

export function shouldRefreshCatalog(failure: unknown) {
  if (!(failure instanceof ApiRequestError)) {
    return false
  }
  return (
    failure.status === AGENT_SETTINGS_HTTP_STATUS.CONFLICT ||
    failure.status === AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND ||
    Object.values(AGENT_SETTINGS_ERROR).some((code) => code === failure.code)
  )
}

interface CatalogDeletion {
  id: number
  deleted: true
}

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

export interface AgentSitePolicy {
  agentEnabled: boolean
  globalWindowHours: number
  globalRequestLimit: number
  visitorDailyTurnLimit: number
  accountDailyTurnLimit: number
}

interface AgentSiteSettings extends AgentSitePolicy {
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
    deleteProvider: (id: number) =>
      request<CatalogDeletion>(
        `${endpoint}/providers/${id}`,
        { method: 'DELETE' },
        AUTH_ACCESS.OWNER,
        '删除供应商失败',
      ),
    deleteModel: (id: number) =>
      request<CatalogDeletion>(
        `${endpoint}/models/${id}`,
        { method: 'DELETE' },
        AUTH_ACCESS.OWNER,
        '删除模型失败',
      ),
    saveProvider: (body: AgentProviderWrite, id?: number) =>
      request<AgentProvider>(
        id === undefined ? `${endpoint}/providers` : `${endpoint}/providers/${id}`,
        { method: id === undefined ? 'POST' : 'PUT', body },
        AUTH_ACCESS.OWNER,
        '保存供应商失败',
      ),
    saveModel: (body: AgentModelWrite, id?: number) =>
      request<AgentModel>(
        id === undefined ? `${endpoint}/models` : `${endpoint}/models/${id}`,
        { method: id === undefined ? 'POST' : 'PUT', body },
        AUTH_ACCESS.OWNER,
        '保存模型失败',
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
