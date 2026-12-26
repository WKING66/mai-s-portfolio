import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, nextTick, ref, shallowRef, watch, type Ref } from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { ACCOUNT_MENU_MESSAGES } from '../../../app/constants/navigation'
import {
  AgentChatError,
  isOfflineFallbackCode,
  type createAgentChatApi,
} from '../../../app/api/agentChat'
import {
  ASSISTANT_NETWORK_ERROR_MESSAGE,
  ASSISTANT_STREAM_INTERRUPTED_MESSAGE,
  ASSISTANT_TIMEOUT_ERROR_MESSAGE,
  DEFAULT_ASSISTANT_OFFLINE_TEXT,
  FIRST_TOKEN_EXTENDED_TIMEOUT_MS,
  FIRST_TOKEN_TIMEOUT_MS,
  isActiveTurnStatus,
  useSiteAssistant,
  type SiteAssistant,
} from '../../../app/composables/useSiteAssistant'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import * as assistantHistoryModule from '../../../app/utils/site/assistantHistory'
import * as assistantQuestionModule from '../../../app/utils/site/assistantQuestion'
import * as assistantSelectionModule from '../../../app/utils/site/assistantSelection'
import {
  formatAssistantQuestion,
  prepareAssistantQuote,
} from '../../../app/utils/site/assistantQuestion'
import { ANONYMOUS_CONVERSATION_KEY } from '../../../app/utils/site/assistantStorage'

type ChatApi = ReturnType<typeof createAgentChatApi>
const nuxtStates = vi.hoisted(() => new Map<string, Ref<unknown>>())
const currentNuxtApp = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
const V2_BLANK_DELTA = '\uE000v2\uE000 \n'

const api = vi.hoisted(() => ({
  status: vi.fn<ChatApi['status']>(),
  claim: vi.fn<ChatApi['claim']>(),
  create: vi.fn<ChatApi['create']>(),
  clearContent: vi.fn<ChatApi['clearContent']>(),
  list: vi.fn<ChatApi['list']>(),
  read: vi.fn<ChatApi['read']>(),
  readTurn: vi.fn<ChatApi['readTurn']>(),
  submit: vi.fn<ChatApi['submit']>(),
  cancel: vi.fn<ChatApi['cancel']>(),
  execution: vi.fn<ChatApi['execution']>(),
  resume: vi.fn<ChatApi['resume']>(),
  stop: vi.fn<ChatApi['stop']>(),
}))
vi.mock('#app', () => ({
  useNuxtApp: () => currentNuxtApp.value,
  useState: <T>(key: string, init?: () => T) => {
    let state = nuxtStates.get(key) as Ref<T> | undefined
    if (!state) {
      state = ref(init ? init() : undefined) as Ref<T>
      nuxtStates.set(key, state as Ref<unknown>)
    }
    return state
  },
}))
vi.mock('../../../app/api/agentChat', async (original) => ({
  ...(await original<typeof import('../../../app/api/agentChat')>()),
  createAgentChatApi: () => api,
}))
vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: () => ({ state: session, ensureSession: async () => undefined }),
}))

const session = shallowRef({ loggedIn: false, username: '', csrfToken: 'csrf' })
let activeChats: SiteAssistant[] = []
let values = new Map<string, string>()

function setup(newApp = false): SiteAssistant {
  if (newApp) {
    currentNuxtApp.value = {}
  }
  const chat = useSiteAssistant()
  if (!activeChats.includes(chat)) {
    activeChats.push(chat)
  }
  return chat
}

beforeEach(() => {
  vi.resetAllMocks()
  nuxtStates.clear()
  currentNuxtApp.value = {}
  activeChats = []
  session.value = { loggedIn: false, username: '', csrfToken: 'csrf' }
  values = new Map()
  vi.stubGlobal('localStorage', {
    get length() {
      return values.size
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  api.status.mockResolvedValue({ enabled: true })
  api.claim.mockResolvedValue({ conversationId: null })
  api.create.mockResolvedValue({ conversationId: '12' })
  api.list.mockResolvedValue({ items: [], nextCursor: null })
  api.read.mockResolvedValue({ turns: [] })
  api.readTurn.mockRejectedValue(new AgentChatError('轮次不存在', 404))
  api.cancel.mockResolvedValue(undefined)
})

afterEach(() => {
  for (const chat of activeChats) {
    chat.dispose()
  }
  activeChats = []
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const oldTurn = {
  requestId: 'request',
  executionId: '27',
  question: '旧问题',
  text: '旧回复',
  sources: [] as string[],
  status: 'completed',
} as const
const cleared = {
  conversationId: '12',
  title: '新会话',
  createdAt: '2026-11-18T00:00:00Z',
  turns: [],
}

describe('个人对话额度', () => {
  it('轮次受理和结算后刷新额度，限额拒绝后更新为零', async () => {
    const chat = setup()
    const submit = Promise.withResolvers<undefined>()
    const available = { anonymous: true, limit: 3, used: 0, remaining: 3 }
    const accepted = { ...available, used: 1, remaining: 2 }
    const exhausted = { ...available, used: 3, remaining: 0 }
    api.status.mockResolvedValue({ enabled: true, dailyQuota: available })
    await chat.bootstrap()
    expect(chat.dailyQuota.value).toEqual(available)

    api.status.mockResolvedValue({ enabled: true, dailyQuota: accepted })
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: null, status: 'completed' },
      })
      await submit.promise
      receive({ kind: 'terminal', value: { ...oldTurn, requestId: body.requestId } })
    })
    const sending = chat.send('普通问题')
    await vi.waitFor(() => expect(chat.dailyQuota.value).toEqual(accepted))
    submit.resolve(undefined)
    expect(await sending).toEqual({ status: 'completed' })
    expect(api.status).toHaveBeenCalledTimes(3)

    api.status.mockResolvedValue({ enabled: true, dailyQuota: exhausted })
    api.submit.mockRejectedValueOnce(new AgentChatError('额度暂已用完', 429, 'RATE_LIMITED'))
    await chat.send('继续提问')
    expect(chat.dailyQuota.value).toEqual(exhausted)
  })

  it('登录或退出立即清除旧身份额度，忽略延迟返回的账号额度', async () => {
    const visitor = { anonymous: true, limit: 3, used: 1, remaining: 2 }
    const account = { anonymous: false, limit: 9, used: 0, remaining: 9 }
    const pending = Promise.withResolvers<Awaited<ReturnType<ChatApi['status']>>>()
    const chat = setup()
    api.status.mockResolvedValue({ enabled: true, dailyQuota: visitor })
    await chat.loadStatus()
    expect(chat.dailyQuota.value).toEqual(visitor)

    api.status.mockReturnValueOnce(pending.promise)
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    expect(chat.dailyQuota.value).toBeUndefined()
    session.value = { loggedIn: false, username: '', csrfToken: '' }
    await vi.waitFor(() => expect(chat.dailyQuota.value).toEqual(visitor))

    pending.resolve({ enabled: true, dailyQuota: account })
    await pending.promise
    expect(chat.dailyQuota.value).toEqual(visitor)
  })
})

describe('会话正文按需恢复与向上分页', () => {
  it('登录先认领且不读取正文，打开后才读取最近页，重复打开复用结果', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.claim.mockResolvedValue({ conversationId: '12' })
    api.read.mockResolvedValue({ turns: [oldTurn], olderCursor: '27' })
    const chat = setup()
    await chat.loadStatus()
    expect(api.status).toHaveBeenCalledTimes(2)
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.list).not.toHaveBeenCalled()
    expect(api.read).not.toHaveBeenCalled()

    await Promise.all([chat.bootstrap(), chat.bootstrap()])
    chat.closeHistory()
    await chat.bootstrap()
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledExactlyOnceWith('12')
    expect(chat.turns.value).toEqual([oldTurn])
    expect(chat.olderCursor.value).toBe('27')
  })

  it('面板关闭且开关仍在途时立即认领，后登录的账号不能接管原访客会话', async () => {
    // 即使本地没有会话编号，服务端仍可凭访客 Cookie 认领。
    const status = Promise.withResolvers<{ enabled: boolean }>()
    const claim = Promise.withResolvers<{ conversationId: string }>()
    const claimant = vi.fn(() => session.value.username)
    api.status.mockReturnValue(status.promise)
    api.claim.mockImplementationOnce(() => {
      claimant()
      return claim.promise
    })
    const chat = setup()
    const loading = chat.loadStatus()
    await vi.waitFor(() => expect(api.status).toHaveBeenCalledOnce())
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    expect(claimant).toHaveReturnedWith('alice')
    expect(api.read).not.toHaveBeenCalled()
    session.value = { loggedIn: false, username: '', csrfToken: '' }
    session.value = { loggedIn: true, username: 'bob', csrfToken: 'bob-csrf' }
    api.list.mockResolvedValue({
      items: [{ conversationId: 'bob-history', updatedAt: cleared.createdAt }],
      nextCursor: null,
    })
    api.read.mockRejectedValueOnce(new Error('读取暂不可用'))
    status.resolve({ enabled: true })
    await loading
    await chat.bootstrap()
    expect(api.claim).toHaveBeenCalledOnce()
    expect(chat.error.value).toBe('读取暂不可用')
    claim.resolve({ conversationId: 'alice-guest-history' })
    await claim.promise
    chat.closeHistory()
    await chat.bootstrap()
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.read.mock.calls).toEqual([['bob-history'], ['bob-history']])
    expect(chat.conversationId.value).toBe('bob-history')
  })

  it('认领结果未知时，同一账号可重开重试，另一个账号刷新也不能认领', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    api.claim.mockRejectedValueOnce(new Error('认领连接断开'))
    const alice = setup()
    await alice.bootstrap()
    expect(alice.error.value).toBe('认领连接断开')
    expect(api.read).not.toHaveBeenCalled()
    alice.dispose()

    session.value = { loggedIn: true, username: 'bob', csrfToken: 'bob-csrf' }
    const bob = setup(true)
    await bob.bootstrap()
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.read).not.toHaveBeenCalled()
    bob.closeHistory()
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    api.claim.mockResolvedValue({ conversationId: null })
    await bob.bootstrap()
    expect(api.claim).toHaveBeenCalledTimes(2)
    expect(bob.error.value).toBe('')
  })

  it('首个账号关闭面板时认领完成，后登录的账号只打开自己的历史', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, 'guest-history')
    const chat = setup()
    await chat.loadStatus()
    api.claim.mockResolvedValueOnce({ conversationId: 'guest-history' })
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    await vi.waitFor(() => expect(values.has(ANONYMOUS_CONVERSATION_KEY)).toBe(false))
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.list).not.toHaveBeenCalled()
    expect(api.read).not.toHaveBeenCalled()

    session.value = { loggedIn: false, username: '', csrfToken: '' }
    session.value = { loggedIn: true, username: 'bob', csrfToken: 'bob-csrf' }
    api.list.mockResolvedValue({
      items: [{ conversationId: 'bob-history', updatedAt: cleared.createdAt }],
      nextCursor: null,
    })
    await chat.bootstrap()
    expect(api.read).toHaveBeenCalledExactlyOnceWith('bob-history')
    expect(chat.conversationId.value).toBe('bob-history')
  })

  it('正文恢复失败后重开重试，成功后重新打开不重复读取', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockRejectedValueOnce(new Error('读取失败')).mockResolvedValue({ turns: [oldTurn] })
    const chat = setup()
    await chat.bootstrap()
    expect(chat.error.value).toBe('读取失败')
    chat.closeHistory()
    await chat.bootstrap()
    expect(chat.turns.value).toEqual([oldTurn])
    expect(chat.error.value).toBe('')
    chat.closeHistory()
    await chat.bootstrap()
    expect(api.read.mock.calls).toEqual([['12'], ['12']])
  })

  it('账号列表暂不可用时重开重试，并复用已完成的认领', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    api.list.mockRejectedValueOnce(new Error('列表暂不可用')).mockResolvedValueOnce({
      items: [{ conversationId: 'alice-history', updatedAt: cleared.createdAt }],
      nextCursor: null,
    })
    api.read.mockResolvedValue({ turns: [oldTurn] })
    const chat = setup()
    await chat.bootstrap()
    expect(chat.error.value).toBe('列表暂不可用')
    expect(api.read).not.toHaveBeenCalled()
    chat.closeHistory()
    await chat.bootstrap()
    expect(api.list).toHaveBeenCalledTimes(2)
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledExactlyOnceWith('alice-history')
    expect(chat.error.value).toBe('')
  })

  it('没有会话列表标题时，读完 24 轮仍沿用详情标题', async () => {
    const turns = Array.from({ length: 24 }, (_, index) => ({
      ...oldTurn,
      requestId: String(index + 1),
      question: '问题 ' + (index + 1),
    }))
    api.read
      .mockResolvedValueOnce({ title: '服务端标题', turns: turns.slice(14), olderCursor: '15' })
      .mockResolvedValueOnce({ turns: turns.slice(4, 14), olderCursor: '5' })
      .mockResolvedValueOnce({ turns: turns.slice(0, 4), olderCursor: null })
    const chat = setup()
    const title = () =>
      assistantHistoryModule.resolveCurrentConversationTitle(
        chat.histories.value,
        chat.conversationId.value,
        chat.turns.value,
        chat.conversationTitle.value,
      )
    await chat.open('12')
    expect(title()).toBe('服务端标题')
    await chat.loadOlderTurns(vi.fn())
    expect(title()).toBe('服务端标题')
    await chat.loadOlderTurns(vi.fn())
    expect(chat.turns.value).toEqual(turns)
    expect(title()).toBe('服务端标题')
    expect(api.list).not.toHaveBeenCalled()
  })

  it('原账号重开可重试失败的认领，确认无历史后清除错误', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'alice-csrf' }
    api.claim.mockRejectedValueOnce(new Error('认领请求失败'))
    const chat = setup()
    await chat.bootstrap()
    expect(chat.error.value).toBe('认领请求失败')
    expect(api.claim).toHaveBeenCalledOnce()
    chat.closeHistory()
    await chat.bootstrap()
    expect(api.claim).toHaveBeenCalledTimes(2)
    expect(chat.error.value).toBe('')
    expect(api.read).not.toHaveBeenCalled()
  })

  it('合并更早页面、去重并忽略切换会话前发起的迟到页', async () => {
    const chat = setup()
    const older = { ...oldTurn, requestId: 'older', question: '与会话标题无关的早期问题' }
    api.read.mockResolvedValueOnce({ turns: [oldTurn], olderCursor: '27', title: '已有标题' })
    await chat.open('12')
    api.read.mockResolvedValueOnce({ turns: [older, oldTurn, older], olderCursor: '17' })
    const beforePrepend = vi.fn(() => expect(chat.turns.value).toEqual([oldTurn]))
    await chat.loadOlderTurns(beforePrepend)
    expect(api.read).toHaveBeenLastCalledWith('12', expect.any(AbortSignal), '27')
    expect(beforePrepend).toHaveBeenCalledOnce()
    expect(chat.turns.value).toEqual([older, oldTurn])
    expect(chat.conversationTitle.value).toBe('已有标题')
    expect(chat.olderCursor.value).toBe('17')

    const pending = Promise.withResolvers<Awaited<ReturnType<ChatApi['read']>>>()
    api.read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ turns: [oldTurn] })
    const staleAnchor = vi.fn()
    const loading = chat.loadOlderTurns(staleAnchor)
    await chat.loadOlderTurns(staleAnchor)
    expect(api.read).toHaveBeenCalledTimes(3)
    await chat.open('34')
    pending.resolve({ turns: [older], olderCursor: '7' })
    await loading
    expect(staleAnchor).not.toHaveBeenCalled()
    expect(chat.conversationId.value).toBe('34')
    expect(chat.turns.value).toEqual([oldTurn])
    expect(chat.olderCursor.value).toBeNull()
    expect(chat.loadingOlder.value).toBe(false)
  })
})

