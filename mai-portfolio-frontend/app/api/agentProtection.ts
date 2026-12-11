import { useAuthState } from '../composables/useAuthState'
import { AUTH_ACCESS } from '../constants/auth'
import { ApiRequestError } from './request'

const PROTECTION_ENDPOINT = '/api/v1/admin/agent/settings/protection'

export const AGENT_PROTECTION_HTTP_STATUS = {
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE_ENTITY: 422,
  SERVICE_UNAVAILABLE: 503,
} as const

export const AGENT_PROTECTION_ERROR_CODE = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  DATA_CONFLICT: 'DATA_CONFLICT',
  NOT_FOUND: 'NOT_FOUND',
  AGENT_UNAVAILABLE: 'AGENT_UNAVAILABLE',
} as const

export const PROTECTION_TEMPLATE_KIND = {
  FAQ: 'FAQ',
  SYSTEM_TEMPLATE: 'SYSTEM_TEMPLATE',
} as const

export const PROTECTION_BLOCK_MODE = {
  CONTAINS: 1,
  WORD: 2,
} as const

export const PROTECTION_LIMITS = {
  MAX_FAQ: 128,
  MAX_RULES: 512,
  MAX_ALIASES: 16,
  DEFAULT_PRIORITY: 100,
  MIN_PRIORITY: 0,
  MAX_PRIORITY: 999,
  MAX_TEMPLATE_KEY_LENGTH: 64,
  MAX_FAQ_ANSWER_LENGTH: 2000,
  MAX_SYSTEM_ANSWER_LENGTH: 400,
  MAX_ALIAS_PHRASE_LENGTH: 80,
  MAX_BLOCK_PHRASE_LENGTH: 120,
  MIN_CONTAINS_PHRASE_LENGTH: 2,
} as const

export type ProtectionTemplateKind =
  (typeof PROTECTION_TEMPLATE_KIND)[keyof typeof PROTECTION_TEMPLATE_KIND]

export type ProtectionBlockMode = (typeof PROTECTION_BLOCK_MODE)[keyof typeof PROTECTION_BLOCK_MODE]

export interface ProtectionAlias {
  phrase: string
  enabled: boolean
}

export interface ProtectionTemplateView {
  id: number
  kind: ProtectionTemplateKind
  templateKey: string
  answer: string
  enabled: boolean
  aliases: ProtectionAlias[]
}

/**
 * 创建 FAQ 或更新模板的写请求体。
 *
 * - 系统模板（`SYSTEM_TEMPLATE`）仅允许修改 `answer`，PUT 时须原样保留 `kind`、`templateKey`、
 *   `enabled: true` 与空 `aliases`；
 * - 静态 FAQ 的 `aliases` 采用全量替换语义，请求中省略的旧别名会被后端软删除；
 * - 别名 `phrase` 由前端保留原始输入提交，交由后端统一执行一次归一化与落库校验。
 */
export interface ProtectionTemplateInput {
  kind?: ProtectionTemplateKind
  templateKey: string
  answer: string
  enabled: boolean
  aliases: ProtectionAlias[]
}

export interface ProtectionBlockView {
  id: number
  mode: ProtectionBlockMode
  phrase: string
  priority: number
  enabled: boolean
}

export interface ProtectionBlockInput {
  mode: ProtectionBlockMode
  phrase: string
  priority: number
  enabled: boolean
}

export type ProtectionErrorKind =
  'not_found' | 'conflict' | 'validation' | 'unavailable' | 'unknown'

export function isProtectionNotFoundError(failure: unknown): boolean {
  return (
    failure instanceof ApiRequestError &&
    (failure.status === AGENT_PROTECTION_HTTP_STATUS.NOT_FOUND ||
      failure.code === AGENT_PROTECTION_ERROR_CODE.NOT_FOUND)
  )
}

export function isProtectionConflictError(failure: unknown): boolean {
  return (
    failure instanceof ApiRequestError &&
    (failure.status === AGENT_PROTECTION_HTTP_STATUS.CONFLICT ||
      failure.code === AGENT_PROTECTION_ERROR_CODE.DATA_CONFLICT)
  )
}

