import { CSRF_HEADER } from '../constants/auth'

const base = '/api/agent/v1'

export type TurnStatus = 'pending' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted'

export interface ChatSnapshot {
  requestId: string
  executionId: string | null
  status: TurnStatus
  text: string
}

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

type ChatEvent =
  | { kind: 'progress'; value: { phase: ChatProgressPhase } }
  | { kind: 'accepted'; value: Pick<ChatSnapshot, 'requestId' | 'executionId' | 'status'> }
  | { kind: 'snapshot' | 'terminal'; value: ChatSnapshot }
  | { kind: 'delta'; value: { offset: number; text: string } }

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
    body?: { requestId: string; question: string },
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
          } else if (
            data &&
            (kind === 'accepted' || kind === 'snapshot' || kind === 'terminal' || kind === 'delta')
          ) {
            receive({ kind, value: JSON.parse(data) })
            terminal ||= kind === 'terminal'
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
    create: () => json<{ conversationId: string }>('/conversations', 'POST', {}),
    list: (cursor?: string) =>
      json<{ items: ConversationSummary[]; nextCursor: string | null }>(
        cursor ? `/conversations?cursor=${encodeURIComponent(cursor)}` : '/conversations',
      ),
    read: (id: string, signal?: AbortSignal) =>
      json<{ turns: SavedTurn[] }>(`/conversations/${encodeURIComponent(id)}`, 'GET', undefined, signal),
    clearContent: (id: string) =>
      json<ConversationDetails>(`/conversations/${encodeURIComponent(id)}/clear`, 'POST'),
    submit: (
      id: string,
      body: { requestId: string; question: string },
      receive: (event: ChatEvent) => void,
      signal: AbortSignal,
    ) => events(`/conversations/${id}/turns`, receive, signal, body),
    resume: (id: string, receive: (event: ChatEvent) => void, signal: AbortSignal) =>
      events(`/executions/${id}/events`, receive, signal),
    stop: (id: string) => json<ChatSnapshot>(`/executions/${id}/stop`, 'POST', {}),
  }
}