describe('离线导览与断流查证', () => {
  it('查证期间停止并重发，迟到的已保存终态不能改写旧气泡或解锁新轮', async () => {
    const chat = setup()
    await chat.bootstrap()
    const lookup = Promise.withResolvers<Awaited<ReturnType<ChatApi['readTurn']>>>()
    const reading = Promise.withResolvers<undefined>()
    const secondStream = Promise.withResolvers<undefined>()
    api.readTurn.mockImplementationOnce(() => {
      reading.resolve(undefined)
      return lookup.promise
    })
    api.submit
      .mockImplementationOnce(async (_id, body, receive) => {
        receive({
          kind: 'accepted',
          value: { requestId: body.requestId, executionId: null, status: 'completed' },
        })
      })
      .mockImplementationOnce(async (_id, body, receive) => {
        receive({ kind: 'delta', value: { offset: 0, text: '新正文' } })
        await secondStream.promise
        receive({
          kind: 'terminal',
          value: { ...oldTurn, requestId: body.requestId, text: '新正文完成' },
        })
      })

    const first = chat.send('第一问')
    await reading.promise
    const requestId = chat.latest.value!.requestId
    await chat.stop()
    const second = chat.send('第二问')
    lookup.resolve({ ...oldTurn, requestId, text: '迟到的答复' })
    expect(await first).toEqual({ status: 'interrupted' })
    expect(chat.turns.value[0]).toMatchObject({ status: 'interrupted', text: '' })
    expect(chat.latest.value).toMatchObject({ question: '第二问', text: '新正文' })
    expect(chat.generating.value).toBe(true)
    expect(chat.canStop.value).toBe(true)
    secondStream.resolve(undefined)
    expect(await second).toEqual({ status: 'completed' })
    expect(chat.latest.value?.text).toBe('新正文完成')
  })

  const offlineCodes = ['AGENT_OFFLINE', 'MODEL_UNAVAILABLE']

  it.each(offlineCodes)('提交 %s 后保留用户气泡和离线码', async (code) => {
    api.status.mockResolvedValue({ enabled: true, offlineText: '自定义离线导览' })
    api.submit.mockRejectedValueOnce(new AgentChatError('上游暂不可用', 503, code))
    const chat = setup()
    await chat.bootstrap()
    expect(await chat.send('普通问题')).toEqual({ status: 'failed' })
    expect(chat.offlineText.value).toBe('自定义离线导览')
    expect(chat.latest.value).toMatchObject({
      question: '普通问题',
      status: 'failed',
      errorCode: code,
      text: '',
      sources: [],
    })
    expect(isOfflineFallbackCode(chat.latest.value?.errorCode)).toBe(true)
    expect(api.cancel).not.toHaveBeenCalled()
    expect(chat.error.value).toBe('')
  })

  it.each(offlineCodes)('终态和历史回填 %s 都保留离线码', async (code) => {
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '27',
          status: 'failed',
          text: '',
          errorCode: code,
          errorMes: '上游暂不可用',
        },
      })
    })
    const chat = setup()
    await chat.bootstrap()
    expect(chat.offlineText.value).toBe(DEFAULT_ASSISTANT_OFFLINE_TEXT)
    expect(await chat.send('普通问题')).toEqual({ status: 'failed' })
    const saved = chat.latest.value!
    expect(saved).toMatchObject({ question: '普通问题', status: 'failed', errorCode: code })
    expect(chat.error.value).toBe('')
    api.read.mockResolvedValueOnce({ turns: [saved] })
    await chat.open('12')
    expect(chat.latest.value).toMatchObject({
      question: '普通问题',
      status: 'failed',
      errorCode: code,
    })
    expect(isOfflineFallbackCode(chat.latest.value?.errorCode)).toBe(true)
    expect(api.cancel).not.toHaveBeenCalled()
  })

  it('HTTP 429 RATE_LIMITED 使用服务端提示', async () => {
    const code = 'RATE_LIMITED'
    api.submit.mockRejectedValueOnce(new AgentChatError('请稍后重试', 429, code))
    const chat = setup()
    await chat.bootstrap()
    expect(await chat.send('普通问题')).toEqual({ status: 'failed' })
    expect(chat.error.value).toBe('请稍后重试')
    expect(chat.latest.value).toMatchObject({ status: 'failed', errorCode: code })
    expect(isOfflineFallbackCode(chat.latest.value?.errorCode)).toBe(false)
    expect(api.cancel).not.toHaveBeenCalled()
  })

  it.each(['AGENT_UNAVAILABLE', 'UNKNOWN_503', undefined])(
    '提交返回 HTTP 503（%s）且受理不明时取消原请求并回填提问',
    async (code) => {
      api.submit.mockRejectedValueOnce(new AgentChatError('请稍后重试', 503, code))
      const chat = setup()
      await chat.bootstrap()
      expect(await chat.send('普通问题')).toEqual({ status: 'rolled_back', reason: 'network' })
      expect(chat.error.value).toBe(ASSISTANT_NETWORK_ERROR_MESSAGE)
      expect(chat.turns.value).toEqual([])
      const requestId = api.submit.mock.calls[0]![1].requestId
      expect(api.cancel).toHaveBeenCalledExactlyOnceWith('12', requestId)
    },
  )

  it('旧失败记录与普通执行失败不会触发离线导览', async () => {
    const chat = setup()
    api.read.mockResolvedValueOnce({
      turns: [
        { ...oldTurn, status: 'failed', text: '', errorCode: null },
        {
          ...oldTurn,
          requestId: 'another',
          status: 'failed',
          text: '',
          errorCode: 'EXECUTION_FAILED',
        },
      ],
    })
    await chat.open('12')
    expect(chat.turns.value.map((turn) => isOfflineFallbackCode(turn.errorCode))).toEqual([
      false,
      false,
    ])
  })

  it('仅收到静态完成收据时按原请求号查一次已保存正文', async () => {
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: null, status: 'completed' },
      })
      api.readTurn.mockResolvedValueOnce({
        ...oldTurn,
        requestId: body.requestId,
        text: '静态答复',
        executionId: null,
        responseKind: 'FAQ',
      })
      throw new AgentChatError('回答连接已中断。', 0)
    })
    const chat = setup()
    await chat.bootstrap()
    expect(await chat.send('普通问题')).toEqual({ status: 'completed' })
    expect(chat.latest.value).toMatchObject({ text: '静态答复', responseKind: 'FAQ' })
    expect(api.readTurn).toHaveBeenCalledExactlyOnceWith(
      '12',
      chat.latest.value!.requestId,
      expect.any(AbortSignal),
    )
    expect(api.read).not.toHaveBeenCalled()
    expect(api.cancel).not.toHaveBeenCalled()
  })

  it('查不到同请求号的终态时，完成收据不会产生空回复', async () => {
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: null, status: 'completed' },
      })
      throw new AgentChatError('回答连接已中断。', 0)
    })
    const chat = setup()
    await chat.bootstrap()
    expect(await chat.send('普通问题')).toEqual({ status: 'rolled_back', reason: 'network' })
    expect(chat.latest.value).toBeUndefined()
    expect(api.readTurn).toHaveBeenCalledTimes(1)
    expect(api.read).not.toHaveBeenCalled()
  })

  it('抽屉在失败状态区展示导览，收到受理后继续展示等待提示', () => {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    expect(source).toContain("turn.status === 'failed' && isOfflineFallbackCode(turn.errorCode)")
    expect(source).toContain('<p role="status">{{ offlineText }}</p>')
    expect(source).toContain('to="/blog"')
    expect(source).toContain('to="/#projects"')
    expect(source).toContain('to="/#contact"')
    expect(source).toMatch(
      /isActiveTurnStatus\(turn.status\) &&\s+progress\?\.requestId === turn.requestId/,
    )
    expect(isActiveTurnStatus('accepted')).toBe(true)
  })
})

describe('清空聊天内容', () => {
  it('更新当前历史标题并保留原会话供下一问使用', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValue({
      items: [{ conversationId: '12', title: '旧问题', updatedAt: cleared.createdAt }],
      nextCursor: null,
    })
    api.read.mockResolvedValue({ turns: [oldTurn] })
    api.clearContent.mockImplementation(async () => ({ ...cleared, turns: [] }))
    const chat = setup()
    await chat.bootstrap()

    expect(await chat.clearContent()).toBe(true)
    expect(api.clearContent).toHaveBeenCalledWith('12')
    expect(chat.turns.value).toEqual([])
    expect(chat.histories.value[0]?.title).toBe('新会话')

    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: { requestId: body.requestId, executionId: '28', status: 'completed', text: '答' },
      })
    })
    await chat.send('下一问')
    expect(api.submit.mock.calls[0]?.[0]).toBe('12')
    expect(api.create).not.toHaveBeenCalled()
  })

  it('匿名会话清空后仍保留同一个续读编号', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValue({ turns: [oldTurn] })
    api.clearContent.mockImplementation(async () => ({ ...cleared, turns: [] }))
    const chat = setup()
    await chat.bootstrap()
    expect(await chat.clearContent()).toBe(true)
    expect(chat.turns.value).toEqual([])
    expect(values.get(ANONYMOUS_CONVERSATION_KEY)).toBe('12')
  })

  it('服务端返回 409 时保留正文并提示先停止生成', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValue({ turns: [oldTurn] })
    api.clearContent.mockRejectedValue(new AgentChatError('Conflict', 409))
    const chat = setup()
    await chat.bootstrap()

    await expect(chat.clearContent()).rejects.toThrow('请先停止生成')
    expect(chat.turns.value).toEqual([oldTurn])
    expect(chat.canClearContent.value).toBe(true)
  })

  it('跨登录状态的迟到清空响应不能覆盖新选中的会话', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValueOnce({ turns: [oldTurn] })
    let complete!: (result: Awaited<ReturnType<ChatApi['clearContent']>>) => void
    api.clearContent.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    )
    const chat = setup()
    await chat.bootstrap()
    const pending = chat.clearContent()

    const accountTurn = { ...oldTurn, question: '账号历史' }
    api.list.mockResolvedValue({
      items: [{ conversationId: '22', updatedAt: cleared.createdAt }],
      nextCursor: null,
    })
    api.read.mockResolvedValue({ turns: [accountTurn] })
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    await vi.waitFor(() => expect(chat.conversationId.value).toBe('22'))
    complete(cleared)

    expect(await pending).toBe(false)
    expect(chat.turns.value).toEqual([accountTurn])
  })

  it('存在尚未结束的回复时，不发清空请求', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValue({ turns: [{ ...oldTurn, status: 'running' }] })
    api.resume.mockImplementation(() => new Promise(() => undefined))
    const chat = setup()
    await chat.bootstrap()

    expect(chat.canClearContent.value).toBe(false)
    expect(await chat.clearContent()).toBe(false)
    expect(api.clearContent).not.toHaveBeenCalled()
  })
})

