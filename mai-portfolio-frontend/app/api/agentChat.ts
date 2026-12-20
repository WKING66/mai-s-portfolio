import { CSRF_HEADER } from '../constants/auth'
import { normalizeCitationSources } from '../utils/site/assistantCitations'
import type { AssistantQuoteSource } from '../utils/site/assistantQuestion'

const base = '/api/agent/v1'

export const AGENT_HTTP_STATUS = {
  BAD_REQUEST: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE_ENTITY: 422,
  TOO_MANY_REQUESTS: 429,
  SERVICE_UNAVAILABLE: 503,
} as const

export const AGENT_ERROR_CODE = {
  AGENT_OFFLINE: 'AGENT_OFFLINE',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  AGENT_UNAVAILABLE: 'AGENT_UNAVAILABLE',
  CAPACITY_EXHAUSTED: 'CAPACITY_EXHAUSTED',
  CHAT_STREAM_BUSY: 'CHAT_STREAM_BUSY',
} as const

const DEFINITE_REJECTION_HTTP_STATUSES: readonly number[] = [
  AGENT_HTTP_STATUS.BAD_REQUEST,
  AGENT_HTTP_STATUS.FORBIDDEN,
  AGENT_HTTP_STATUS.NOT_FOUND,
  AGENT_HTTP_STATUS.CONFLICT,
  AGENT_HTTP_STATUS.UNPROCESSABLE_ENTITY,
  AGENT_HTTP_STATUS.TOO_MANY_REQUESTS,
]

export type TurnStatus = 'pending' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted'

export type ResponseKind = 'MODEL' | 'BLOCKLIST' | 'FAQ'

export function isOfflineFallbackCode(code: string | null | undefined): boolean {
  return code === AGENT_ERROR_CODE.AGENT_OFFLINE || code === AGENT_ERROR_CODE.MODEL_UNAVAILABLE
}

export type ChatProgressKind = 'queued' | 'thinking' | 'tool'

/** 首段正文前的公开进度，仅允许后端冻结的阶段枚举与固定公开文案。 */
export interface ChatPublicProgress {
  kind: ChatProgressKind
  label: string
}

export const CHAT_PROGRESS_LABELS: Readonly<Record<ChatProgressKind, string>> = {
  queued: '正在排队等待',
  thinking: '正在思考问题',
  tool: '正在检索站内文章',
}

/** 判断单轮问答是否仍处于非终态执行阶段。 */
export function isActiveTurnStatus(status: TurnStatus): boolean {
  return status === 'pending' || status === 'accepted' || status === 'running'
}

/** 提交单轮问答的请求体；quote（<=200 字）与 source 为独立字段，不挤占 question（<=300 字）额度。 */
export interface SubmitTurnRequest {
  requestId: string
  question: string
  quote?: string
  source?: AssistantQuoteSource
}

/** 单次问答执行的快照；sources 为按正文脚注顺序排列的已授权公开文档 Slug。 */
export interface ChatSnapshot {
  requestId: string
  executionId: string | null
  status: TurnStatus
  text: string
  sources?: string[]
  errorMes?: string | null
  errorCode?: string | null
  responseKind?: ResponseKind
  publicProgress?: ChatPublicProgress
}

/** 会话历史中的单轮问答记录，旧记录未携带 sources 时在入口兜底为空数组。 */
export interface SavedTurn extends ChatSnapshot {
  question: string
  errorMes?: string | null
}

export interface ConversationSummary {
  conversationId: string
  title?: string
  createdAt?: string
  updatedAt: string
}

export interface ConversationDetails {
  conversationId: string
  title: string
  createdAt: string
  turns: SavedTurn[]
  olderCursor?: string | null
}

const PROGRESS_CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

function isChatProgressKind(value: unknown): value is ChatProgressKind {
  return value === 'queued' || value === 'thinking' || value === 'tool'
}