export function isProtectionValidationError(failure: unknown): boolean {
  return (
    failure instanceof ApiRequestError &&
    (failure.status === AGENT_PROTECTION_HTTP_STATUS.UNPROCESSABLE_ENTITY ||
      failure.code === AGENT_PROTECTION_ERROR_CODE.VALIDATION_FAILED)
  )
}

export function isProtectionUnavailableError(failure: unknown): boolean {
  return (
    failure instanceof ApiRequestError &&
    (failure.status === AGENT_PROTECTION_HTTP_STATUS.SERVICE_UNAVAILABLE ||
      failure.code === AGENT_PROTECTION_ERROR_CODE.AGENT_UNAVAILABLE)
  )
}

export function classifyProtectionError(failure: unknown): ProtectionErrorKind {
  if (isProtectionNotFoundError(failure)) {
    return 'not_found'
  }
  if (isProtectionConflictError(failure)) {
    return 'conflict'
  }
  if (isProtectionValidationError(failure)) {
    return 'validation'
  }
  if (isProtectionUnavailableError(failure)) {
    return 'unavailable'
  }
  return 'unknown'
}

const ERROR_KIND_FALLBACKS: Readonly<Record<Exclude<ProtectionErrorKind, 'unknown'>, string>> = {
  not_found: '目标规则不存在或已被删除。',
  conflict: '规则键、短语冲突或已达容量上限。',
  validation: '提交的配置字段不符合规则要求。',
  unavailable: '保护规则服务暂不可用，请稍后重试。',
}

/** 统一解析后端保护规则错误消息，调用方不再直接判别 HTTP 状态码或业务错误码。 */
export function resolveProtectionErrorMessage(failure: unknown, fallback: string): string {
  const kind = classifyProtectionError(failure)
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

export function useAgentProtectionApi() {
  const { request } = useAuthState()

  async function requireData<T>(
    path: string,
    options: Parameters<typeof request>[1],
    fallback: string,
  ): Promise<T> {
    const result = await request<T>(path, options, AUTH_ACCESS.OWNER, fallback)
    if (result === null) {
      throw new Error(fallback)
    }
    return result
  }

  return {
    listTemplates: () =>
      requireData<ProtectionTemplateView[]>(
        `${PROTECTION_ENDPOINT}/templates`,
        {},
        '读取模板配置失败',
      ),
    getTemplate: (id: number) =>
      requireData<ProtectionTemplateView>(
        `${PROTECTION_ENDPOINT}/templates/${id}`,
        {},
        '读取模板详情失败',
      ),
    createTemplate: (body: ProtectionTemplateInput) =>
      requireData<ProtectionTemplateView>(
        `${PROTECTION_ENDPOINT}/templates`,
        { method: 'POST', body },
        '创建 FAQ 失败',
      ),
    updateTemplate: (id: number, body: ProtectionTemplateInput) =>
      requireData<ProtectionTemplateView>(
        `${PROTECTION_ENDPOINT}/templates/${id}`,
        { method: 'PUT', body },
        '保存模板失败',
      ),
    deleteTemplate: async (id: number) => {
      await request<null>(
        `${PROTECTION_ENDPOINT}/templates/${id}`,
        { method: 'DELETE' },
        AUTH_ACCESS.OWNER,
        '删除 FAQ 失败',
      )
    },
    listBlocks: () =>
      requireData<ProtectionBlockView[]>(`${PROTECTION_ENDPOINT}/blocks`, {}, '读取拦截词列表失败'),
    getBlock: (id: number) =>
      requireData<ProtectionBlockView>(
        `${PROTECTION_ENDPOINT}/blocks/${id}`,
        {},
        '读取拦截词详情失败',
      ),
    createBlock: (body: ProtectionBlockInput) =>
      requireData<ProtectionBlockView>(
        `${PROTECTION_ENDPOINT}/blocks`,
        { method: 'POST', body },
        '创建拦截词失败',
      ),
    updateBlock: (id: number, body: ProtectionBlockInput) =>
      requireData<ProtectionBlockView>(
        `${PROTECTION_ENDPOINT}/blocks/${id}`,
        { method: 'PUT', body },
        '保存拦截词失败',
      ),
    deleteBlock: async (id: number) => {
      await request<null>(
        `${PROTECTION_ENDPOINT}/blocks/${id}`,
        { method: 'DELETE' },
        AUTH_ACCESS.OWNER,
        '删除拦截词失败',
      )
    },
  }
}