describe('回答进度与自动折叠摘要', () => {
  it('按 kind 去重、首字到达自动折叠并仅保留内存摘要，无进度轮次不写空白记录', async () => {
    const chat = setup()
    await chat.bootstrap()
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({ kind: 'progress', value: { kind: 'thinking', label: '正在思考问题' } })
      receive({ kind: 'progress', value: { kind: 'thinking', label: '正在思考问题' } })
      receive({ kind: 'progress', value: { kind: 'tool', label: '正在检索站内文章' } })
      expect(chat.progress.value).toEqual({
        requestId: body.requestId,
        current: { kind: 'tool', label: '正在检索站内文章' },
        stages: [
          { kind: 'thinking', label: '正在思考问题' },
          { kind: 'tool', label: '正在检索站内文章' },
        ],
        outputStarted: false,
      })

      receive({ kind: 'delta', value: { offset: 0, text: '答' } })
      // 首字正文到达后自动折叠（current=null, outputStarted=true），并忽略迟到 progress。
      receive({ kind: 'progress', value: { kind: 'queued', label: '正在排队等待' } })
      expect(chat.progress.value).toEqual({
        requestId: body.requestId,
        current: null,
        stages: [
          { kind: 'thinking', label: '正在思考问题' },
          { kind: 'tool', label: '正在检索站内文章' },
        ],
        outputStarted: true,
      })

      receive({
        kind: 'terminal',
        value: { requestId: body.requestId, executionId: '27', status: 'completed', text: '答案' },
      })
      expect(chat.progress.value).toBeUndefined()
    })

    await chat.send('问题')
    expect(chat.latest.value?.text).toBe('答案')
    expect(chat.error.value).toBe('')
    const finished = chat.latest.value!
    expect(chat.finishedProgress.get(finished)).toEqual([
      { kind: 'thinking', label: '正在思考问题' },
      { kind: 'tool', label: '正在检索站内文章' },
    ])
    // 进度仅保留内存态，不写入 localStorage。
    expect([...values.entries()]).toEqual([[ANONYMOUS_CONVERSATION_KEY, '12']])

    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '28',
          status: 'completed',
          text: '直接回答',
        },
      })
    })
    await chat.send('下一问')
    expect(chat.finishedProgress.get(finished)).toEqual([
      { kind: 'thinking', label: '正在思考问题' },
      { kind: 'tool', label: '正在检索站内文章' },
    ])
    expect(chat.finishedProgress.get(chat.latest.value!)).toBeUndefined()
  })

  it('断线重连通过 snapshot.publicProgress 恢复进度，对同 kind 去重并在已进入正文时直接折叠摘要', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValueOnce({
      turns: [
        { ...oldTurn, requestId: 'resume-1', executionId: '41', text: '', status: 'running' },
      ],
    })
    api.resume.mockImplementationOnce(async (_executionId, receive) => {
      receive({
        kind: 'snapshot',
        value: {
          requestId: 'resume-1',
          executionId: '41',
          status: 'running',
          text: '',
          sources: [],
          publicProgress: { kind: 'tool', label: '正在检索站内文章' },
        },
      })
      receive({ kind: 'progress', value: { kind: 'tool', label: '正在检索站内文章' } })
      expect(chat.progress.value).toEqual({
        requestId: 'resume-1',
        current: { kind: 'tool', label: '正在检索站内文章' },
        stages: [{ kind: 'tool', label: '正在检索站内文章' }],
        outputStarted: false,
      })
      receive({ kind: 'delta', value: { offset: 0, text: '恢复正文' } })
      expect(chat.progress.value?.current).toBeNull()
      expect(chat.progress.value?.outputStarted).toBe(true)
      receive({
        kind: 'terminal',
        value: {
          requestId: 'resume-1',
          executionId: '41',
          status: 'completed',
          text: '恢复正文',
          sources: [],
        },
      })
    })

    const chat = setup()
    await chat.bootstrap()
    expect(chat.progress.value).toBeUndefined()
    expect(chat.finishedProgress.get(chat.latest.value!)).toEqual([
      { kind: 'tool', label: '正在检索站内文章' },
    ])

    // 场景 B：重连快照已进入正文阶段，同时携带最近 publicProgress，直接收敛为折叠摘要。
    api.read.mockResolvedValueOnce({
      turns: [
        { ...oldTurn, requestId: 'resume-2', executionId: '42', text: '', status: 'running' },
      ],
    })
    let finishMidStream!: () => void
    api.resume.mockImplementationOnce(async (_executionId, receive) => {
      receive({
        kind: 'snapshot',
        value: {
          requestId: 'resume-2',
          executionId: '42',
          status: 'running',
          text: '已输出片段',
          sources: [],
          publicProgress: { kind: 'tool', label: '正在检索站内文章' },
        },
      })
      await new Promise<void>((resolve) => {
        finishMidStream = resolve
      })
    })
    await chat.open('12')
    await vi.waitFor(() => expect(chat.progress.value?.outputStarted).toBe(true))
    expect(chat.progress.value).toEqual({
      requestId: 'resume-2',
      current: null,
      stages: [{ kind: 'tool', label: '正在检索站内文章' }],
      outputStarted: true,
    })

    await chat.stop()
    finishMidStream()
    expect(chat.progress.value).toBeUndefined()
    expect(chat.generating.value).toBe(false)
    expect(chat.finishedProgress.get(chat.latest.value!)).toEqual([
      { kind: 'tool', label: '正在检索站内文章' },
    ])
  })
})

describe('带引用的提问', () => {
  it('引用不拆分 emoji，摘录生成 > 引用块且不挤占 300 字提问额度', () => {
    const quote = prepareAssistantQuote('字'.repeat(199) + '😀后续')
    expect(quote).toEqual({ text: '字'.repeat(199), truncated: true })
    for (const action of ['解释这段', '展开讲讲']) {
      expect(formatAssistantQuestion(action, quote.text)).toBe(
        '参考以下摘录：\n> ' + quote.text + '\n\n' + action,
      )
    }
    expect(formatAssistantQuestion(' ', quote.text)).toBe('')
    expect(formatAssistantQuestion('😀'.repeat(150)).length).toBe(300)
  })

  it('账号切换后忽略原会话迟到的流事件与状态更新', async () => {
    const chat = setup()
    await chat.bootstrap()
    let lateEvent: (() => void) | undefined
    let finishSubmit!: () => void
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      lateEvent = () => {
        receive({
          kind: 'accepted',
          value: { requestId: body.requestId, executionId: '27', status: 'accepted' },
        })
        receive({ kind: 'delta', value: { offset: 0, text: '旧会话迟到正文' } })
      }
      await new Promise<void>((resolve) => {
        finishSubmit = resolve
      })
    })
    const sending = chat.send('访客问题')
    await vi.waitFor(() => expect(api.submit).toHaveBeenCalledOnce())
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    await vi.waitFor(() => expect(api.list).toHaveBeenCalled())
    lateEvent?.()
    finishSubmit()
    await sending
    expect(chat.turns.value).toEqual([])
    expect(chat.error.value).toBe('')
  })

  it('独立校验 300 字问题与 200 字摘录：200+300 可发送且向后端提交独立 quote/source 字段', async () => {
    const chat = setup()
    await chat.bootstrap()
    const quote200 = '摘'.repeat(200)
    const question300 = '问'.repeat(300)
    const source = { type: 'blog' as const, title: '架构笔记', slug: 'arch-notes' }

    expect(await chat.send(question300 + '超', { quote: quote200, source })).toEqual({
      status: 'ignored',
    })
    expect(await chat.send('正常问题', { quote: quote200 + '超', source })).toEqual({
      status: 'ignored',
    })
    expect(api.create).not.toHaveBeenCalled()
    expect(api.submit).not.toHaveBeenCalled()

    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      expect(body.question).toBe(question300)
      expect(body.quote).toBe(quote200)
      expect(body.source).toEqual(source)
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: '27', status: 'accepted' },
      })
      receive({
        kind: 'terminal',
        value: { requestId: body.requestId, executionId: '27', status: 'completed', text: '答' },
      })
    })
    expect(await chat.send(question300, { quote: quote200, source })).toEqual({
      status: 'completed',
    })
    expect(api.submit).toHaveBeenCalledOnce()
    // 本地乐观展示格式与后端持久化一致：无 `/ slug:`、逐行 `> `。
    expect(chat.latest.value?.question).toBe(
      `参考以下摘录（博客文章《架构笔记》）：\n> ${quote200}\n\n${question300}`,
    )
    expect(chat.latest.value?.text).toBe('答')
  })
})

