import { CSRF_HEADER } from '../constants/auth'
import { normalizeCitationSources } from '../utils/site/assistantCitations'
import type { AssistantQuoteSource } from '../utils/site/assistantQuestion'

const base = '/api/agent/v1'

export type TurnStatus = 'pending' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted'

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
}

export type ChatProgressPhase = 'queued' | 'preparing' | 'thinking'

function readProgress(data: string): ChatProgressPhase | undefined {
  try {
    const phase: unknown = JSON.parse(data)?.phase
    if (phase === 'queued' || phase === 'preparing' || phase === 'thinking') {
      return phase
    }
  } catch {
    // Invalid optional progress does not interrupt the answer stream.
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

type ChatEvent =
  | { kind: 'progress'; value: { phase: ChatProgressPhase } }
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
  snapshot: T & { error?: { message?: unknown } | null },
): T {
  const errorMes = readSnapshotErrorMessage(snapshot)
  return {
    ...snapshot,
    sources: normalizeCitationSources(snapshot.sources),
    ...(errorMes !== undefined ? { errorMes } : {}),
  }
}

export class AgentChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }

  get retryableBusy() {
    return (
      this.status === 429 &&
      (this.code === 'CHAT_STREAM_BUSY' || this.code === 'CAPACITY_EXHAUSTED')
    )
  }
}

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
      const message = typeof error?.message === 'string' ? error.message : '模型服务暂不可用。'
      const code = typeof error?.code === 'string' ? error.code : undefined
      const retryAfter = response.headers.get('Retry-After')
      const retryAfterMs =
        retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : undefined
      throw new AgentChatError(message, response.status, code, retryAfterMs)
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

  async function events(
    path: string,
    receive: (event: ChatEvent) => void,
    signal: AbortSignal,
    body?: SubmitTurnRequest,
  ) {
    const response = await request(path, body ? 'POST' : 'GET', body, signal)
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new AgentChatError('未能连接回答流。', response.status)
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffered = ''
    let terminal = false
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) {
          break
        }
        buffered += chunk.value
        let boundary = /\r?\n\r?\n/.exec(buffered)
        while (boundary) {
          const block = buffered.slice(0, boundary.index)
          buffered = buffered.slice(boundary.index + boundary[0].length)
          const lines = block.split(/\r?\n/)
          const kind = lines
            .find((line) => line.startsWith('event:'))
            ?.slice(6)
            .trim()
          const data = lines
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n')
          if (data && kind === 'progress') {
            const phase = readProgress(data)
            if (phase) {
              receive({ kind, value: { phase } })
            }
          } else if (data && kind === 'sources') {
            const sources = readSources(data)
            if (sources) {
              receive({ kind, value: { sources } })
            }
          } else if (data && (kind === 'snapshot' || kind === 'terminal')) {
            receive({ kind, value: normalizeSnapshot(JSON.parse(data) as ChatSnapshot) })
            terminal ||= kind === 'terminal'
          } else if (data && (kind === 'accepted' || kind === 'delta')) {
            receive({ kind, value: JSON.parse(data) })
          }
          boundary = /\r?\n\r?\n/.exec(buffered)
        }
      }
      if (!terminal) {
        throw new AgentChatError('回答连接已中断。', 0)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }

  return {
    status: () => json<{ enabled: boolean }>('/status'),
    claim: () => json<{ conversationId: string | null }>('/conversations/claim', 'POST', {}),
    create: (signal?: AbortSignal) =>
      json<{ conversationId: string }>('/conversations', 'POST', {}, signal),
    list: (cursor?: string) =>
      json<{ items: ConversationSummary[]; nextCursor: string | null }>(
        cursor ? `/conversations?cursor=${encodeURIComponent(cursor)}` : '/conversations',
      ),
    read: async (id: string, signal?: AbortSignal) => {
      const details = await json<{ turns: SavedTurn[] }>(
        `/conversations/${encodeURIComponent(id)}`,
        'GET',
        undefined,
        signal,
      )
      return {
        ...details,
        turns: details.turns.map(normalizeSnapshot),
      }
    },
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
    resume: (id: string, receive: (event: ChatEvent) => void, signal: AbortSignal) =>
      events(`/executions/${encodeURIComponent(id)}/events`, receive, signal),
    stop: async (id: string) =>
      normalizeSnapshot(
        await json<ChatSnapshot>(`/executions/${encodeURIComponent(id)}/stop`, 'POST', {}),
      ),
  }
}