/** 严格校验并规范化公开进度载荷；仅接受固定枚举与公开文案，非法载荷静默忽略。 */
export function normalizePublicProgress(raw: unknown): ChatPublicProgress | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const { kind, label } = raw as { kind?: unknown; label?: unknown }
  if (!isChatProgressKind(kind) || typeof label !== 'string') {
    return undefined
  }
  const sanitized = label.replace(PROGRESS_CONTROL_CHARS, '').trim()
  if (sanitized !== CHAT_PROGRESS_LABELS[kind]) {
    return undefined
  }
  return { kind, label: sanitized }
}

function readProgress(data: string): ChatPublicProgress | undefined {
  try {
    return normalizePublicProgress(JSON.parse(data))
  } catch {
    // 非法可选进度帧不中断回答流。
    return undefined
  }
}

function readSources(data: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(data)
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { sources?: unknown }).sources)
    ) {
      return normalizeCitationSources((parsed as { sources: unknown }).sources)
    }
  } catch {
    // 无效来源帧不中断正文流，最终仍以终态快照兜底。
  }
}

/**
 * 站内助手 SSE 流式事件联合类型：
 * - accepted：服务端已受理并下发收据（动态生成绑定 executionId，静态命中 FAQ/黑名单时 executionId 可为 null）
 * - progress：首字前公开阶段（可选帧，解析失败不中断流）
 * - sources：引用来源更新，可在正文输出期间下发（可选帧，解析失败不中断流）
 * - delta：正文增量片段，需严格按 offset 连续拼接
 * - snapshot / terminal：全量快照与终态事件（静态命中直接下发 snapshot 与 terminal；客户端仅校验 EOF 前是否收到过 terminal）
 */
export type ChatEvent =
  | { kind: 'progress'; value: ChatPublicProgress }
  | { kind: 'sources'; value: { sources: string[] } }
  | { kind: 'accepted'; value: Pick<ChatSnapshot, 'requestId' | 'executionId' | 'status'> }
  | { kind: 'snapshot' | 'terminal'; value: ChatSnapshot }
  | { kind: 'delta'; value: { offset: number; text: string } }

function readSnapshotErrorMessage(raw: {
  errorMes?: unknown
  error?: unknown
}): string | null | undefined {
  const nested =
    raw.error && typeof raw.error === 'object'
      ? (raw.error as { message?: unknown }).message
      : undefined
  if (typeof nested === 'string' && nested.trim()) {
    return nested
  }
  if (typeof raw.errorMes === 'string' && raw.errorMes.trim()) {
    return raw.errorMes
  }
  if (raw.errorMes === null) {
    return null
  }
  return undefined
}

function normalizeSnapshot<T extends ChatSnapshot>(
  snapshot: T & { error?: { code?: unknown; message?: unknown } | null; publicProgress?: unknown },
): T {
  const { error, errorCode: rawErrorCode, publicProgress: rawPublicProgress, ...rest } = snapshot
  const errorMes = readSnapshotErrorMessage(snapshot)
  const errorCode = typeof error?.code === 'string' ? error.code : rawErrorCode
  const publicProgress = isActiveTurnStatus(snapshot.status)
    ? normalizePublicProgress(rawPublicProgress)
    : undefined
  return {
    ...rest,
    sources: normalizeCitationSources(snapshot.sources),
    ...(errorMes !== undefined ? { errorMes } : {}),
    ...(typeof errorCode === 'string' || errorCode === null ? { errorCode } : {}),
    ...(publicProgress ? { publicProgress } : {}),
  } as T
}

export interface AgentDailyQuota {
  anonymous: boolean
  limit: number
  used: number
  remaining: number
}

/** 站内助手请求与流式异常，携带 HTTP 状态、业务错误码及后端建议的重试等待毫秒数（Retry-After）。 */
export class AgentChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }

  get errorCode() {
    return this.code
  }

  /** 是否属于可短暂退避重试的流控/繁忙拒绝（仅 429 + 明确繁忙错误码）。 */
  get retryableBusy() {
    return (
      this.status === AGENT_HTTP_STATUS.TOO_MANY_REQUESTS &&
      (this.code === AGENT_ERROR_CODE.CHAT_STREAM_BUSY ||
        this.code === AGENT_ERROR_CODE.CAPACITY_EXHAUSTED)
    )
  }
}