describe('站点聊天会话恢复', () => {
  it('同一身份连续打开会话，逆序返回时只展示并记住最后选择', async () => {
    const chat = setup()
    await chat.bootstrap()
    const earlier = Promise.withResolvers<Awaited<ReturnType<ChatApi['read']>>>()
    api.read.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce({
      turns: [{ ...oldTurn, text: '最后选择' }],
    })
    const first = chat.open('11')
    await chat.open('12')
    expect(chat.restoring.value).toBe(false)
    earlier.resolve({ turns: [oldTurn] })
    await first
    expect(chat.conversationId.value).toBe('12')
    expect(chat.latest.value?.text).toBe('最后选择')
    expect(values.get(ANONYMOUS_CONVERSATION_KEY)).toBe('12')
  })

  it('无执行号的待确认历史直接标为中断，解锁界面且不轮询', async () => {
    vi.useFakeTimers()
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValueOnce({
      turns: [{ ...oldTurn, status: 'pending', executionId: null, text: '' }],
    })
    const chat = setup()
    await chat.bootstrap()
    expect(chat.latest.value).toMatchObject({
      status: 'interrupted',
      errorMes: '上次回答未完成，请重新发送。',
    })
    expect(chat.generating.value).toBe(false)
    expect(chat.canClearContent.value).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(api.read).toHaveBeenCalledTimes(1)
    expect(api.resume).not.toHaveBeenCalled()
    expect(api.execution).not.toHaveBeenCalled()
    expect(api.submit).not.toHaveBeenCalled()
  })

  it('发送与完整流结束后只存匿名 ID', async () => {
    api.submit.mockImplementation(async (_id, body, receive) => {
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: '27', status: 'accepted' },
      })
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '27',
          status: 'completed',
          text: 'server answer',
        },
      })
    })
    const chat = setup()
    await chat.bootstrap()
    await chat.send('private question')
    expect(chat.latest.value?.text).toBe('server answer')
    expect([...values.entries()]).toEqual([[ANONYMOUS_CONVERSATION_KEY, '12']])
  })

  it('浏览器存储被限制时仍可完成本页问答', async () => {
    vi.stubGlobal('localStorage', {
      get length() {
        throw new Error('storage denied')
      },
    })
    api.submit.mockImplementation(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '27',
          status: 'completed',
          text: 'answer',
        },
      })
    })
    const chat = setup()
    await chat.bootstrap()
    await chat.send('question')
    expect(chat.latest.value?.text).toBe('answer')
    expect(chat.error.value).toBe('')
  })

  it('旧匿名编号失效后自动恢复历史，不发起问答', async () => {
    const oldId = '12345678-1234-1234-1234-123456789abc'
    values.set(ANONYMOUS_CONVERSATION_KEY, oldId)
    api.read.mockRejectedValueOnce(new AgentChatError('Not found', 404))
    api.read.mockResolvedValueOnce({
      turns: [
        {
          requestId: 'old-request',
          executionId: '27',
          question: '旧问题',
          text: '旧回复',
          status: 'completed',
        },
      ],
    })

    const chat = setup()
    await chat.bootstrap()

    expect(api.create).toHaveBeenCalledOnce()
    expect(api.read.mock.calls).toEqual([[oldId], ['12']])
    expect(chat.latest.value?.text).toBe('旧回复')
    expect(values.get(ANONYMOUS_CONVERSATION_KEY)).toBe('12')
    expect(api.submit).not.toHaveBeenCalled()
  })

  it('登录后按原编号读取服务端归属，成功后移除匿名编号', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.claim.mockResolvedValue({ conversationId: '12' })
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    const chat = setup()
    await chat.bootstrap()
    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledWith('12')
    expect(api.claim.mock.invocationCallOrder[0]).toBeLessThan(
      api.read.mock.invocationCallOrder[0]!,
    )
    expect(chat.conversationId.value).toBe('12')
    expect(values.size).toBe(0)
  })

  it('登录后没有本地匿名编号也会尝试认领 Cookie 对应的历史', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.claim.mockResolvedValue({ conversationId: '12' })
    api.read.mockResolvedValue({ turns: [oldTurn] })
    const chat = setup()
    await chat.bootstrap()

    expect(api.claim).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledWith('12')
    expect(chat.conversationId.value).toBe('12')
    expect(chat.turns.value).toEqual([oldTurn])
    expect(api.list).not.toHaveBeenCalled()
  })

  it('认领失败保留匿名编号，不读取账号或伪装迁移成功', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.claim.mockRejectedValue(new Error('服务暂不可用'))
    const chat = setup()
    await chat.bootstrap()
    expect(values.get(ANONYMOUS_CONVERSATION_KEY)).toBe('12')
    expect(chat.error.value).toBe('服务暂不可用')
    expect(api.read).not.toHaveBeenCalled()
  })

  it('迟到的停止响应只作用于原轮次，下一轮继续输出', async () => {
    type Receive = Parameters<ChatApi['submit']>[2]
    const complete = new Map<string, () => void>()
    const receivers = new Map<string, Receive>()
    const signals: AbortSignal[] = []
    const bodies: Parameters<ChatApi['submit']>[1][] = []
    api.submit.mockImplementation(async (_id, body, receive, signal) => {
      bodies.push(body)
      signals.push(signal)
      receivers.set(body.requestId, receive)
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: body.requestId, status: 'accepted' },
      })
      receive({ kind: 'delta', value: { offset: 0, text: '首字' } })
      await new Promise<void>((resolve) => {
        complete.set(body.requestId, resolve)
      })
    })
    let resolveStop!: (value: Awaited<ReturnType<ChatApi['stop']>>) => void
    api.stop.mockReturnValue(
      new Promise((resolve) => {
        resolveStop = resolve
      }),
    )
    const chat = setup()
    await chat.bootstrap()
    const firstSending = chat.send('first')
    await vi.waitFor(() => expect(chat.canStop.value).toBe(true))

    const stopping = chat.stop()
    expect(chat.generating.value).toBe(false)
    expect(signals[0]!.aborted).toBe(true)

    const secondSending = chat.send('second')
    await vi.waitFor(() => expect(bodies).toHaveLength(2))

    const first = bodies[0]!
    resolveStop({
      requestId: first.requestId,
      executionId: first.requestId,
      status: 'interrupted',
      text: '首字',
      sources: ['arch-guide'],
    })
    complete.get(first.requestId)!()
    await Promise.all([stopping, firstSending])

    expect(signals[1]!.aborted).toBe(false)
    const second = bodies[1]!
    receivers.get(second.requestId)!({
      kind: 'terminal',
      value: {
        requestId: second.requestId,
        executionId: second.requestId,
        status: 'completed',
        text: 'second answer',
      },
    })
    complete.get(second.requestId)!()
    await secondSending
    expect(chat.latest.value?.text).toBe('second answer')
  })

  it('账号刷新从服务端最近会话恢复，不写账号缓存', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValue({
      items: [{ conversationId: '19', updatedAt: '2026-11-18T00:00:00Z' }],
      nextCursor: null,
    })
    const chat = setup()
    await chat.bootstrap()
    expect(chat.conversationId.value).toBe('19')
    expect(values.size).toBe(0)
  })

  it('初始化拉取历史首屏期间并发调用 loadHistory 时复用在途请求，不跳过最近会话自动恢复', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    const listDeferred = Promise.withResolvers<Awaited<ReturnType<ChatApi['list']>>>()
    api.list.mockReturnValue(listDeferred.promise)
    api.read.mockResolvedValue({ turns: [oldTurn] })

    const chat = setup()
    const booting = chat.bootstrap()
    await vi.waitFor(() => expect(api.list).toHaveBeenCalledTimes(1))

    // 模拟初始化在途时用户打开助手或历史菜单再次触发首屏 loadHistory。
    const concurrentLoad = chat.loadHistory()
    expect(api.list).toHaveBeenCalledTimes(1)

    listDeferred.resolve({
      items: [
        { conversationId: 'conv-latest', title: '最近会话', updatedAt: '2026-12-16T10:00:00Z' },
      ],
      nextCursor: null,
    })
    await Promise.all([booting, concurrentLoad])

    expect(chat.histories.value).toHaveLength(1)
    expect(chat.conversationId.value).toBe('conv-latest')
    expect(api.read).toHaveBeenCalledWith('conv-latest')
  })

  it('在途历史首屏请求未返回时新建会话，不复用创建前旧快照且丢弃迟到旧响应', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValueOnce({
      items: [{ conversationId: 'conv-old', title: '旧会话', updatedAt: '2026-12-16T09:00:00Z' }],
      nextCursor: null,
    })
    api.read.mockResolvedValue({ turns: [oldTurn] })

    const chat = setup()
    await chat.bootstrap()

    const staleList = Promise.withResolvers<Awaited<ReturnType<ChatApi['list']>>>()
    const freshList = Promise.withResolvers<Awaited<ReturnType<ChatApi['list']>>>()
    api.list.mockReturnValueOnce(staleList.promise).mockReturnValueOnce(freshList.promise)
    api.create.mockResolvedValueOnce({ conversationId: 'conv-new' })

    // 1. 打开历史菜单触发首屏请求，在服务端返回前用户立即点击新建会话。
    const staleLoad = chat.loadHistory()
    const creating = chat.newConversation()
    await vi.waitFor(() => expect(api.list).toHaveBeenCalledTimes(3))

    // 2. 新建会话后的新历史请求先返回（包含刚创建的 conv-new）。
    freshList.resolve({
      items: [
        { conversationId: 'conv-new', title: '新会话', updatedAt: '2026-12-16T10:05:00Z' },
        { conversationId: 'conv-old', title: '旧会话', updatedAt: '2026-12-16T09:00:00Z' },
      ],
      nextCursor: null,
    })
    await creating

    expect(chat.conversationId.value).toBe('conv-new')
    expect(chat.histories.value.map((item) => item.conversationId)).toEqual([
      'conv-new',
      'conv-old',
    ])

    // 3. 创建前的旧历史快照迟到返回，应被序号丢弃而非覆盖刚创建的新会话。
    staleList.resolve({
      items: [{ conversationId: 'conv-old', title: '旧会话', updatedAt: '2026-12-16T09:00:00Z' }],
      nextCursor: null,
    })
    await staleLoad

    expect(chat.histories.value.map((item) => item.conversationId)).toEqual([
      'conv-new',
      'conv-old',
    ])
  })

  it('首问创建新会话后，创建前仍在途的历史响应迟到返回会被序号丢弃而非覆盖列表', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValueOnce({ items: [], nextCursor: null })

    const chat = setup()
    await chat.bootstrap()
    expect(chat.conversationId.value).toBeUndefined()

    const staleList = Promise.withResolvers<Awaited<ReturnType<ChatApi['list']>>>()
    api.list.mockReturnValueOnce(staleList.promise)
    api.create.mockResolvedValueOnce({ conversationId: 'conv-first' })
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: 'exec-first',
          status: 'completed',
          text: '首问回答完成',
        },
      })
    })

    // 1. 先触发历史列表拉取（请求在途），再发送首问自动创建会话 conv-first。
    const staleLoad = chat.loadHistory()
    const outcome = await chat.send('第一条问题')
    expect(outcome).toEqual({ status: 'completed' })
    expect(chat.conversationId.value).toBe('conv-first')

    // 2. 下一次主动刷新前，首建之前发出的旧历史快照迟到返回，应被 historySequence 拦截丢弃。
    staleList.resolve({
      items: [
        { conversationId: 'conv-stale', title: '过期快照', updatedAt: '2026-12-16T08:00:00Z' },
      ],
      nextCursor: 'cursor-stale',
    })
    await staleLoad

    expect(chat.histories.value).toEqual([])
    expect(chat.nextCursor.value).toBeNull()
  })

  it('恢复中的点击不会提交新问答', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    let finish!: (value: { turns: [] }) => void
    api.read.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const chat = setup()
    const mounting = chat.bootstrap()
    await vi.waitFor(() => expect(chat.restoring.value).toBe(true))
    expect(await chat.send('new question')).toEqual({ status: 'ignored' })
    expect(api.submit).not.toHaveBeenCalled()
    finish({ turns: [] })
    await mounting
    expect(chat.restoring.value).toBe(false)
  })

  it('A 切到 B 再切回 A 时，第一次 A 的迟到回包不能覆盖新会话', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    const chat = setup()
    await chat.bootstrap()
    let finish!: (value: { turns: [] }) => void
    api.read.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const oldRead = chat.open('old')
    session.value = { ...session.value, username: 'bob' }
    await nextTick()
    session.value = { ...session.value, username: 'alice' }
    await nextTick()
    await chat.open('new')
    finish({ turns: [] })
    await oldRead
    expect(chat.conversationId.value).toBe('new')
  })
})

