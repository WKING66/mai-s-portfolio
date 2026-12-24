import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentChatError, createAgentChatApi } from '../../../app/api/agentChat'

const requestId = '41e842ae-242a-4e73-86ad-8734bbef38e5'
const executionId = 'a2a070b1-2eb5-427f-90a8-5376a8f2f234'
const receipt = { requestId, executionId, status: 'accepted' }
const final = { ...receipt, status: 'completed', text: '收到' }

function stream(...chunks: string[]) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk))
        }
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('网站聊天流', () => {
  it.each(['AGENT_OFFLINE', 'MODEL_UNAVAILABLE'])('透传 HTTP、SSE 和历史中的 %s', async (code) => {
    const failed = { ...receipt, status: 'failed', text: '', responseKind: 'MODEL' }
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ code, message: '上游不可用' }, { status: 503 }))
        .mockResolvedValueOnce(
          stream(
            `event: terminal\ndata: ${JSON.stringify({
              ...failed,
              error: { code, message: '上游不可用' },
            })}\n\n`,
          ),
        )
        .mockResolvedValueOnce(
          Response.json({
            code: 'OK',
            data: {
              turns: [
                {
                  ...failed,
                  question: '普通问题',
                  errorCode: code,
                },
              ],
            },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({ code: 'OK', data: { enabled: true, offlineText: '自定义导览' } }),
        ),
    )
    const api = createAgentChatApi(() => 'csrf')
    const signal = new AbortController().signal
    const receive = vi.fn()
    const input = { requestId, question: '普通问题' }
    await expect(api.submit('12', input, receive, signal)).rejects.toMatchObject({
      errorCode: code,
      status: 503,
    })
    await api.submit('12', input, receive, signal)
    expect(receive).toHaveBeenCalledWith({
      kind: 'terminal',
      value: { ...failed, errorCode: code, errorMes: '上游不可用', sources: [] },
    })
    await expect(api.read('12')).resolves.toMatchObject({
      turns: [{ errorCode: code, responseKind: 'MODEL' }],
    })
    await expect(api.status()).resolves.toEqual({ enabled: true, offlineText: '自定义导览' })
  })

  it('一次发送同时读取受理、快照、分块增量和终态', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        stream(
          `event: accepted\r\ndata: ${JSON.stringify(receipt)}\r\n\r\n`,
          `event: snapshot\ndata: ${JSON.stringify({ ...receipt, text: '' })}\n\n`,
          'event: del',
          'ta\ndata: {"offset":0,"text":"收到"}\n\n',
          `event: terminal\ndata: ${JSON.stringify(final)}\n\n`,
        ),
      )
    vi.stubGlobal('fetch', fetcher)
    const events: string[] = []
    const api = createAgentChatApi(() => 'csrf')
    await api.submit(
      'conversation',
      { requestId, question: '测试' },
      (event) => events.push(event.kind),
      new AbortController().signal,
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/agent/v1/conversations/conversation/turns')
    expect(fetcher.mock.calls[0]?.[1].method).toBe('POST')
    expect(events).toEqual(['accepted', 'snapshot', 'delta', 'terminal'])
  })

  it('带摘录提交时序列化独立 quote 与 source 字段', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(stream(`event: terminal\ndata: ${JSON.stringify(final)}\n\n`))
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => 'csrf')

    await api.submit(
      '12',
      {
        requestId,
        question: '解释这段',
        quote: '第一行\n第二行',
        source: { type: 'project', title: '个人作品集', slug: 'mai-portfolio' },
      },
      () => {},
      new AbortController().signal,
    )

    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      requestId,
      question: '解释这段',
      quote: '第一行\n第二行',
      source: { type: 'project', title: '个人作品集', slug: 'mai-portfolio' },
    })
  })

  it('发送和续订只转交冻结契约允许的公开进度，严格校验并忽略无效进度', async () => {
    const frames = () =>
      stream(
        'event: prog',
        'ress\ndata: {"kind":"queued","label":"正在排队等待","reasoning":"private"}\n\n',
        'event: progress\ndata: {"kind":"thinking","label":"\\u200b正在思考问题\\n"}\n\n',
        'event: progress\ndata: {"kind":"tool","label":"正在检索站内文章","toolName":"search_docs"}\n\n',
        'event: progress\ndata: {"phase":"preparing"}\n\n',
        'event: progress\ndata: {"kind":"tool","label":"正在思考问题"}\n\n',
        'event: progress\ndata: {"kind":"searching","label":"正在检索站内文章"}\n\n',
        'event: progress\ndata: {"kind":"thinking","label":"泄露内部思维链"}\n\n',
        'event: progress\ndata: invalid\n\n',
        `event: terminal\ndata: ${JSON.stringify(final)}\n\n`,
      )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => frames()),
    )
    const api = createAgentChatApi(() => 'csrf')
    const signal = new AbortController().signal
    const receive = vi.fn()
    await api.submit('12', { requestId, question: '测试' }, receive, signal)
    await api.resume(executionId, receive, signal)
    const expected = [
      { kind: 'progress', value: { kind: 'queued', label: '正在排队等待' } },
      { kind: 'progress', value: { kind: 'thinking', label: '正在思考问题' } },
      { kind: 'progress', value: { kind: 'tool', label: '正在检索站内文章' } },
      { kind: 'terminal', value: { ...final, sources: [] } },
    ]
    expect(receive.mock.calls.map(([event]) => event)).toEqual([...expected, ...expected])
  })

  it('SSE 快照根字段与执行状态接口均严格解析 data.publicProgress，终态与非法载荷自动忽略', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        stream(
          `event: snapshot\ndata: ${JSON.stringify({
            ...receipt,
            status: 'running',
            text: '',
            sources: [],
            publicProgress: { kind: 'tool', label: '正在检索站内文章', internal: 'drop' },
          })}\n\n`,
          `event: snapshot\ndata: ${JSON.stringify({
            ...receipt,
            status: 'running',
            text: '',
            sources: [],
            publicProgress: { kind: 'tool', label: '非法文案' },
          })}\n\n`,
          `event: terminal\ndata: ${JSON.stringify({
            ...final,
            publicProgress: { kind: 'thinking', label: '正在思考问题' },
          })}\n\n`,
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'OK',
            data: {
              ...receipt,
              status: 'running',
              text: '',
              sources: [],
              publicProgress: { kind: 'thinking', label: '正在思考问题' },
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'OK',
            data: {
              ...receipt,
              status: 'running',
              text: '',
              sources: [],
              publicProgress: { kind: 'unknown', label: '正在思考问题' },
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'OK',
            data: {
              ...final,
              publicProgress: { kind: 'tool', label: '正在检索站内文章' },
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      )
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => 'csrf')
    const received: unknown[] = []
    await api.resume(executionId, (event) => received.push(event), new AbortController().signal)

    expect(received).toEqual([
      {
        kind: 'snapshot',
        value: {
          ...receipt,
          status: 'running',
          text: '',
          sources: [],
          publicProgress: { kind: 'tool', label: '正在检索站内文章' },
        },
      },
      {
        kind: 'snapshot',
        value: {
          ...receipt,
          status: 'running',
          text: '',
          sources: [],
        },
      },
      {
        kind: 'terminal',
        value: {
          ...final,
          sources: [],
        },
      },
    ])

    const activeSnapshot = await api.execution(executionId)
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/api/agent/v1/executions/${executionId}`)
    expect(activeSnapshot.publicProgress).toEqual({ kind: 'thinking', label: '正在思考问题' })

    const invalidSnapshot = await api.execution(executionId)
    expect(invalidSnapshot.publicProgress).toBeUndefined()

    const terminalSnapshot = await api.execution(executionId)
    expect(terminalSnapshot.publicProgress).toBeUndefined()
  })

  it('SSE 快照/终态与历史/停止接口规范化 sources 并在缺省时兜底空数组', async () => {
    const withSources = {
      ...final,
      sources: [' arch-guide ', '', 'rag-notes', 'arch-guide'],
    }
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        stream(
          `event: snapshot\ndata: ${JSON.stringify({ ...receipt, text: '片段 [1]', sources: ['arch-guide'] })}\n\n`,
          `event: terminal\ndata: ${JSON.stringify(withSources)}\n\n`,
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'OK',
            data: {
              turns: [
                { ...final, question: '旧记录' },
                { ...final, question: '新记录', sources: ['rag-notes'] },
              ],
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'OK',
            data: { ...final, status: 'interrupted', sources: ['arch-guide'] },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      )
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => 'csrf')
    const received: unknown[] = []
    await api.resume(executionId, (event) => received.push(event), new AbortController().signal)
    expect(received).toEqual([
      {
        kind: 'snapshot',
        value: { ...receipt, text: '片段 [1]', sources: ['arch-guide'] },
      },
      {
        kind: 'terminal',
        value: { ...final, sources: ['arch-guide', 'rag-notes'] },
      },
    ])

    const conversation = await api.read('12')
    expect(conversation.turns.map((turn) => turn.sources)).toEqual([[], ['rag-notes']])

    const stopped = await api.stop(executionId)
    expect(stopped.sources).toEqual(['arch-guide'])
  })

  it('流式解析提前到达的 sources 事件并忽略非法 sources 载荷', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        stream(
          `event: snapshot\ndata: ${JSON.stringify({ ...receipt, status: 'running', text: '', sources: [] })}\n\n`,
          'event: sources\ndata: {"sources":[" postgresql-notes ","","postgresql-notes","arch-guide"]}\n\n',
          'event: sources\ndata: {"sources":"invalid"}\n\n',
          'event: sources\ndata: not-json\n\n',
          'event: delta\ndata: {"offset":0,"text":"项目使用 PostgreSQL[1]。"}\n\n',
          `event: terminal\ndata: ${JSON.stringify({ ...final, text: '项目使用 PostgreSQL[1]。', sources: ['postgresql-notes', 'arch-guide'] })}\n\n`,
        ),
      )
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => 'csrf')
    const received: unknown[] = []
    await api.submit(
      '12',
      { requestId, question: '数据库选型' },
      (event) => received.push(event),
      new AbortController().signal,
    )
    expect(received).toEqual([
      {
        kind: 'snapshot',
        value: { ...receipt, status: 'running', text: '', sources: [] },
      },
      {
        kind: 'sources',
        value: { sources: ['postgresql-notes', 'arch-guide'] },
      },
      {
        kind: 'delta',
        value: { offset: 0, text: '项目使用 PostgreSQL[1]。' },
      },
      {
        kind: 'terminal',
        value: {
          ...final,
          text: '项目使用 PostgreSQL[1]。',
          sources: ['postgresql-notes', 'arch-guide'],
        },
      },
    ])
  })

  it('无终态的断流仍可按同一执行编号订阅恢复', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(stream(`event: accepted\ndata: ${JSON.stringify(receipt)}\n\n`))
      .mockResolvedValueOnce(
        stream(
          `event: snapshot\ndata: ${JSON.stringify(final)}\n\n`,
          `event: terminal\ndata: ${JSON.stringify(final)}\n\n`,
        ),
      )
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => '')
    const signal = new AbortController().signal
    await expect(
      api.submit('conversation', { requestId, question: '测试' }, () => {}, signal),
    ).rejects.toBeInstanceOf(AgentChatError)
    await api.resume(executionId, () => {}, signal)
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/api/agent/v1/executions/${executionId}/events`)
    expect(fetcher.mock.calls[1]?.[1].method).toBe('GET')
  })
  it('按 requestId 静默取消接口复用同源凭据与 CSRF 请求头', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ code: 'OK', data: null }), {
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => 'csrf-token-123')
    await api.cancel('conv/12', requestId)

    expect(fetcher).toHaveBeenCalledTimes(1)
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe(`/api/agent/v1/conversations/conv%2F12/turns/${requestId}/cancel`)
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('same-origin')
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('csrf-token-123')
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
  })

  it('SSE 失败终态优先映射 error.message 为 errorMes，并在缺省时回退 errorMes', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        stream(
          `event: terminal\ndata: ${JSON.stringify({
            ...receipt,
            status: 'failed',
            text: '',
            error: { code: 'UPSTREAM_TIMEOUT', message: '模型上游响应超时，请稍后再试' },
          })}\n\n`,
        ),
      )
      .mockResolvedValueOnce(
        stream(
          `event: terminal\ndata: ${JSON.stringify({
            ...receipt,
            status: 'failed',
            text: '',
            errorMes: '旧格式失败原因',
          })}\n\n`,
        ),
      )
    vi.stubGlobal('fetch', fetcher)
    const api = createAgentChatApi(() => 'csrf')
    const received: { kind: string; value: unknown }[] = []
    const signal = new AbortController().signal

    await api.submit('12', { requestId, question: '测试' }, (e) => received.push(e), signal)
    await api.submit('12', { requestId, question: '测试2' }, (e) => received.push(e), signal)

    expect(received[0]?.value).toMatchObject({
      status: 'failed',
      errorMes: '模型上游响应超时，请稍后再试',
    })
    expect(received[1]?.value).toMatchObject({
      status: 'failed',
      errorMes: '旧格式失败原因',
    })
  })
})

it('通过读取会话的 AbortSignal 取消 HTTP 请求', async () => {
  const controller = new AbortController()
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
    const signal = init?.signal
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  try {
    const reading = createAgentChatApi(() => '').read('12', controller.signal)
    const aborted = expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agent/v1/conversations/12',
      expect.objectContaining({ method: 'GET', signal: controller.signal }),
    )
    controller.abort()
    await aborted
  } finally {
    vi.unstubAllGlobals()
  }
})