/** 判断异常是否属于服务端明确业务拒绝或确认离线；此类错误应保留气泡与服务端提示，不回滚重发。 */
export function isDefiniteAgentRejection(failure: unknown): failure is AgentChatError {
  return (
    failure instanceof AgentChatError &&
    (DEFINITE_REJECTION_HTTP_STATUSES.includes(failure.status) ||
      (failure.status === AGENT_HTTP_STATUS.SERVICE_UNAVAILABLE &&
        isOfflineFallbackCode(failure.code)))
  )
}

/** 判断会话是否已失效或无权访问（403/404），调用方据此清理本地记忆的会话编号。 */
export function isAgentConversationUnavailable(failure: unknown): failure is AgentChatError {
  return (
    failure instanceof AgentChatError &&
    (failure.status === AGENT_HTTP_STATUS.FORBIDDEN ||
      failure.status === AGENT_HTTP_STATUS.NOT_FOUND)
  )
}

function chatRequestError(response: Response, error: { message?: unknown; code?: unknown } | null) {
  const message = typeof error?.message === 'string' ? error.message : '模型服务暂不可用。'
  const code = typeof error?.code === 'string' ? error.code : undefined
  const retryAfter = response.headers.get('Retry-After')
  const retryAfterMs =
    retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : undefined
  return new AgentChatError(message, response.status, code, retryAfterMs)
}

/** 校验响应为 SSE 事件流并返回文本流读取器；非 event-stream 直接按连接失败拒绝。 */
function chatEventReader(response: Response) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new AgentChatError('未能连接回答流。', response.status)
  }
  return response.body.pipeThrough(new TextDecoderStream()).getReader()
}

/** 解析单个 SSE 事件块；核心帧直接反序列化并规范化快照，可选帧（progress/sources）容错忽略。 */
function parseChatEvent(block: string): ChatEvent | undefined {
  const lines = block.split(/\r?\n/)
  const kind = lines
    .find((line) => line.startsWith('event:'))
    ?.slice(6)
    .trim()
  const data = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
  if (!data) {
    return
  }
  switch (kind) {
    case 'snapshot':
    case 'terminal':
      return { kind, value: normalizeSnapshot(JSON.parse(data) as ChatSnapshot) }
    case 'accepted':
    case 'delta':
      return { kind, value: JSON.parse(data) }
    default:
      return parseOptionalEvent(kind, data)
  }
}

function parseOptionalEvent(kind: string | undefined, data: string): ChatEvent | undefined {
  if (kind === 'progress') {
    const progress = readProgress(data)
    return progress && { kind, value: progress }
  }
  if (kind === 'sources') {
    const sources = readSources(data)
    return sources && { kind, value: { sources } }
  }
}