describe('聊天短时繁忙与取消（ATDD #2 & #3）', () => {
  it('退避加抖动恰好触达首字截止时间时立即结算，不再发送', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const chat = setup()
    await chat.bootstrap()
    const response = Promise.withResolvers<undefined>()
    api.submit.mockReturnValueOnce(response.promise)
    const sending = chat.send('繁忙')
    await vi.advanceTimersByTimeAsync(7_750)
    response.reject(new AgentChatError('繁忙', 429, 'CAPACITY_EXHAUSTED', 2_000))
    await vi.advanceTimersByTimeAsync(0)
    expect(chat.generating.value).toBe(false)
    expect(await sending).toEqual({ status: 'failed' })
    expect(chat.error.value).toBe('繁忙')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(api.submit).toHaveBeenCalledTimes(1)
  })

  it('等待 Retry-After 后用原请求号重试', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const chat = setup()
    await chat.bootstrap()
    api.submit
      .mockRejectedValueOnce(new AgentChatError('忙', 429, 'CAPACITY_EXHAUSTED', 2_000))
      .mockImplementationOnce(async (_conversation, input, receive) => {
        receive({
          kind: 'terminal',
          value: {
            requestId: input.requestId,
            executionId: '23',
            status: 'completed',
            text: '重试成功',
          },
        })
      })
    const sending = chat.send('问题')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(api.submit).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await sending
    expect(api.submit).toHaveBeenCalledTimes(2)
    expect(api.submit.mock.calls[1]?.[1]).toEqual(api.submit.mock.calls[0]?.[1])
    expect(chat.latest.value?.text).toBe('重试成功')
  })

  it.each(['', V2_BLANK_DELTA])('ATDD #2：取消等待后立即重发 %j', async (firstDelta) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const chat = setup()
    await chat.bootstrap()
    api.cancel.mockRejectedValueOnce(new TypeError('cancel network error'))
    let submitSignal: AbortSignal | undefined
    api.submit.mockImplementationOnce(async (_id, body, receive, signal) => {
      submitSignal = signal
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: '27', status: 'accepted' },
      })
      receive({ kind: 'progress', value: { kind: 'thinking', label: '正在思考问题' } })
      if (firstDelta) {
        receive({ kind: 'delta', value: { offset: 0, text: firstDelta } })
      }
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const firstSending = chat.send('第一问')
    await vi.advanceTimersByTimeAsync(10)
    expect(chat.canCancelWait.value).toBe(true)
    expect(chat.canStop.value).toBe(false)
    expect(chat.progress.value?.current).toEqual({ kind: 'thinking', label: '正在思考问题' })
    const cancelledRequestId = chat.latest.value!.requestId

    await chat.stop()
    await firstSending

    expect(submitSignal?.aborted).toBe(true)
    expect(chat.generating.value).toBe(false)
    expect(chat.progress.value).toBeUndefined()
    expect(chat.finishedProgress.get(chat.latest.value!)).toEqual([
      { kind: 'thinking', label: '正在思考问题' },
    ])
    expect(chat.canCancelWait.value).toBe(false)
    expect(chat.latest.value?.status).toBe('interrupted')
    expect(chat.latest.value?.text).toBe(firstDelta)
    expect(chat.error.value).toBe('')
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('12', cancelledRequestId)
    expect(api.stop).not.toHaveBeenCalled()
    expect(api.read).not.toHaveBeenCalled()

    // 取消后立刻重发新问题可正常完成，不会被旧轮次锁死。
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '28',
          status: 'completed',
          text: '新回答',
        },
      })
    })
    const secondOutcome = await chat.send('立刻重发的新问题')
    expect(secondOutcome).toEqual({ status: 'completed' })
    expect(chat.latest.value?.text).toBe('新回答')
  })

  it('ATDD #2：退避等待中点击取消立即中止退避并解锁，不进入恢复轮询', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const chat = setup()
    await chat.bootstrap()
    api.submit.mockRejectedValueOnce(new AgentChatError('忙', 429, 'CHAT_STREAM_BUSY', 2_000))
    const sending = chat.send('问题')
    await vi.advanceTimersByTimeAsync(10)
    expect(chat.canCancelWait.value).toBe(true)

    await chat.stop()
    await sending
    await vi.advanceTimersByTimeAsync(10_000)

    expect(api.submit).toHaveBeenCalledTimes(1)
    expect(api.cancel).toHaveBeenCalledTimes(1)
    expect(api.stop).not.toHaveBeenCalled()
    expect(api.read).not.toHaveBeenCalled()
    expect(chat.generating.value).toBe(false)
    expect(chat.latest.value?.status).toBe('interrupted')
  })

  it('ATDD #3：首字已出时点击取消立即停止追加、保留已展示正文与来源，不被后端重编号 sources 覆写导致脚注错位', async () => {
    let receiveRef!: Parameters<ChatApi['submit']>[2]
    let abortSignal!: AbortSignal
    let resolveSubmit!: () => void
    api.submit.mockImplementationOnce(async (_id, body, receive, signal) => {
      receiveRef = receive
      abortSignal = signal
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: '31', status: 'accepted' },
      })
      receive({
        kind: 'sources',
        value: { sources: ['first-doc', 'second-doc'] },
      })
      receive({ kind: 'delta', value: { offset: 0, text: '先看说明 [2]' } })
      await new Promise<void>((resolve) => {
        resolveSubmit = resolve
      })
    })
    // 后端停止终态会把正文重编号为 [1] 并裁剪 sources 为 1 条；前端不能单方面覆写 sources 破坏已显示的 [2]。
    api.stop.mockResolvedValueOnce({
      requestId: 'ignored',
      executionId: '31',
      status: 'interrupted',
      text: '先看说明 [1]',
      sources: ['second-doc'],
    })

    const chat = setup()
    await chat.bootstrap()
    const sending = chat.send('长回答测试')
    await vi.waitFor(() => expect(chat.canStop.value).toBe(true))

    const stopping = chat.stop()
    // 同步秒解锁且立刻忽略后续迟到 delta。
    expect(chat.generating.value).toBe(false)
    expect(abortSignal.aborted).toBe(true)
    receiveRef({ kind: 'delta', value: { offset: 8, text: '不应被追加' } })

    resolveSubmit()
    await Promise.all([stopping, sending])

    expect(api.stop).toHaveBeenCalledExactlyOnceWith('31')
    expect(api.cancel).not.toHaveBeenCalled()
    expect(chat.latest.value?.status).toBe('interrupted')
    expect(chat.latest.value?.text).toBe('先看说明 [2]')
    expect(chat.latest.value?.sources).toEqual(['first-doc', 'second-doc'])
    expect(chat.error.value).toBe('')
  })

  it('容量繁忙（CAPACITY_EXHAUSTED）重试耗尽时静默取消原 requestId 避免下一问 409', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const chat = setup()
    await chat.bootstrap()
    api.submit
      .mockRejectedValueOnce(new AgentChatError('当前并发繁忙', 429, 'CAPACITY_EXHAUSTED', 1_000))
      .mockRejectedValueOnce(new AgentChatError('当前并发繁忙', 429, 'CAPACITY_EXHAUSTED', 1_000))
      .mockRejectedValueOnce(new AgentChatError('当前并发繁忙', 429, 'CAPACITY_EXHAUSTED', 1_000))

    const sending = chat.send('繁忙测试')
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    const outcome = await sending

    expect(outcome).toEqual({ status: 'failed' })
    expect(api.submit).toHaveBeenCalledTimes(3)
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('12', chat.latest.value!.requestId)
    expect(chat.latest.value?.status).toBe('failed')
    expect(chat.latest.value?.errorMes).toBe('当前并发繁忙')
    expect(chat.error.value).toBe('当前并发繁忙')
  })

  it('CHAT_STREAM_BUSY 重试耗尽时不调用 cancel，避免误停仍在运行的执行', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValueOnce({
      turns: [{ ...oldTurn, text: '', status: 'accepted', executionId: '27' }],
    })
    api.resume
      .mockRejectedValueOnce(new AgentChatError('流连接繁忙', 429, 'CHAT_STREAM_BUSY', 1_000))
      .mockRejectedValueOnce(new AgentChatError('流连接繁忙', 429, 'CHAT_STREAM_BUSY', 1_000))
      .mockRejectedValueOnce(new AgentChatError('流连接繁忙', 429, 'CHAT_STREAM_BUSY', 1_000))

    const chat = setup()
    await chat.bootstrap()
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1_000)

    expect(api.resume).toHaveBeenCalledTimes(3)
    expect(api.cancel).not.toHaveBeenCalled()
    expect(chat.latest.value?.status).toBe('failed')
    expect(chat.latest.value?.errorMes).toBe('流连接繁忙')

    // 即使在提交阶段遇到 CHAT_STREAM_BUSY 耗尽，也不调用 cancel。
    api.submit
      .mockRejectedValueOnce(new AgentChatError('会话仍在生成中', 429, 'CHAT_STREAM_BUSY', 1_000))
      .mockRejectedValueOnce(new AgentChatError('会话仍在生成中', 429, 'CHAT_STREAM_BUSY', 1_000))
      .mockRejectedValueOnce(new AgentChatError('会话仍在生成中', 429, 'CHAT_STREAM_BUSY', 1_000))
    const sending = chat.send('继续提问')
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await sending).toEqual({ status: 'failed' })
    expect(api.cancel).not.toHaveBeenCalled()
  })

  it('SSE 失败终态将规范化后的 errorMes 同步写入气泡与错误提示', async () => {
    const chat = setup()
    await chat.bootstrap()
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '35',
          status: 'failed',
          text: '',
          errorMes: '模型上游暂时不可用',
        },
      })
    })

    const outcome = await chat.send('失败终态测试')
    expect(outcome).toEqual({ status: 'failed' })
    expect(chat.latest.value?.status).toBe('failed')
    expect(chat.latest.value?.errorMes).toBe('模型上游暂时不可用')
    expect(chat.error.value).toBe('模型上游暂时不可用')
  })

  it('ATDD #5：明确业务拒绝（400/422/429/403）同步写入 turn.errorMes 与 error，不撤回气泡', async () => {
    const chat = setup()
    await chat.bootstrap()
    for (const [status, message, code] of [
      [429, '今日额度用完', 'RATE_LIMITED'],
      [422, '问题内容不合规', 'VALIDATION_ERROR'],
      [403, '无权访问该会话', 'FORBIDDEN'],
      [400, '请求参数错误', 'BAD_REQUEST'],
    ] as const) {
      api.submit.mockRejectedValueOnce(new AgentChatError(message, status, code))
      const outcome = await chat.send(`问题-${status}`)
      expect(outcome).toEqual({ status: 'failed' })
      expect(chat.latest.value?.status).toBe('failed')
      expect(chat.latest.value?.errorMes).toBe(message)
      expect(chat.error.value).toBe(message)
      expect(chat.generating.value).toBe(false)
    }
    expect(api.submit).toHaveBeenCalledTimes(4)
  })
})

describe('方案 A（10s/20s）首字超时与首字后断流（ATDD #4 & #5）', () => {
  it('表情占两个 UTF-16 单元，正确偏移可追加，错位时只保留已对齐的正文', async () => {
    const chat = setup()
    await chat.bootstrap()
    api.submit.mockImplementationOnce(async (_id, _body, receive) => {
      receive({ kind: 'delta', value: { offset: 0, text: '😀' } })
      receive({ kind: 'delta', value: { offset: 2, text: '好' } })
      receive({ kind: 'delta', value: { offset: 2, text: '错位' } })
      receive({ kind: 'terminal', value: oldTurn })
    })
    expect(await chat.send('偏移校验')).toEqual({ status: 'interrupted' })
    expect(chat.latest.value).toMatchObject({
      text: '😀好',
      errorMes: ASSISTANT_STREAM_INTERRUPTED_MESSAGE,
    })
  })

  it('重复 thinking 只记一次，首字期限仍为本轮起点后 20 秒', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const chat = setup()
    await chat.bootstrap()
    const stage = { kind: 'thinking', label: '正在思考问题' } as const
    api.submit.mockImplementationOnce(async (_id, _body, receive, signal) => {
      receive({ kind: 'progress', value: stage })
      await new Promise<void>((_, reject) => {
        setTimeout(() => receive({ kind: 'progress', value: stage }), 8_000)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const sending = chat.send('重复进度')
    await vi.advanceTimersByTimeAsync(19_999)
    expect(chat.progress.value?.stages).toEqual([stage])
    expect(chat.generating.value).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(await sending).toEqual({ status: 'rolled_back', reason: 'timeout' })
    expect(chat.turns.value).toEqual([])
  })

  it('门禁 1（ATDD #4）：无 thinking/tool 进度且无可见正文，10s 干净超时中止、撤回气泡并提示超时', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const chat = setup()
    await chat.bootstrap()
    let submitSignal: AbortSignal | undefined
    api.submit.mockImplementationOnce(async (_id, _body, _receive, signal) => {
      submitSignal = signal
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const sending = chat.send('超时问题')
    await vi.advanceTimersByTimeAsync(FIRST_TOKEN_TIMEOUT_MS - 1)
    expect(chat.generating.value).toBe(true)
    expect(chat.turns.value).toHaveLength(1)
    const requestId = chat.turns.value[0]!.requestId

    await vi.advanceTimersByTimeAsync(1)
    const outcome = await sending

    expect(outcome).toEqual({ status: 'rolled_back', reason: 'timeout' })
    expect(submitSignal?.aborted).toBe(true)
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('12', requestId)
    expect(api.read).not.toHaveBeenCalled()
    expect(chat.turns.value).toEqual([])
    expect(chat.progress.value).toBeUndefined()
    expect(chat.error.value).toBe(ASSISTANT_TIMEOUT_ERROR_MESSAGE)
    expect(chat.generating.value).toBe(false)
  })

  it('门禁 1：仅收到 queued 进度时不放宽至 20s，仍在 10s 干净触发快失败超时', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const chat = setup()
    await chat.bootstrap()
    let submitSignal: AbortSignal | undefined
    api.submit.mockImplementationOnce(async (_id, body, receive, signal) => {
      submitSignal = signal
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: '51', status: 'accepted' },
      })
      receive({
        kind: 'snapshot',
        value: {
          requestId: body.requestId,
          executionId: '51',
          status: 'accepted',
          text: '',
          sources: [],
          publicProgress: { kind: 'queued', label: '正在排队等待' },
        },
      })
      receive({ kind: 'progress', value: { kind: 'queued', label: '正在排队等待' } })
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const sending = chat.send('排队卡死')
    await vi.advanceTimersByTimeAsync(FIRST_TOKEN_TIMEOUT_MS - 1)
    expect(chat.generating.value).toBe(true)
    expect(chat.progress.value?.current).toEqual({ kind: 'queued', label: '正在排队等待' })

    await vi.advanceTimersByTimeAsync(1)
    const outcome = await sending

    expect(outcome).toEqual({ status: 'rolled_back', reason: 'timeout' })
    expect(submitSignal?.aborted).toBe(true)
    expect(api.cancel).toHaveBeenCalledTimes(1)
    expect(chat.turns.value).toEqual([])
    expect(chat.progress.value).toBeUndefined()
    expect(chat.error.value).toBe(ASSISTANT_TIMEOUT_ERROR_MESSAGE)
    expect(chat.generating.value).toBe(false)
  })

  it('门禁 2：10s 内收到 thinking 或 tool 进度后 10s 不误超时，10s–20s 收到首字正文后正常流式完成', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const chat = setup()
    await chat.bootstrap()

    for (const stage of [
      { kind: 'thinking', label: '正在思考问题' } as const,
      { kind: 'tool', label: '正在检索站内文章' } as const,
    ]) {
      let receiveRef!: Parameters<ChatApi['submit']>[2]
      let finishStream!: () => void
      let requestId = ''
      api.submit.mockImplementationOnce(async (_id, body, receive, signal) => {
        requestId = body.requestId
        receiveRef = receive
        receive({
          kind: 'accepted',
          value: { requestId: body.requestId, executionId: '52', status: 'accepted' },
        })
        await new Promise<void>((resolve, reject) => {
          finishStream = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      })

      const sending = chat.send(`慢首字-${stage.kind}`)
      // 第 4s 收到 thinking / tool 公开进度 -> 放宽至 20s 总上限。
      await vi.advanceTimersByTimeAsync(4_000)
      receiveRef({ kind: 'progress', value: stage })
      const firstDelta = V2_BLANK_DELTA
      receiveRef({ kind: 'delta', value: { offset: 0, text: firstDelta } })
      expect(chat.progress.value?.current).toEqual(stage)
      expect(chat.progress.value?.outputStarted).toBe(false)

      // 跨过 10s 门槛不误超时。
      await vi.advanceTimersByTimeAsync(7_000)
      expect(chat.generating.value).toBe(true)
      expect(chat.progress.value?.current).toEqual(stage)

      // 第 15s 收到首字可见正文 -> 清除超时计时器并自动折叠摘要。
      await vi.advanceTimersByTimeAsync(4_000)
      receiveRef({ kind: 'delta', value: { offset: firstDelta.length, text: '首段回答' } })
      expect(chat.progress.value?.outputStarted).toBe(true)
      expect(chat.progress.value?.current).toBeNull()
      expect(chat.canStop.value).toBe(true)
      expect(chat.canCancelWait.value).toBe(false)

      // 首字已出后即使跨过 20s 也不会超时，正常完成终态。
      await vi.advanceTimersByTimeAsync(10_000)
      receiveRef({
        kind: 'terminal',
        value: {
          requestId,
          executionId: '52',
          status: 'completed',
          text: firstDelta + '首段回答……完成',
          sources: [],
        },
      })
      finishStream()
      const outcome = await sending
      expect(outcome).toEqual({ status: 'completed' })
      expect(chat.latest.value?.text).toBe(firstDelta + '首段回答……完成')
      expect(chat.progress.value).toBeUndefined()
      expect(chat.finishedProgress.get(chat.latest.value!)).toEqual([stage])
      expect(chat.error.value).toBe('')
    }
  })

  it.each(['   \n', V2_BLANK_DELTA])(
    '门禁 2：空白首块持续等待至 20s 并超时 %j',
    async (firstDelta) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      const chat = setup()
      await chat.bootstrap()
      let receiveRef!: Parameters<ChatApi['submit']>[2]
      let submitSignal: AbortSignal | undefined
      api.submit.mockImplementationOnce(async (_id, body, receive, signal) => {
        receiveRef = receive
        submitSignal = signal
        receive({
          kind: 'accepted',
          value: { requestId: body.requestId, executionId: '53', status: 'accepted' },
        })
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      })

      const sending = chat.send('20s 硬上限测试')
      const requestId = chat.turns.value[0]!.requestId

      // 第 4s 收到 thinking -> 总上限放宽至第 20s。
      await vi.advanceTimersByTimeAsync(4_000)
      receiveRef({ kind: 'progress', value: { kind: 'thinking', label: '正在思考问题' } })

      // 第 12s 又收到 tool（以及仅空白的 delta）-> 不得把总上限无限续期到 32s，也不视空白为可见正文。
      await vi.advanceTimersByTimeAsync(8_000)
      receiveRef({ kind: 'progress', value: { kind: 'tool', label: '正在检索站内文章' } })
      receiveRef({ kind: 'delta', value: { offset: 0, text: firstDelta } })
      expect(chat.generating.value).toBe(true)
      expect(chat.progress.value?.current).toEqual({ kind: 'tool', label: '正在检索站内文章' })
      expect(chat.progress.value?.outputStarted).toBe(false)
      expect(chat.canCancelWait.value).toBe(true)
      expect(chat.canStop.value).toBe(false)

      // 第 19_999ms 仍在等待；第 20_000ms 严格触发硬上限终止。
      await vi.advanceTimersByTimeAsync(FIRST_TOKEN_EXTENDED_TIMEOUT_MS - 12_000 - 1)
      expect(chat.generating.value).toBe(true)
      expect(submitSignal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      const outcome = await sending

      expect(outcome).toEqual({ status: 'rolled_back', reason: 'timeout' })
      expect(submitSignal?.aborted).toBe(true)
      expect(api.cancel).toHaveBeenCalledExactlyOnceWith('12', requestId)
      expect(chat.turns.value).toEqual([])
      expect(chat.progress.value).toBeUndefined()
      expect(chat.error.value).toBe(ASSISTANT_TIMEOUT_ERROR_MESSAGE)
      expect(chat.generating.value).toBe(false)
    },
  )

  it.each(['', V2_BLANK_DELTA])('ATDD #4：等待时断流撤回气泡并取消 %j', async (firstDelta) => {
    const chat = setup()
    await chat.bootstrap()
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      if (firstDelta) {
        receive({
          kind: 'accepted',
          value: { requestId: body.requestId, executionId: '54', status: 'accepted' },
        })
        receive({ kind: 'delta', value: { offset: 0, text: firstDelta } })
      }
      throw new TypeError('Failed to fetch')
    })

    const outcome = await chat.send('断网问题')
    expect(outcome).toEqual({ status: 'rolled_back', reason: 'network' })
    expect(api.cancel).toHaveBeenCalledTimes(1)
    expect(api.readTurn).toHaveBeenCalledTimes(firstDelta ? 1 : 0)
    expect(api.read).not.toHaveBeenCalled()
    expect(chat.turns.value).toEqual([])
    expect(chat.error.value).toBe(ASSISTANT_NETWORK_ERROR_MESSAGE)
    expect(chat.generating.value).toBe(false)
  })

  it('ATDD #5：首字已出后断流保留半段正文并提示中断，不撤回气泡且不启动恢复轮询', async () => {
    expect(isActiveTurnStatus('pending')).toBe(true)
    expect(isActiveTurnStatus('accepted')).toBe(true)
    expect(isActiveTurnStatus('running')).toBe(true)
    expect(isActiveTurnStatus('completed')).toBe(false)
    expect(isActiveTurnStatus('interrupted')).toBe(false)
    expect(isActiveTurnStatus('failed')).toBe(false)

    const chat = setup()
    await chat.bootstrap()
    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'snapshot',
        value: {
          requestId: body.requestId,
          executionId: '33',
          status: 'running',
          text: '部分回答 [1]',
          sources: ['arch-guide'],
        },
      })
      throw new AgentChatError('连接中断', 0)
    })

    const outcome = await chat.send('断流验证')
    expect(outcome).toEqual({ status: 'interrupted' })
    expect(chat.progress.value).toBeUndefined()
    expect(chat.generating.value).toBe(false)
    expect(chat.latest.value?.status).toBe('interrupted')
    expect(chat.latest.value?.text).toBe('部分回答 [1]')
    expect(chat.latest.value?.errorMes).toBe(ASSISTANT_STREAM_INTERRUPTED_MESSAGE)
    expect(chat.error.value).toBe(ASSISTANT_STREAM_INTERRUPTED_MESSAGE)
    expect(api.read).not.toHaveBeenCalled()
    expect(api.cancel).not.toHaveBeenCalled()
  })
})

describe('回答来源状态流转', () => {
  it('流式快照、终态与历史旧记录均保持 sources 一致且缺省兜底空数组', async () => {
    values.set(ANONYMOUS_CONVERSATION_KEY, '12')
    api.read.mockResolvedValueOnce({
      turns: [
        {
          requestId: 'legacy-1',
          executionId: '10',
          question: '历史旧问题',
          text: '历史无 sources 字段',
          status: 'completed',
        },
        {
          requestId: 'hist-2',
          executionId: '11',
          question: '带来源历史问题',
          text: '参考架构设计 [1]。',
          sources: ['arch-guide'],
          status: 'completed',
        },
      ],
    })
    const chat = setup()
    await chat.bootstrap()

    expect(chat.turns.value[0]?.sources).toEqual([])
    expect(chat.turns.value[1]?.sources).toEqual(['arch-guide'])

    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'snapshot',
        value: {
          requestId: body.requestId,
          executionId: '30',
          status: 'running',
          text: '正在回答 [1]',
          sources: ['arch-guide'],
        },
      })
      expect(chat.latest.value?.sources).toEqual(['arch-guide'])
      receive({
        kind: 'delta',
        value: { offset: '正在回答 [1]'.length, text: ' 和 [2]。' },
      })
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '30',
          status: 'completed',
          text: '正在回答 [1] 和 [2]。',
          sources: ['arch-guide', 'rag-notes'],
        },
      })
    })
    await chat.send('新问题')
    expect(chat.latest.value?.sources).toEqual(['arch-guide', 'rag-notes'])
  })

  it('在 delta 之前消费 SSE sources 事件即时更新来源，并忽略终态后的迟到 sources', async () => {
    const chat = setup()
    await chat.bootstrap()

    api.submit.mockImplementationOnce(async (_id, body, receive) => {
      receive({
        kind: 'snapshot',
        value: {
          requestId: body.requestId,
          executionId: '32',
          status: 'running',
          text: '',
          sources: [],
        },
      })
      expect(chat.latest.value?.sources).toEqual([])
      receive({
        kind: 'sources',
        value: { sources: ['postgresql-notes'] },
      })
      expect(chat.latest.value?.sources).toEqual(['postgresql-notes'])
      receive({
        kind: 'delta',
        value: { offset: 0, text: '项目使用 PostgreSQL[1]。' },
      })
      expect(chat.latest.value?.text).toBe('项目使用 PostgreSQL[1]。')
      expect(chat.latest.value?.sources).toEqual(['postgresql-notes'])
      receive({
        kind: 'terminal',
        value: {
          requestId: body.requestId,
          executionId: '32',
          status: 'completed',
          text: '项目使用 PostgreSQL[1]。',
          sources: ['postgresql-notes'],
        },
      })
      receive({
        kind: 'sources',
        value: { sources: ['late-ignored'] },
      })
    })

    await chat.send('数据库')
    expect(chat.latest.value?.sources).toEqual(['postgresql-notes'])
  })
})