/** 创建站内助手 HTTP/SSE 客户端：所有请求携带同源 Cookie，非 GET 请求自动附带 CSRF Token。 */
export function createAgentChatApi(csrfToken: () => string) {
  async function request(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
    const headers = new Headers()
    if (method !== 'GET') {
      headers.set('Content-Type', 'application/json')
      headers.set(CSRF_HEADER, csrfToken())
    }
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    })
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      throw chatRequestError(response, error)
    }
    return response
  }

  async function json<T>(
    path: string,
    method?: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await request(path, method, body, signal)
    const envelope = await response.json()
    if (envelope.code !== 'OK' || !envelope.data) {
      throw new AgentChatError('数字人服务响应不完整。', response.status)
    }
    return envelope.data
  }

  /** 消费提交或续订返回的 SSE 事件流；EOF 前未收到过 terminal 事件时抛出 status=0 中断错误。 */
  async function events(
    path: string,
    receive: (event: ChatEvent) => void,
    signal: AbortSignal,
    body?: SubmitTurnRequest,
  ) {
    const response = await request(path, body ? 'POST' : 'GET', body, signal)
    const reader = chatEventReader(response)
    let buffered = ''
    let terminal = false
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) {
          break
        }
        // 按 SSE 规范以空行（双换行）为边界切分完整事件块，剩余半包留在缓冲区。
        buffered += chunk.value
        let boundary = /\r?\n\r?\n/.exec(buffered)
        while (boundary) {
          const block = buffered.slice(0, boundary.index)
          buffered = buffered.slice(boundary.index + boundary[0].length)
          const event = parseChatEvent(block)
          if (event) {
            const isTerminal = event.kind === 'terminal'
            receive(event)
            terminal ||= isTerminal
          }
          boundary = /\r?\n\r?\n/.exec(buffered)
        }
      }
      // 服务端正常结束必然下发 terminal 事件；提前 EOF 视为断流交由会话层决定恢复或保留。
      if (!terminal) {
        throw new AgentChatError('回答连接已中断。', 0)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }

  return {
    status: () =>
      json<{ enabled: boolean; offlineText?: string; dailyQuota?: AgentDailyQuota }>('/status'),
    claim: () => json<{ conversationId: string | null }>('/conversations/claim', 'POST', {}),
    create: (signal?: AbortSignal) =>
      json<{ conversationId: string }>('/conversations', 'POST', {}, signal),
    list: (cursor?: string) =>
      json<{ items: ConversationSummary[]; nextCursor: string | null }>(
        cursor ? `/conversations?cursor=${encodeURIComponent(cursor)}` : '/conversations',
      ),
    read: async (id: string, signal?: AbortSignal, before?: string) => {
      const query = before ? '?before=' + encodeURIComponent(before) : ''
      const details = await json<
        Pick<ConversationDetails, 'turns' | 'olderCursor'> &
          Partial<Pick<ConversationDetails, 'title'>>
      >(`/conversations/${encodeURIComponent(id)}${query}`, 'GET', undefined, signal)
      return {
        ...details,
        turns: details.turns.map(normalizeSnapshot),
      }
    },
    readTurn: async (id: string, requestId: string, signal: AbortSignal) =>
      normalizeSnapshot(
        await json<SavedTurn>(
          `/conversations/${encodeURIComponent(id)}/turns/${encodeURIComponent(requestId)}`,
          'GET',
          undefined,
          signal,
        ),
      ),
    clearContent: async (id: string) => {
      const details = await json<ConversationDetails>(
        `/conversations/${encodeURIComponent(id)}/clear`,
        'POST',
      )
      return {
        ...details,
        turns: details.turns.map(normalizeSnapshot),
      }
    },
    submit: (
      id: string,
      body: SubmitTurnRequest,
      receive: (event: ChatEvent) => void,
      signal: AbortSignal,
    ) => events(`/conversations/${encodeURIComponent(id)}/turns`, receive, signal, body),
    /**
     * 按请求编号取消尚未输出正文的轮次，复用同源 Cookie 与 CSRF 请求头。
     * 由调用方静默后台触发，失败不阻塞前端解锁。
     */
    cancel: async (conversationId: string, requestId: string) => {
      await request(
        `/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(requestId)}/cancel`,
        'POST',
        {},
      )
    },
    execution: async (id: string, signal?: AbortSignal) =>
      normalizeSnapshot(
        await json<ChatSnapshot>(`/executions/${encodeURIComponent(id)}`, 'GET', undefined, signal),
      ),
    resume: (id: string, receive: (event: ChatEvent) => void, signal: AbortSignal) =>
      events(`/executions/${encodeURIComponent(id)}/events`, receive, signal),
    stop: async (id: string) =>
      normalizeSnapshot(
        await json<ChatSnapshot>(`/executions/${encodeURIComponent(id)}/stop`, 'POST', {}),
      ),
  }
}