describe('全局单实例与跨公开页连续性', () => {
  it('同一 NuxtApp 内多处调用返回同一单例，跨页卸载首页 CTA 不中断在途流式回复', async () => {
    let finishStream!: () => void
    let receiveRef!: Parameters<ChatApi['submit']>[2]
    let signalRef!: AbortSignal
    api.submit.mockImplementationOnce(async (_id, body, receive, signal) => {
      receiveRef = receive
      signalRef = signal
      receive({
        kind: 'accepted',
        value: { requestId: body.requestId, executionId: '41', status: 'accepted' },
      })
      receive({ kind: 'delta', value: { offset: 0, text: '正在跨页输出' } })
      await new Promise<void>((resolve) => {
        finishStream = resolve
      })
    })

    // 模拟首页组件作用域先调用 useSiteAssistant()，随后 app.vue 全局宿主挂载。
    const homeScope = effectScope()
    const fromHome = homeScope.run(() => useSiteAssistant())!
    const fromGlobalHost = setup()
    expect(fromHome).toBe(fromGlobalHost)

    await fromGlobalHost.bootstrap()
    await fromGlobalHost.bootstrap()
    expect(api.status).toHaveBeenCalledTimes(1)

    const sending = fromHome.send('跨页不中断')
    await vi.waitFor(() => expect(fromGlobalHost.latest.value?.text).toBe('正在跨页输出'))

    // 模拟点击引用链接跳转到 /blog/[slug]：首页组件卸载，但全局实例不断流。
    homeScope.stop()
    expect(signalRef.aborted).toBe(false)
    receiveRef({ kind: 'delta', value: { offset: 6, text: '……完成' } })
    receiveRef({
      kind: 'terminal',
      value: {
        requestId: fromGlobalHost.latest.value!.requestId,
        executionId: '41',
        status: 'completed',
        text: '正在跨页输出……完成',
      },
    })
    finishStream()
    await sending

    expect(fromGlobalHost.latest.value?.status).toBe('completed')
    expect(fromGlobalHost.latest.value?.text).toBe('正在跨页输出……完成')
  })

  it('同一登录身份在应用重新挂载后仍恢复刚才选中的会话而非重置回历史第一条', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValue({
      items: [
        { conversationId: 'conv-latest', title: '最新会话', updatedAt: '2026-12-02T10:00:00Z' },
        { conversationId: 'conv-older', title: '更早会话', updatedAt: '2026-12-01T10:00:00Z' },
      ],
      nextCursor: null,
    })
    api.read.mockImplementation(async (id) => ({
      turns: [{ ...oldTurn, requestId: `req-${id}`, text: `来自 ${id}` }],
    }))

    const firstSession = setup()
    await firstSession.bootstrap()
    expect(firstSession.conversationId.value).toBe('conv-latest')
    await firstSession.open('conv-older')
    expect(firstSession.conversationId.value).toBe('conv-older')

    firstSession.dispose()
    api.list.mockClear()
    api.read.mockClear()

    const reloadedSession = setup(true)
    await reloadedSession.bootstrap()
    expect(reloadedSession.conversationId.value).toBe('conv-older')
    expect(reloadedSession.turns.value[0]?.text).toBe('来自 conv-older')
    expect(api.read).toHaveBeenCalledWith('conv-older')
    expect(api.list).not.toHaveBeenCalled()
  })

  it('新建会话跨页保留；若已记忆会话失效(404)则清理并回退到最新历史会话', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValue({
      items: [{ conversationId: 'conv-1', title: '旧会话', updatedAt: '2026-12-01T10:00:00Z' }],
      nextCursor: null,
    })
    api.create.mockResolvedValueOnce({ conversationId: 'conv-fresh' })
    api.read.mockResolvedValue({ turns: [] })

    const firstSession = setup()
    await firstSession.bootstrap()
    await firstSession.newConversation()
    expect(firstSession.conversationId.value).toBe('conv-fresh')

    firstSession.dispose()
    api.read.mockRejectedValueOnce(new AgentChatError('Not found', 404))
    api.read.mockResolvedValueOnce({ turns: [oldTurn] })

    const nextSession = setup(true)
    await nextSession.bootstrap()
    expect(nextSession.conversationId.value).toBe('conv-1')
    expect(nextSession.turns.value).toEqual([oldTurn])
  })

  it('登出或切换账号时清理已记忆的会话 ID，不跨身份串用', async () => {
    session.value = { loggedIn: true, username: 'alice', csrfToken: 'csrf' }
    api.list.mockResolvedValueOnce({
      items: [{ conversationId: 'alice-conv', title: 'Alice', updatedAt: '2026-12-02T10:00:00Z' }],
      nextCursor: null,
    })
    api.read.mockResolvedValue({ turns: [oldTurn] })

    const chat = setup()
    await chat.bootstrap()
    expect(chat.conversationId.value).toBe('alice-conv')

    api.list.mockResolvedValueOnce({
      items: [{ conversationId: 'bob-conv', title: 'Bob', updatedAt: '2026-12-02T10:00:00Z' }],
      nextCursor: null,
    })
    session.value = { loggedIn: true, username: 'bob', csrfToken: 'csrf' }
    await vi.waitFor(() => expect(chat.conversationId.value).toBe('bob-conv'))

    chat.dispose()
    session.value = { loggedIn: false, username: '', csrfToken: 'csrf' }
    api.read.mockClear()

    const guestSession = setup(true)
    await guestSession.bootstrap()
    expect(guestSession.conversationId.value).toBeUndefined()
    expect(api.read).not.toHaveBeenCalled()
  })
})

describe('HomeAssistant 交互回归（ATDD #1 & #4 回填 & 单实例挂载）', () => {
  function mountHomeAssistantScript(sendMock: ReturnType<typeof vi.fn>) {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    const generating = ref(false)
    const accountKey = ref('account:alice')
    const welcomePlayed = ref(false)
    const feedbackError = vi.fn()
    const dialogStub = {
      open: false,
      showModal() {
        this.open = true
      },
      close() {
        this.open = false
      },
    }
    const FakeElement = function FakeElement() {}

    const inputStub = {
      focus: vi.fn(),
      scrollHeight: 32,
      style: { height: '', overflowY: '' },
    }

    const vm = runInNewContext(
      compiled +
        ';({ submit, manage, draft, quote, actionError, close, inviting, onWelcomeAnimationStart, onInputKeydown, syncInputHeight, isInputComposing });',
      {
        computed,
        ref,
        shallowRef: (value: unknown) => ({ value }),
        watch,
        nextTick,
        defineAsyncComponent: vi.fn(),
        defineProps: () => ({ name: '阿霾' }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        useState: () => ref(false),
        useNuxtApp: () => ({ payload: {}, static: {} }),
        useFeedback: () => ({ error: feedbackError, info: vi.fn(), success: vi.fn() }),
        useTemplateRef: (name: string) => {
          if (name === 'drawer') {
            return { value: dialogStub }
          }
          if (name === 'input') {
            return { value: inputStub }
          }
          return { value: { focus: vi.fn(), scrollTo: vi.fn(), close: vi.fn() } }
        },
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        requestAnimationFrame: vi.fn(),
        cancelAnimationFrame: vi.fn(),
        matchMedia: () => ({ matches: false }),
        window: {
          innerWidth: 1280,
          innerHeight: 800,
          getSelection: () => null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        document: {
          activeElement: null,
          body: { style: { overflow: '' } },
          documentElement: { clientWidth: 1280, clientHeight: 800 },
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        HTMLElement: FakeElement,
        Element: FakeElement,
        Node: FakeElement,
        useAssistantCitations: () => ({ titles: ref({}), ensureTitles: vi.fn() }),
        useSiteAssistant: () => ({
          enabled: ref(true),
          welcomePlayed,
          turns: ref([]),
          generating,
          progress: ref(undefined),
          finishedProgress: new WeakMap(),
          restoring: ref(false),
          latest: ref(undefined),
          error: ref(''),
          canStop: ref(false),
          canCancelWait: ref(false),
          histories: ref([]),
          conversationId: ref(undefined),
          nextCursor: ref(null),
          loggedIn: ref(false),
          accountKey,
          bootstrap: vi.fn().mockResolvedValue(undefined),
          loadStatus: vi.fn().mockResolvedValue(undefined),
          closeHistory: vi.fn(),
          loadOlderTurns: vi.fn(),
          conversationTitle: ref(undefined),
          olderCursor: ref(null),
          loadingOlder: ref(false),
          sendWhenReady: sendMock,
          stop: vi.fn(),
          clearing: ref(false),
          canClearContent: ref(false),
          clearContent: vi.fn(),
          newConversation: vi.fn(),
          open: vi.fn(),
          loadHistory: vi.fn(),
          registerDrawerHost: () => () => undefined,
        }),
        ASSISTANT_NETWORK_ERROR_MESSAGE,
        ASSISTANT_TIMEOUT_ERROR_MESSAGE,
        isActiveTurnStatus,
        BLOG_PUBLIC_CACHE_PREFIX: 'blog:PUBLIC:',
        createCitationTitleMap: assistantCitationsModule.createCitationTitleMap,
        hasVisibleBody: assistantCitationsModule.hasVisibleBody,
        ...assistantHistoryModule,
        ASSISTANT_QUESTION_LIMIT: assistantQuestionModule.ASSISTANT_QUESTION_LIMIT,
        ASSISTANT_QUOTE_LIMIT: assistantQuestionModule.ASSISTANT_QUOTE_LIMIT,
        prepareAssistantQuote: assistantQuestionModule.prepareAssistantQuote,
        computeSelectionToolsPosition: assistantSelectionModule.computeSelectionToolsPosition,
        DEFAULT_SELECTION_TOOLS_SIZE: assistantSelectionModule.DEFAULT_SELECTION_TOOLS_SIZE,
        isEligibleSelectionRange: assistantSelectionModule.isEligibleSelectionRange,
        resolveSelectionSource: assistantSelectionModule.resolveSelectionSource,
        resolveSelectionViewport: assistantSelectionModule.resolveSelectionViewport,
      },
    )

    return { vm, generating, accountKey, welcomePlayed, feedbackError, inputStub }
  }

  function mountHomeAskScript(accountKey: Ref<string>, initiallyReady = true) {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAsk.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText
    const enabled = ref(initiallyReady)
    const statusLoaded = ref(initiallyReady)
    const displayReady = ref(initiallyReady)
    const submitFromEntry = vi.fn()
    const form = runInNewContext(
      compiled +
        ';({ homeQuestion, submitHomeQuestion, askSuggestion, lead, isOffline, canAsk, submitLocked, assistant });',
      {
        computed,
        ref,
        watch,
        ASSISTANT_QUESTION_LIMIT: assistantQuestionModule.ASSISTANT_QUESTION_LIMIT,
        useAuthState: () => ({ displayReady }),
        useSiteAssistant: () => ({
          enabled,
          statusLoaded,
          offlineText: ref('向导暂不可用，请浏览站内栏目'),
          generating: ref(false),
          restoring: ref(false),
          clearing: ref(false),
          accountKey,
          submitFromEntry,
          dismissInvitation: vi.fn(),
        }),
      },
    )
    return { ...form, enabled, statusLoaded, displayReady, submitFromEntry }
  }

  async function renderFirstPaint(
    file: string,
    bindings: Record<string, unknown>,
    beforeTeleport = false,
  ) {
    const vue = await import('vue')
    const descriptor = parse(
      readFileSync(new URL('../../../app/components/' + file, import.meta.url), 'utf8'),
    ).descriptor
    const template = descriptor.template!.content
    const { code, errors } = compileTemplate({
      source: beforeTeleport ? template.split('<Teleport')[0]! : template,
      filename: file,
      id: 'home-first-paint',
      compilerOptions: { mode: 'function' },
    })
    expect(errors).toEqual([])
    const app = vue.createSSRApp({
      render: new Function('Vue', code)(vue),
      setup: () => bindings,
    })
    app.component('UButton', (_props, { attrs, slots }) =>
      vue.h('button', attrs, slots.default?.()),
    )
    app.component('UIcon', () => vue.h('span'))
    app.component('UAvatar', () => vue.h('span'))
    app.component('UDropdownMenu', (_props, { slots }) => slots.default?.())
    app.component('NuxtLink', (props: { to: string }, { slots }) =>
      vue.h('a', { href: props.to }, slots.default?.()),
    )
    return renderToString(app)
  }

  it('账户首帧显示中性文案，待确认的浮动入口可见且禁用', async () => {
    const account = await renderFirstPaint('account/AccountMenu.vue', {
      showAccountIdentity: false,
      isLoggedIn: true,
      displayName: '敏感账号',
      ACCOUNT_MENU_MESSAGES,
    })
    expect(account).toContain('账户</button>')
    expect(account).toContain('disabled')
    expect(account).not.toContain('敏感账号')

    const launcher = await renderFirstPaint(
      'site/HomeAssistant.vue',
      {
        enabled: false,
        showPendingLauncher: true,
        statusLoaded: false,
        canLaunch: false,
        inviting: true,
        drawerOpen: false,
        open: vi.fn(),
        onWelcomeAnimationStart: vi.fn(),
      },
      true,
    )
    expect(launcher).toMatch(/<button[^>]*disabled[^>]*>/)
    expect(launcher).toContain('问问 AI')
    expect(launcher).not.toContain('is-inviting')
  })

  it('首页在开关和身份确认前保留输入且不提交，确认后才发送', async () => {
    const accountKey = ref('anonymous')
    const homeAsk = mountHomeAskScript(accountKey, false)
    homeAsk.homeQuestion.value = '首帧先写的问题'
    homeAsk.submitHomeQuestion()
    homeAsk.askSuggestion('做过哪些项目？')
    expect(homeAsk.submitFromEntry).not.toHaveBeenCalled()

    homeAsk.statusLoaded.value = true
    homeAsk.enabled.value = true
    homeAsk.submitHomeQuestion()
    expect(homeAsk.submitFromEntry).not.toHaveBeenCalled()
    accountKey.value = 'account:alice'
    homeAsk.displayReady.value = true
    await nextTick()
    expect(homeAsk.homeQuestion.value).toBe('首帧先写的问题')
    homeAsk.submitHomeQuestion()
    expect(homeAsk.submitFromEntry).toHaveBeenCalledExactlyOnceWith('首帧先写的问题')
  })

  it('向导关闭时显示站内浏览链接并保留已输入的问题', async () => {
    const homeAsk = mountHomeAskScript(ref('anonymous'), false)
    homeAsk.homeQuestion.value = '待发送问题'
    homeAsk.statusLoaded.value = true
    expect(homeAsk.lead.value).toBe('向导暂不可用，请浏览站内栏目')
    homeAsk.submitHomeQuestion()
    homeAsk.askSuggestion('推荐一篇文章')
    expect(homeAsk.submitFromEntry).not.toHaveBeenCalled()
    expect(homeAsk.homeQuestion.value).toBe('待发送问题')
    const html = await renderFirstPaint('site/HomeAsk.vue', {
      ...homeAsk,
      ASSISTANT_QUESTION_LIMIT: assistantQuestionModule.ASSISTANT_QUESTION_LIMIT,
    })
    expect(html).toContain('href="/projects"')
    expect(html).toContain('href="/blog"')
  })

  it('ATDD #1 & #4：发送即清空输入框、等待期允许预写且锁提交；回退时仅空框回填，有新草稿绝不覆盖', async () => {
    let resolveFirst!: (outcome: { status: 'rolled_back'; reason: 'timeout' }) => void
    const sendMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )
    const { vm, generating } = mountHomeAssistantScript(sendMock)

    // 1. 发送瞬间立即清空 draft；等待期间可预写且重复提交被拦截。
    vm.draft.value = '第一句问题'
    generating.value = false
    const pendingFirst = vm.submit(vm.draft.value, 'draft')
    expect(vm.draft.value).toBe('')
    generating.value = true
    vm.draft.value = '我正在预写下一句'
    await vm.submit(vm.draft.value, 'draft')
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(vm.draft.value).toBe('我正在预写下一句')

    // 2. 第一句超时回退，但输入框已有预写草稿 -> 保留新草稿绝不覆盖。
    generating.value = false
    resolveFirst({ status: 'rolled_back', reason: 'timeout' })
    await pendingFirst
    expect(vm.draft.value).toBe('我正在预写下一句')

    // 3. 再次发送且等待期未输入新内容 -> 回退时自动将原问题回填到空输入框。
    sendMock.mockResolvedValueOnce({ status: 'rolled_back', reason: 'network' })
    vm.draft.value = '需要回填的问题'
    await vm.submit(vm.draft.value, 'draft')
    expect(vm.draft.value).toBe('需要回填的问题')

    // 4. 明确业务拒绝（failed）不回填输入框。
    sendMock.mockResolvedValueOnce({ status: 'failed' })
    vm.draft.value = '会触发业务拒绝的问题'
    await vm.submit(vm.draft.value, 'draft')
    expect(vm.draft.value).toBe('')
  })

  it('原地登出或切换账号时清空草稿/引用并丢弃旧账号 manage 迟到报错，欢迎动画在 animationstart 时才标记已播', async () => {
    const sendMock = vi.fn().mockResolvedValue({ status: 'completed' })
    const { vm, accountKey, welcomePlayed } = mountHomeAssistantScript(sendMock)
    const homeAsk = mountHomeAskScript(accountKey)

    // 仅挂载但尚未实际开播动画前不写入 welcomePlayed；仅当 launch-welcome 动画触发 animationstart 时才写入。
    expect(vm.inviting.value).toBe(true)
    expect(welcomePlayed.value).toBe(false)
    vm.onWelcomeAnimationStart({ animationName: 'other-anim' })
    expect(welcomePlayed.value).toBe(false)
    vm.onWelcomeAnimationStart({ animationName: 'launch-welcome' })
    expect(welcomePlayed.value).toBe(true)

    vm.draft.value = 'alice 还没发出的私密草稿'
    vm.quote.value = prepareAssistantQuote('alice 选中的段落')
    homeAsk.homeQuestion.value = 'alice 首页草稿'

    let rejectOldAction!: (reason?: unknown) => void
    const pendingManage = vm.manage(
      () =>
        new Promise((_resolve, reject) => {
          rejectOldAction = reject
        }),
    )

    accountKey.value = 'anonymous'
    await nextTick()

    expect(vm.draft.value).toBe('')
    expect(vm.quote.value).toBeUndefined()
    expect(homeAsk.homeQuestion.value).toBe('')

    // 旧账号发起的 manage 异步操作在切账号后失败，不得把错误写回新账号抽屉。
    rejectOldAction(new Error('alice 旧请求失败'))
    await pendingManage
    expect(vm.actionError.value).toBe('')
  })

  it('AI 侧边栏输入框支持动态高度增长/封顶滚动/清空收缩，并正确处理 IME 组合输入与 Shift+Enter 换行', async () => {
    const sendMock = vi.fn().mockResolvedValue({ status: 'completed' })
    const { vm, inputStub } = mountHomeAssistantScript(sendMock)

    // 1. 回退高度同步：随 scrollHeight 增长，超过 144px 封顶并开启内部滚动，清空后收缩复位。
    inputStub.scrollHeight = 84
    vm.draft.value = '第一行\n第二行\n第三行'
    await nextTick()
    expect(inputStub.style.height).toBe('84px')
    expect(inputStub.style.overflowY).toBe('hidden')

    inputStub.scrollHeight = 240
    vm.draft.value = '很长的多行提问\n'.repeat(10)
    await nextTick()
    expect(inputStub.style.height).toBe('144px')
    expect(inputStub.style.overflowY).toBe('auto')

    inputStub.scrollHeight = 32
    vm.draft.value = ''
    await nextTick()
    expect(inputStub.style.height).toBe('32px')
    expect(inputStub.style.overflowY).toBe('hidden')

    // 2. Shift+Enter 换行不发送；IME 组合态（isComposing / compositionstart / keyCode 229）按 Enter 不误发送。
    vm.draft.value = '正在输入中文'
    const shiftPrevent = vi.fn()
    vm.onInputKeydown({
      key: 'Enter',
      shiftKey: true,
      isComposing: false,
      keyCode: 13,
      preventDefault: shiftPrevent,
    })
    expect(shiftPrevent).not.toHaveBeenCalled()
    expect(sendMock).not.toHaveBeenCalled()

    const imePrevent = vi.fn()
    vm.onInputKeydown({
      key: 'Enter',
      shiftKey: false,
      isComposing: true,
      keyCode: 229,
      preventDefault: imePrevent,
    })
    expect(imePrevent).not.toHaveBeenCalled()
    expect(sendMock).not.toHaveBeenCalled()

    vm.isInputComposing.value = true
    vm.onInputKeydown({
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: imePrevent,
    })
    expect(sendMock).not.toHaveBeenCalled()
    vm.isInputComposing.value = false

    // 3. 普通 Enter 阻止默认换行并发送，发送后自动清空草稿。
    const enterPrevent = vi.fn()
    vm.onInputKeydown({
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: enterPrevent,
    })
    expect(enterPrevent).toHaveBeenCalledOnce()
    expect(sendMock).toHaveBeenCalledOnce()
    expect(vm.draft.value).toBe('')
  })

  it('助手模板移除旧恢复按钮与输入框禁用，且全局收敛到 app.vue', () => {
    const assistantSource = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    expect(assistantSource).toContain('停止生成')
    expect(assistantSource).toContain('取消等待')
    expect(assistantSource).toContain('你中止了本次回答')
    expect(assistantSource).toContain('<textarea')
    expect(assistantSource).toContain('field-sizing: content;')
    expect(assistantSource).toContain(':maxlength="ASSISTANT_QUESTION_LIMIT"')
    expect(assistantSource).not.toContain('重新确认状态')
    expect(assistantSource).not.toContain('canRetryRecovery')
    expect(assistantSource).not.toContain('recoverable')
    expect(assistantSource).not.toContain('draftRevision')

    const appSource = readFileSync(new URL('../../../app/app.vue', import.meta.url), 'utf8')
    expect(appSource).toContain('<SiteHomeAssistant')
    expect(appSource).toContain("!route.path.startsWith('/admin')")
    expect(appSource).toContain('SEO_SITE_NAME')

    const homeSource = readFileSync(
      new URL('../../../app/pages/index.vue', import.meta.url),
      'utf8',
    )
    expect(homeSource).toContain('<SiteHomeAsk />')
    expect(homeSource).not.toContain('<SiteHomeAssistant')

    for (const pagePath of [
      '../../../app/pages/blog/index.vue',
      '../../../app/pages/blog/[slug].vue',
      '../../../app/pages/projects.vue',
    ]) {
      const pageSource = readFileSync(new URL(pagePath, import.meta.url), 'utf8')
      expect(pageSource).not.toContain('<SiteHomeAssistant')
    }
  })

  it('进度文案在同一网格单元内交叉淡入淡出', () => {
    const source = readFileSync(
      new URL('../../../app/components/site/AssistantReplyProgress.vue', import.meta.url),
      'utf8',
    )
    expect(source).toContain('<Transition name="reply-progress-swap" type="transition">')
    expect(source).not.toContain('mode="out-in"')
    expect(source).toMatch(/\.reply-progress-live-text\s*\{\s*display: inline-grid/)
    expect(source).toMatch(/\.reply-progress-label\s*\{\s*grid-area: 1 \/ 1/)
    expect(source).toContain('transition: opacity 120ms ease;')
    expect(source).toContain('@media (prefers-reduced-motion: reduce)')
    expect(source).toContain('@media (forced-colors: active)')
  })

  it('AssistantReplyProgress 单行状态条、自动折叠摘要与终态无死转圈行为校验', () => {
    const source = readFileSync(
      new URL('../../../app/components/site/AssistantReplyProgress.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    function evaluateProgressProps(initialProps: {
      activeProgress?: {
        requestId: string
        current: { kind: 'queued' | 'thinking' | 'tool'; label: string } | null
        stages: { kind: 'queued' | 'thinking' | 'tool'; label: string }[]
        outputStarted: boolean
      }
      finishedStages?: { kind: 'queued' | 'thinking' | 'tool'; label: string }[]
      status: 'pending' | 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted'
    }) {
      const reactiveProps = ref(initialProps)
      return runInNewContext(
        compiled + ';({ isLive, liveStage, stages, summaryText, summaryIcon, summarySteps });',
        {
          computed,
          isActiveTurnStatus,
          defineProps: () =>
            new Proxy(
              {},
              {
                get: (_target, prop) => reactiveProps.value[prop as keyof typeof initialProps],
              },
            ),
        },
      )
    }

    // 1. 首字前：展示单行动态状态条。
    const live = evaluateProgressProps({
      status: 'running',
      activeProgress: {
        requestId: 'r1',
        current: { kind: 'tool', label: '正在检索站内文章' },
        stages: [
          { kind: 'thinking', label: '正在思考问题' },
          { kind: 'tool', label: '正在检索站内文章' },
        ],
        outputStarted: false,
      },
    })
    expect(live.isLive.value).toBe(true)
    expect(live.liveStage.value).toEqual({ kind: 'tool', label: '正在检索站内文章' })

    // 2. 首字到达后：自动折叠为紧凑摘要（无动态加载态）。
    const collapsedStreaming = evaluateProgressProps({
      status: 'running',
      activeProgress: {
        requestId: 'r1',
        current: null,
        stages: [
          { kind: 'thinking', label: '正在思考问题' },
          { kind: 'tool', label: '正在检索站内文章' },
        ],
        outputStarted: true,
      },
    })
    expect(collapsedStreaming.isLive.value).toBe(false)
    expect(collapsedStreaming.summaryText.value).toBe('已思考并检索站内文章')
    expect(collapsedStreaming.summaryIcon.value).toBe('i-lucide-check')
    expect(collapsedStreaming.summarySteps.value).toEqual([
      { kind: 'thinking', label: '思考问题' },
      { kind: 'tool', label: '检索站内文章' },
    ])

    // 3. 停止生成 / 失败终态：无动态加载态，显示紧凑终止摘要与对应语义图标。
    const stopped = evaluateProgressProps({
      status: 'interrupted',
      finishedStages: [{ kind: 'thinking', label: '正在思考问题' }],
    })
    expect(stopped.isLive.value).toBe(false)
    expect(stopped.summaryText.value).toBe('已停止 · 思考')
    expect(stopped.summaryIcon.value).toBe('i-lucide-minus')

    const failed = evaluateProgressProps({
      status: 'failed',
      finishedStages: [{ kind: 'tool', label: '正在检索站内文章' }],
    })
    expect(failed.isLive.value).toBe(false)
    expect(failed.summaryText.value).toBe('未完成 · 站内检索')
    expect(failed.summaryIcon.value).toBe('i-lucide-circle-alert')

    // 4. 无进度事件（直答）：既非动态也不渲染摘要占位。
    const direct = evaluateProgressProps({
      status: 'completed',
    })
    expect(direct.isLive.value).toBe(false)
    expect(direct.stages.value).toEqual([])
    expect(direct.summaryText.value).toBe('')

    // 5. 模板不强制展开 details，且样式尊重 prefers-reduced-motion。
    expect(source).not.toContain(':open=')
    expect(source).toContain('prefers-reduced-motion: reduce')
    expect(source).toContain('prefers-reduced-motion: no-preference')
  })

  it('保留可读的无框进度状态及系统动效和配色降级', () => {
    const source = readFileSync(
      new URL('../../../app/components/site/AssistantReplyProgress.vue', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/<progress\b/)
    expect(source).toContain('role="status" aria-live="polite" aria-atomic="true"')
    expect(source).toContain('class="reply-progress-live reply-progress-row"')
    expect(source).toContain('<summary class="reply-progress-row">')
    expect(source).toContain('background-color: var(--site-accent)')
    expect(source).toContain('reply-progress-shimmer')
    expect(source).toMatch(/prefers-reduced-motion: reduce[\s\S]*?animation: none/)
    expect(source).toMatch(/forced-colors: active[\s\S]*?background-color: CanvasText/)
    expect(source).toMatch(/forced-colors: active[\s\S]*?color: CanvasText/)
  })
})
