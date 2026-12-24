import { useNuxtApp, useState, type NuxtApp } from '#app'
import { computed, effectScope, reactive, ref, watch, type EffectScope } from 'vue'
import {
  AGENT_ERROR_CODE,
  AGENT_HTTP_STATUS,
  AgentChatError,
  createAgentChatApi,
  isActiveTurnStatus,
  isAgentConversationUnavailable,
  isDefiniteAgentRejection,
  isOfflineFallbackCode,
} from '../api/agentChat'
import type {
  AgentDailyQuota,
  ChatProgressKind,
  ChatPublicProgress,
  ChatSnapshot,
  ConversationSummary,
  SavedTurn,
  SubmitTurnRequest,
} from '../api/agentChat'
import { hasVisibleBody } from '../utils/site/assistantCitations'
import {
  ASSISTANT_QUESTION_LIMIT,
  ASSISTANT_QUOTE_LIMIT,
  formatAssistantQuestion,
  normalizeAssistantQuoteSource,
  type AssistantQuoteSource,
} from '../utils/site/assistantQuestion'
import { useAuthState } from './useAuthState'
import {
  rememberAnonymousClaimAccount,
  rememberAnonymousConversation,
  restoreAnonymousClaimAccount,
  restoreAnonymousConversation,
} from '../utils/site/assistantStorage'
import { resolveCurrentConversationTitle } from '../utils/site/assistantHistory'

export { isActiveTurnStatus }

/** 当前活动轮次的内存态公开进度；不写入本地持久化或数据库。 */
export interface ActiveTurnProgress {
  requestId: string
  /** 首字可见正文前的当前活跃阶段；首字到达后置为 null 并自动折叠为摘要。 */
  current: ChatPublicProgress | null
  /** 本轮已到达的阶段列表（按 kind 去重保序），供首字后或终态折叠摘要使用。 */
  stages: ChatPublicProgress[]
  /** 是否已收到首个可见正文片段。 */
  outputStarted: boolean
}

/** 首字可见正文前的第一道快速超时门槛（10s）：无 thinking/tool 进度且无正文时快失败。 */
export const FIRST_TOKEN_TIMEOUT_MS = 10_000
/** 10s 内收到 thinking/tool 进度后，等待首字可见正文的绝对总硬上限（20s，从本轮开始计时）。 */
export const FIRST_TOKEN_EXTENDED_TIMEOUT_MS = 20_000
/** 首字未出阶段超时的统一友好恢复提示文案。 */
export const ASSISTANT_TIMEOUT_ERROR_MESSAGE = '等待回答超时，请稍后重试。'
/** 首字未出阶段网络异常的统一轻量提示文案。 */
export const ASSISTANT_NETWORK_ERROR_MESSAGE = '网络异常，请稍后再试'
/** 首字已出后断流的统一中断提示文案。 */
export const ASSISTANT_STREAM_INTERRUPTED_MESSAGE = '回答连接已中断，已输出内容保留。'
export const DEFAULT_ASSISTANT_OFFLINE_TEXT = 'AI 向导暂时离线，你可以先看看这些站内入口。'
const RECEIPT_LOOKUP_TIMEOUT_MS = 3_000

function extendsFirstTokenTimeout(kind: ChatProgressKind): boolean {
  return kind === 'thinking' || kind === 'tool'
}

/** 单次发送的结果；rolled_back 表示首字未出前因超时或网络异常撤回了临时气泡。 */
export type SendTurnOutcome =
  | { status: 'completed' | 'interrupted' | 'failed' | 'ignored' }
  | { status: 'rolled_back'; reason: 'timeout' | 'network' }

/** 发送新问答时附带的独立摘录上下文（quote 独立上限 200 字，不挤占 question 300 字额度）。 */
export interface SendTurnOptions {
  quote?: string
  source?: AssistantQuoteSource
}

/** 由全局唯一抽屉宿主注册的界面入口，供首页 CTA 等外部入口触发。 */
export interface AssistantDrawerHost {
  open: () => void
  submit: (question: string) => Promise<void>
  dismissInvitation: () => void
}

interface RememberedAccountConversation {
  accountKey: string
  conversationId: string
}

interface ActiveRun {
  controller: AbortController
  turn: SavedTurn
  submitBody?: SubmitTurnRequest
  conversation: string | undefined
  fromSend: boolean
  cancelledByUser: boolean
  timedOut: boolean
  startedAt: number
  timeoutExtended: boolean
  firstTokenTimer: ReturnType<typeof setTimeout> | undefined
  firstTokenDeadline: number
}

const ACCOUNT_CONVERSATION_STATE_KEY = 'site-assistant:account-conversation'
const WELCOME_PLAYED_STATE_KEY = 'site-assistant:welcome-played'

/** 仅对可重试繁忙错误（429）在最多 2 次且不超出首字截止时间的范围内做带抖动退避等待。 */
function waitForRetry(runState: ActiveRun, failure: unknown, retries: number): Promise<void> {
  const { signal } = runState.controller
  if (
    !(failure instanceof AgentChatError) ||
    !failure.retryableBusy ||
    retries >= 2 ||
    signal.aborted
  ) {
    throw failure
  }
  const delayMs = (failure.retryAfterMs ?? 2_000) + Math.random() * 500
  if (performance.now() + delayMs >= runState.firstTokenDeadline) {
    throw failure
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function createSiteAssistantSession(scope: EffectScope, onDispose: () => void) {
  const auth = useAuthState()
  const api = createAgentChatApi(() => auth.state.value.csrfToken || '')
  const enabled = ref(false)
  const statusLoaded = ref(false)
  const dailyQuota = ref<AgentDailyQuota>()
  const offlineText = ref(DEFAULT_ASSISTANT_OFFLINE_TEXT)
  const turns = ref<SavedTurn[]>([])
  const generating = ref(false)
  const progress = ref<ActiveTurnProgress>()
  // 阶段摘要仅属于当前展示中的轮次内存态，不作为会话内容持久化。
  const finishedProgress = reactive(new WeakMap<SavedTurn, ChatPublicProgress[]>())
  const error = ref('')
  const restoring = ref(false)
  const opening = ref(false)
  const clearing = ref(false)
  const conversationId = ref<string>()
  const conversationTitle = ref<string>()
  const olderCursor = ref<string | null>(null)
  const loadingOlder = ref(false)
  const blocksOlderRead = computed(
    () => loadingOlder.value || restoring.value || opening.value || clearing.value,
  )
  const rememberedAccountConversation = useState<RememberedAccountConversation | null>(
    ACCOUNT_CONVERSATION_STATE_KEY,
    () => null,
  )
  const welcomePlayed = useState<boolean>(WELCOME_PLAYED_STATE_KEY, () => false)
  const histories = ref<ConversationSummary[]>([])
  const nextCursor = ref<string | null>(null)
  const loggedIn = computed(() => auth.state.value.loggedIn)
  const key = computed(() =>
    loggedIn.value ? `account:${auth.state.value.username}` : 'anonymous',
  )
  const activeTurn = computed(() =>
    generating.value ? turns.value.find((turn) => isActiveTurnStatus(turn.status)) : undefined,
  )
  const canStop = computed(() => Boolean(activeTurn.value && hasVisibleBody(activeTurn.value.text)))
  const canCancelWait = computed(() =>
    Boolean(activeTurn.value && !hasVisibleBody(activeTurn.value.text)),
  )
  const writingConversation = computed(() => generating.value || clearing.value)
  const conversationBusy = computed(
    () => writingConversation.value || restoring.value || opening.value,
  )

  const canClearContent = computed(
    () =>
      Boolean(conversationId.value) &&
      turns.value.length > 0 &&
      !conversationBusy.value &&
      !turns.value.some((turn) => isActiveTurnStatus(turn.status)),
  )

  let activeRun: ActiveRun | undefined
  let drawerHost: AssistantDrawerHost | undefined
  let quotaRequest = 0
  let statusPromise: Promise<void> | undefined
  let restorePromise: Promise<void> | undefined
  let claimPromise: Promise<string | null> | undefined
  let pendingClaimAccount: string | undefined
  let historyRequested = false
  let historyRestored = false
  let olderRead: AbortController | undefined
  let pendingInitialHistory: { owner: number; promise: Promise<void> } | undefined
  let generation = 0
  let openSequence = 0
  let historySequence = 0

  function remember() {
    if (loggedIn.value) {
      rememberedAccountConversation.value = conversationId.value
        ? { accountKey: key.value, conversationId: conversationId.value }
        : null
    } else {
      rememberAnonymousConversation(conversationId.value)
    }
  }

  function normalizeTurn(turn: SavedTurn): SavedTurn {
    return {
      ...turn,
      sources: turn.sources ?? [],
    }
  }

  function cancelOlderRead() {
    olderRead?.abort()
    olderRead = undefined
    loadingOlder.value = false
  }

  function apply(turn: SavedTurn, snapshot: ChatSnapshot) {
    turn.executionId = snapshot.executionId
    turn.status = snapshot.status
    turn.text = snapshot.text
    turn.sources = snapshot.sources ?? []
    turn.publicProgress = snapshot.publicProgress
    turn.errorCode = snapshot.errorCode
    turn.responseKind = snapshot.responseKind
    if (snapshot.errorMes !== undefined) {
      turn.errorMes = snapshot.errorMes
    }
    remember()
  }

  function finishProgress(turn: SavedTurn) {
    const current = progress.value
    if (current?.requestId !== turn.requestId) {
      return
    }
    if (current.stages.length) {
      finishedProgress.set(turn, [...current.stages])
    }
    progress.value = undefined
  }

  function clearFirstTokenTimer(runState: ActiveRun) {
    if (runState.firstTokenTimer !== undefined) {
      clearTimeout(runState.firstTokenTimer)
      runState.firstTokenTimer = undefined
    }
  }

  // 启动或重置首字超时定时器；到期时标记 timedOut 并 abort，交由 runTurn 区分超时回滚与用户主动停止。
  function scheduleFirstTokenTimer(runState: ActiveRun, delayMs: number, deadline: number) {
    clearFirstTokenTimer(runState)
    runState.firstTokenDeadline = deadline
    runState.firstTokenTimer = setTimeout(() => {
      runState.firstTokenTimer = undefined
      if (
        activeRun !== runState ||
        runState.cancelledByUser ||
        hasVisibleBody(runState.turn.text)
      ) {
        return
      }
      runState.timedOut = true
      runState.controller.abort()
    }, delayMs)
  }

  function startFirstTokenTimer(runState: ActiveRun) {
    const now = performance.now()
    runState.startedAt = now
    const alreadyExtended = Boolean(
      runState.turn.publicProgress && extendsFirstTokenTimeout(runState.turn.publicProgress.kind),
    )
    runState.timeoutExtended = alreadyExtended
    const budgetMs = alreadyExtended ? FIRST_TOKEN_EXTENDED_TIMEOUT_MS : FIRST_TOKEN_TIMEOUT_MS
    scheduleFirstTokenTimer(runState, budgetMs, now + budgetMs)
  }

  /**
   * 方案 A 第二道门槛：10s 内收到 thinking/tool 进度后，将本轮等待首字可见正文的
   * 绝对硬上限平滑放宽至 20s（从本轮开始计时，不因后续进度事件无限续期）。
   */
  function extendFirstTokenTimer(runState: ActiveRun) {
    if (
      runState.timeoutExtended ||
      runState.timedOut ||
      runState.cancelledByUser ||
      hasVisibleBody(runState.turn.text)
    ) {
      return
    }
    const now = performance.now()
    if (now - runState.startedAt >= FIRST_TOKEN_TIMEOUT_MS) {
      return
    }
    const extendedDeadline = runState.startedAt + FIRST_TOKEN_EXTENDED_TIMEOUT_MS
    const remainingMs = Math.max(0, extendedDeadline - now)
    runState.timeoutExtended = true
    scheduleFirstTokenTimer(runState, remainingMs, extendedDeadline)
  }

  function abortActiveRun() {
    if (!activeRun) {
      return
    }
    const current = activeRun
    activeRun = undefined
    current.cancelledByUser = true
    clearFirstTokenTimer(current)
    current.controller.abort()
  }

  function silentCancelTurn(conversation: string | undefined, requestId: string) {
    if (!conversation) {
      return
    }
    const identity = key.value
    void api
      .cancel(conversation, requestId)
      .catch(() => undefined)
      .then(() => {
        if (scope.active && identity === key.value) {
          void refreshDailyQuota()
        }
      })
  }

  function forgetAccountConversation(id: string | undefined) {
    if (rememberedAccountConversation.value?.conversationId === id) {
      rememberedAccountConversation.value = null
    }
  }

  function failTurn(turn: SavedTurn, failure: AgentChatError) {
    error.value = isOfflineFallbackCode(failure.errorCode) ? '' : failure.message
    turn.status = 'failed'
    turn.errorMes = failure.message
    turn.errorCode = failure.errorCode
    finishProgress(turn)
    if (failure.status === AGENT_HTTP_STATUS.NOT_FOUND) {
      if (!loggedIn.value) {
        conversationId.value = undefined
        rememberAnonymousConversation()
      } else {
        forgetAccountConversation(conversationId.value)
      }
    }
  }

  async function streamWithRetry(
    runState: ActiveRun,
    conversation: string,
    receive: Parameters<typeof api.resume>[1],
  ) {
    const { turn, controller } = runState
    for (let retries = 0; ; retries++) {
      try {
        // 前一次提交可能已收到收据，重试时按最新执行编号决定续订还是原样重发。
        if (turn.executionId) {
          await api.resume(turn.executionId, receive, controller.signal)
        } else {
          await api.submit(
            conversation,
            runState.submitBody ?? { requestId: turn.requestId, question: turn.question },
            receive,
            controller.signal,
          )
        }
        return
      } catch (failure) {
        await waitForRetry(runState, failure, retries)
      }
    }
  }

  function beginProgress(runState: ActiveRun) {
    const { turn } = runState
    const alreadyHasVisibleText = hasVisibleBody(turn.text)
    progress.value = {
      requestId: turn.requestId,
      current: alreadyHasVisibleText ? null : (turn.publicProgress ?? null),
      stages: turn.publicProgress ? [turn.publicProgress] : [],
      outputStarted: alreadyHasVisibleText,
    }
    generating.value = true
    error.value = ''
    if (!alreadyHasVisibleText) {
      startFirstTokenTimer(runState)
    }
  }

  // 执行单轮问答流式生命周期：维护首字计时器、异步所有权校验、事件回填与四类收尾路径。
  async function runTurn(runState: ActiveRun, owner: number): Promise<SendTurnOutcome> {
    const { turn, controller: runController } = runState
    // 异步所有权判断：仅当代际一致、仍为当前活动轮次且未被用户主动取消时才允许回写状态。
    // 超时也会触发 abort，但仍需由本轮结算回滚；只有接收 SSE 事件时额外检查 signal.aborted。
    const ownsRun = () =>
      owner === generation && activeRun === runState && !runState.cancelledByUser
    beginProgress(runState)

    function recordStage(stage: ChatPublicProgress, origin: 'snapshot' | 'progress') {
      const state = progress.value
      if (!state || state.requestId !== turn.requestId) {
        return
      }
      if (state.outputStarted && origin !== 'snapshot') {
        return
      }
      if (!state.stages.some((item) => item.kind === stage.kind)) {
        state.stages.push(stage)
      }
      if (!state.outputStarted) {
        state.current = stage
        if (extendsFirstTokenTimeout(stage.kind)) {
          extendFirstTokenTimer(runState)
        }
      }
    }

    function markOutputStarted() {
      clearFirstTokenTimer(runState)
      const state = progress.value
      if (state && state.requestId === turn.requestId) {
        state.outputStarted = true
        state.current = null
      }
    }

    function applySnapshot(snapshot: ChatSnapshot) {
      apply(turn, snapshot)
      if (receivedTerminal || !isActiveTurnStatus(turn.status)) {
        clearFirstTokenTimer(runState)
        finishProgress(turn)
      } else {
        if (snapshot.publicProgress) {
          recordStage(snapshot.publicProgress, 'snapshot')
        }
        if (hasVisibleBody(turn.text)) {
          markOutputStarted()
        }
      }
    }

    let receivedReceipt = false
    let receivedTerminal = false
    const receive: Parameters<typeof api.resume>[1] = (event) => { // pr-gate: allow-complexity SSE 事件共用停止屏障、收据和终态标志，集中核对协议顺序。
      if (receivedTerminal || !ownsRun() || runController.signal.aborted) {
        return
      }
      switch (event.kind) {
        case 'accepted':
          // 受理收据确认轮次已登记，长回答期间也应显示扣减后的额度。
          void refreshDailyQuota()
          receivedReceipt = true
          turn.executionId = event.value.executionId
          // 收据可以带终态名称，但正文和失败原因由后续快照与 terminal 提供。
          turn.status = isActiveTurnStatus(event.value.status) ? event.value.status : 'accepted'
          remember()
          break
        case 'progress':
          if (isActiveTurnStatus(turn.status)) {
            recordStage(event.value, 'progress')
          }
          break
        case 'sources':
          if (isActiveTurnStatus(turn.status)) {
            turn.sources = event.value.sources
          }
          break
        case 'snapshot':
        case 'terminal':
          receivedTerminal = event.kind === 'terminal'
          applySnapshot(event.value)
          break
        case 'delta':
          if (!isActiveTurnStatus(turn.status)) {
            break
          }
          // 偏移量断层说明流丢帧或重排，立即中断并交由断流/查证路径处理。
          if (turn.text.length !== event.value.offset) {
            throw new AgentChatError('回答连接已中断。', 0)
          }
          turn.text += event.value.text
          if (hasVisibleBody(turn.text)) {
            markOutputStarted()
          }
          break
      }
    }

    function shouldRestoreReceipt() {
      return receivedReceipt && !receivedTerminal && !runState.timedOut
    }

    let failureCause: unknown
    try {
      // 尚未建立会话时先创建会话并立即落本地记忆，再以该会话编号发起流式提交。
      if (!runState.conversation) {
        const created = await api.create(runController.signal)
        if (!ownsRun()) {
          return { status: 'interrupted' }
        }
        conversationId.value = created.conversationId
        runState.conversation = created.conversationId
        // 作废首建会话前仍在途的历史列表请求，防止旧响应在下次刷新前通过序号校验并回写缺少新会话的快照。
        historySequence++
        pendingInitialHistory = undefined
        remember()
      }
      await streamWithRetry(runState, runState.conversation, receive)
    } catch (failure) {
      failureCause = failure
    } finally {
      clearFirstTokenTimer(runState)
    }

    // 若等待期间身份切换或被用户主动停止，直接放弃结算，避免旧流污染新会话。
    if (!ownsRun()) {
      return { status: 'interrupted' }
    }

    // 已收到服务端收据但流提前闭合（非首字超时）：单次查证已落库终态，避免把已完成的回答误判为断流。
    if (shouldRestoreReceipt()) {
      await restoreAfterReceipt(runState, owner)
    }
    if (!ownsRun()) {
      return { status: 'interrupted' }
    }
    activeRun = undefined
    generating.value = false
    // 结算时重新读取额度，覆盖终态、限额拒绝及未收到收据的断流。
    void refreshDailyQuota()

    return settleTurn(runState, failureCause)
  }

  function settleTurn(runState: ActiveRun, failureCause: unknown): SendTurnOutcome {
    const { turn } = runState
    // 1. 服务端已返回明确终态（completed / interrupted / failed）。
    if (!isActiveTurnStatus(turn.status)) {
      return terminalOutcome(turn)
    }

    // 2. 明确业务拒绝或确认离线：保留气泡和服务端提示，无须回填输入框。
    // 仅在提交阶段未绑定执行编号且容量耗尽（CAPACITY_EXHAUSTED）落败时静默取消原请求号，
    // 避免误停 CHAT_STREAM_BUSY 对应的仍在运行执行。
    if (!runState.timedOut && isDefiniteAgentRejection(failureCause)) {
      return rejectTurn(runState, failureCause)
    }
    // 3. 首字已出后断流：保留已生成正文并提示中断，不撤回气泡、不覆盖输入框、不进入恢复轮询。
    if (hasVisibleBody(turn.text)) {
      turn.status = 'interrupted'
      turn.errorMes = ASSISTANT_STREAM_INTERRUPTED_MESSAGE
      error.value = ASSISTANT_STREAM_INTERRUPTED_MESSAGE
      finishProgress(turn)
      return { status: 'interrupted' }
    }

    return interruptBeforeOutput(runState)
  }

  function terminalOutcome(turn: SavedTurn): SendTurnOutcome {
    finishProgress(turn)
    if (turn.status === 'failed' && turn.errorMes && !isOfflineFallbackCode(turn.errorCode)) {
      error.value = turn.errorMes
    }
    if (turn.status === 'completed') {
      return { status: 'completed' }
    }
    return { status: turn.status === 'interrupted' ? 'interrupted' : 'failed' }
  }

  function rejectTurn(runState: ActiveRun, failureCause: AgentChatError): SendTurnOutcome {
    const { turn } = runState
    if (
      runState.fromSend &&
      !turn.executionId &&
      !hasVisibleBody(turn.text) &&
      failureCause.code === AGENT_ERROR_CODE.CAPACITY_EXHAUSTED
    ) {
      silentCancelTurn(runState.conversation, turn.requestId)
    }
    failTurn(turn, failureCause)
    return { status: 'failed' }
  }

  function interruptBeforeOutput(runState: ActiveRun): SendTurnOutcome {
    const { turn, controller: runController } = runState
    // 4. 首字未出阶段超时或网络异常：中止请求、后台静默取消、撤回临时气泡并解锁提交。
    runController.abort()
    silentCancelTurn(runState.conversation, turn.requestId)
    const failureMessage = runState.timedOut
      ? ASSISTANT_TIMEOUT_ERROR_MESSAGE
      : ASSISTANT_NETWORK_ERROR_MESSAGE
    if (runState.fromSend) {
      progress.value = undefined
      const index = turns.value.indexOf(turn)
      if (index !== -1) {
        turns.value.splice(index, 1)
      }
      error.value = failureMessage
      return { status: 'rolled_back', reason: runState.timedOut ? 'timeout' : 'network' }
    }

    // 打开已有会话时续接失败（非本轮新发送），保留历史轮次并标为中断。
    turn.status = 'interrupted'
    turn.errorMes = failureMessage
    error.value = failureMessage
    finishProgress(turn)
    return { status: 'interrupted' }
  }

  /** 收据后断流时按原请求号查一次已保存终态，避免将收据视为空回答。 */
  async function restoreAfterReceipt(runState: ActiveRun, owner: number) {
    if (!runState.conversation) {
      return
    }
    const signal = AbortSignal.any([
      runState.controller.signal,
      AbortSignal.timeout(RECEIPT_LOOKUP_TIMEOUT_MS),
    ])
    try {
      const saved = await api.readTurn(runState.conversation, runState.turn.requestId, signal)
      if (!isActiveTurnStatus(saved.status) && owner === generation && activeRun === runState) {
        apply(runState.turn, saved)
      }
    } catch {
      // 单次查证失败后仍由原有断流路径释放界面。
    }
  }

  function resumeOpenedTurn(target: string, owner: number) {
    const current = turns.value.find((turn) => isActiveTurnStatus(turn.status))
    if (!current) {
      return
    }
    if (!current.executionId) {
      // 未绑定执行编号的历史待确认轮次不启动轮询，用户可以重新发送。
      current.status = 'interrupted'
      current.errorMes = current.errorMes || '上次回答未完成，请重新发送。'
      return
    }
    const runState: ActiveRun = {
      controller: new AbortController(),
      turn: current,
      conversation: target,
      fromSend: false,
      cancelledByUser: false,
      timedOut: false,
      startedAt: 0,
      timeoutExtended: false,
      firstTokenTimer: undefined,
      firstTokenDeadline: 0,
    }
    activeRun = runState
    void runTurn(runState, owner)
  }

  // 打开指定会话并恢复历史记录；用 generation 与 openSequence 拦截并发切换导致的旧响应回写。
  async function open(id?: string) {
    if (writingConversation.value) {
      return
    }
    const target = id ?? restoreAnonymousConversation()
    if (!target) {
      return
    }
    const owner = generation
    cancelOlderRead()
    const sequence = ++openSequence
    const ownsOpen = () => owner === generation && sequence === openSequence
    opening.value = true
    try {
      const result = await api.read(target)
      if (!ownsOpen()) {
        return
      }
      applyOpenedConversation(target, owner, result)
    } catch (failure) {
      if (ownsOpen()) {
        throw failure
      }
    } finally {
      if (ownsOpen()) {
        opening.value = false
      }
    }
  }

  function applyOpenedConversation(
    target: string,
    owner: number,
    result: Awaited<ReturnType<typeof api.read>>,
  ) {
    error.value = ''
    conversationId.value = target
    turns.value = result.turns.map(normalizeTurn)
    conversationTitle.value = firstPageTitle(result.turns, result.title)
    olderCursor.value = result.olderCursor ?? null
    remember()
    resumeOpenedTurn(target, owner)
  }

  function firstPageTitle(page: SavedTurn[], title?: string) {
    return (
      title?.trim() ||
      (page.length ? resolveCurrentConversationTitle([], undefined, page) : undefined)
    )
  }

  function prependOlderTurns(
    result: Awaited<ReturnType<typeof api.read>>,
    beforePrepend: () => void,
  ) {
    const displayed = new Set(turns.value.map((turn) => turn.requestId))
    const older = result.turns.filter((turn) => {
      if (displayed.has(turn.requestId)) {
        return false
      }
      displayed.add(turn.requestId)
      return true
    })
    beforePrepend()
    turns.value = [...older.map(normalizeTurn), ...turns.value]
    olderCursor.value =
      result.olderCursor === olderCursor.value ? null : (result.olderCursor ?? null)
  }

  async function loadOlderTurns(beforePrepend: () => void) {
    const id = conversationId.value
    const cursor = olderCursor.value
    if (!id || !cursor || blocksOlderRead.value) {
      return
    }
    // 只允许当前会话的一次向上加载；切换、清空或换账号会取消该请求。
    const request = new AbortController()
    olderRead = request
    loadingOlder.value = true
    try {
      const result = await api.read(id, request.signal, cursor)
      if (olderRead === request) {
        prependOlderTurns(result, beforePrepend)
      }
    } catch (failure) {
      if (olderRead === request) {
        throw failure
      }
    } finally {
      if (olderRead === request) {
        olderRead = undefined
        loadingOlder.value = false
      }
    }
  }

  async function loadHistory(more = false) {
    if (!loggedIn.value) {
      return
    }
    const owner = generation
    // 同代际首屏历史请求去重：初始化恢复期间打开侧栏或菜单直接复用在途请求，
    // 避免并发双发导致先返回的初始化请求被序号丢弃而跳过最近会话自动恢复。
    if (!more && pendingInitialHistory?.owner === owner) {
      return pendingInitialHistory.promise
    }
    const sequence = ++historySequence
    const task = (async () => {
      const page = await api.list(more ? (nextCursor.value ?? undefined) : undefined)
      if (owner !== generation || sequence !== historySequence) {
        return
      }
      histories.value = more ? [...histories.value, ...page.items] : page.items
      nextCursor.value = page.nextCursor
    })()
    if (!more) {
      const tracked = { owner, promise: task }
      pendingInitialHistory = tracked
      try {
        await task
      } finally {
        if (pendingInitialHistory === tracked) {
          pendingInitialHistory = undefined
        }
      }
      return
    }
    await task
  }

  function sendWhenReady(text: string, options?: SendTurnOptions): Promise<SendTurnOutcome> {
    if (!historyRequested || historyRestored) {
      return send(text, options)
    }
    // 快捷入口与面板首次恢复共享一个请求；换账号后不能把旧身份的提问发给新会话。
    const owner = generation
    return bootstrap().then(() =>
      owner === generation && historyRestored ? send(text, options) : { status: 'ignored' },
    )
  }

  function buildSubmission(question: string, quoteText: string, options?: SendTurnOptions) {
    // 2. 组装独立摘录字段、展示用提问文本与本轮幂等请求体（quote 不挤占 question 额度）。
    const source = quoteText ? normalizeAssistantQuoteSource(options?.source) : undefined
    const requestId = crypto.randomUUID()
    const displayQuestion = quoteText
      ? formatAssistantQuestion(question, quoteText, source)
      : question
    const submitBody: SubmitTurnRequest = {
      requestId,
      question,
      ...(quoteText ? { quote: quoteText } : {}),
      ...(source ? { source } : {}),
    }
    return { submitBody, displayQuestion }
  }

  async function send(text: string, options?: SendTurnOptions): Promise<SendTurnOutcome> {
    // 1. 统一换行符并拦截忙态、空问题或超出提问/摘录字数上限的输入，避免并发提交。
    if (conversationBusy.value) {
      return { status: 'ignored' }
    }
    const question = text.replace(/\r\n?/g, '\n').trim()
    const quoteText = options?.quote ? options.quote.replace(/\r\n?/g, '\n').trim() : ''
    if (
      !question ||
      question.length > ASSISTANT_QUESTION_LIMIT ||
      quoteText.length > ASSISTANT_QUOTE_LIMIT
    ) {
      return { status: 'ignored' }
    }
    const { displayQuestion, submitBody } = buildSubmission(question, quoteText, options)
    const { requestId } = submitBody

    // 3. 先落本地 pending 临时气泡，绑定当前代际与独立 AbortController 后交由 runTurn 消费流。
    turns.value.push({
      requestId,
      executionId: null,
      question: displayQuestion,
      text: '',
      sources: [],
      status: 'pending',
    })
    const turn = turns.value.at(-1)!
    const owner = generation
    const runState: ActiveRun = {
      controller: new AbortController(),
      turn,
      submitBody,
      conversation: conversationId.value,
      fromSend: true,
      cancelledByUser: false,
      timedOut: false,
      startedAt: 0,
      timeoutExtended: false,
      firstTokenTimer: undefined,
      firstTokenDeadline: 0,
    }
    activeRun = runState
    return runTurn(runState, owner)
  }

  /**
   * 立即中止当前等待或流式生成并解锁提交：
   * - 首字正文未出现：标为中止并后台静默调用按 requestId 取消接口；
   * - 首字正文已出现：立刻停止追加并原样保留已展示正文与来源，仅通知服务端停止，
   *   禁止单方面覆写重编号后的 sources 造成当前正文脚注错位。
   */
  async function stop() {
    const runState = activeRun
    const turn = runState
      ? runState.turn
      : turns.value.find((item) => isActiveTurnStatus(item.status))
    if (!turn) {
      return
    }
    const hasText = hasVisibleBody(turn.text)
    const conversation = runState?.conversation ?? conversationId.value
    interruptLocally(turn, runState)

    if (!hasText || !turn.executionId) {
      silentCancelTurn(conversation, turn.requestId)
      return
    }
    try {
      await api.stop(turn.executionId)
    } catch {
      // 前端已立刻停止追加并解锁提交，停止通知失败不阻塞或干扰后续提问。
    } finally {
      void refreshDailyQuota()
    }
  }

  function interruptLocally(turn: SavedTurn, runState?: ActiveRun) {
    if (runState) {
      runState.cancelledByUser = true
      clearFirstTokenTimer(runState)
      activeRun = undefined
    }
    turn.status = 'interrupted'
    turn.errorMes = null
    finishProgress(turn)
    progress.value = undefined
    error.value = ''
    generating.value = false
    runState?.controller.abort()
  }

  async function clearContent() {
    const id = conversationId.value
    if (!id || !canClearContent.value) {
      return false
    }
    const owner = generation
    const ownsClear = () => owner === generation && id === conversationId.value

    cancelOlderRead()
    clearing.value = true
    try {
      const result = await api.clearContent(id)
      if (!ownsClear()) {
        return false
      }
      turns.value = result.turns.map(normalizeTurn)
      conversationTitle.value = result.title
      olderCursor.value = null
      error.value = ''
      // 忽略清空响应之前发起的历史列表请求，同时作废在途首屏历史缓存避免后续复用旧快照。
      historySequence++
      pendingInitialHistory = undefined
      histories.value = histories.value.map((item) =>
        item.conversationId === id
          ? { ...item, title: result.title, createdAt: result.createdAt }
          : item,
      )
      remember()
      return true
    } catch (failure) {
      if (!ownsClear()) {
        return false
      }
      throw clearContentError(failure)
    } finally {
      if (owner === generation) {
        clearing.value = false
      }
    }
  }

  function clearContentError(failure: unknown) {
    if (failure instanceof AgentChatError && failure.status === AGENT_HTTP_STATUS.CONFLICT) {
      return new AgentChatError(
        '当前会话正在生成回复，请先停止生成，再清空聊天内容。',
        AGENT_HTTP_STATUS.CONFLICT,
      )
    }
    return failure
  }

  async function newConversation() {
    if (!loggedIn.value || conversationBusy.value) {
      return
    }
    const owner = generation
    generating.value = true
    try {
      const created = await api.create()
      if (owner !== generation) {
        return
      }
      error.value = ''
      conversationId.value = created.conversationId
      conversationTitle.value = undefined
      turns.value = []
      cancelOlderRead()
      olderCursor.value = null
      remember()
      // 作废创建前仍在途的首屏历史请求，确保新建后刷新能拉到刚创建的会话并丢弃旧快照。
      pendingInitialHistory = undefined
      await loadHistory()
    } finally {
      if (owner === generation) {
        generating.value = false
      }
    }
  }

  async function restoreAnonymous(owner: number, anonymousId: string | undefined) {
    rememberedAccountConversation.value = null
    if (!anonymousId) {
      return
    }
    try {
      await open(anonymousId)
    } catch (failure) {
      if (!isAgentConversationUnavailable(failure)) {
        throw failure
      }
      if (owner !== generation) {
        return
      }
      // 仅迁移前的 UUID 在 404 时通过既有访客 Cookie 找回。
      if (
        failure.status === AGENT_HTTP_STATUS.NOT_FOUND &&
        /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(anonymousId)
      ) {
        const restored = await api.create()
        if (owner === generation) {
          await open(restored.conversationId)
        }
        return
      }
      rememberAnonymousConversation()
    }
  }

  async function restoreRememberedAccountConversation(owner: number) {
    // 同一登录身份优先恢复刚才选中的会话，不可用时再读最近历史。
    const saved = rememberedAccountConversation.value
    const rememberedId = saved?.accountKey === key.value ? saved.conversationId : undefined
    if (!rememberedId) {
      rememberedAccountConversation.value = null
      return false
    }
    try {
      await open(rememberedId)
      return true
    } catch (failure) {
      if (!isAgentConversationUnavailable(failure)) {
        throw failure
      }
      if (owner === generation) {
        forgetAccountConversation(rememberedId)
      }
      return false
    }
  }

  /** 登录身份确认后立即认领，面板只等待此结果；未知结果仅原账号可重试。 */
  function claimForCurrentAccount(): Promise<string | null> {
    const account = key.value
    if (!loggedIn.value) {
      return Promise.resolve(null)
    }
    if (claimPromise) {
      return claimPromise
    }
    const claimant = restoreAnonymousClaimAccount() ?? pendingClaimAccount
    if (claimant && claimant !== account) {
      // 本次登录跳过认领；之后重试正文也不能把前一个账号的动作延后执行。
      claimPromise = Promise.resolve(null)
      return claimPromise
    }
    const owner = generation
    pendingClaimAccount = account
    rememberAnonymousClaimAccount(account)
    const request = api.claim().then(({ conversationId: claimed }) => {
      // 服务端已确认认领或无可认领会话，解除下一身份的保护。
      finishAnonymousClaim(account)
      if (owner === generation) {
        rememberAnonymousConversation()
        // 认领迁移会话整体归属，其中已登记的用量也随之计入账号。
        if (claimed) {
          void refreshDailyQuota()
        }
      }
      return claimed
    })
    claimPromise = request
    // 挂载时认领的错误留给首次打开面板处理，后台无需等待或重复提交。
    void request.catch(() => undefined)
    return request
  }

  async function restoreClaimedConversation() {
    const request = claimForCurrentAccount()
    try {
      return await request
    } catch (failure) {
      if (claimPromise === request) {
        claimPromise = undefined
      }
      throw failure
    }
  }

  function finishAnonymousClaim(account: string) {
    if (pendingClaimAccount === account) {
      pendingClaimAccount = undefined
    }
    if (restoreAnonymousClaimAccount() === account) {
      rememberAnonymousClaimAccount()
    }
  }

  // 匿名恢复本地编号；登录态只在打开面板后读取已认领、记忆或最近的会话正文。
  async function initialize(): Promise<boolean> {
    const owner = generation
    const anonymousId = restoreAnonymousConversation()
    if (!enabled.value) {
      return true
    }
    error.value = ''
    restoring.value = true
    try {
      if (!loggedIn.value) {
        await restoreAnonymous(owner, anonymousId)
        return true
      }

      return await restoreAccount(owner)
    } catch (failure) {
      if (owner === generation) {
        error.value = failure instanceof Error ? failure.message : '无法恢复会话。'
      }
      return false
    } finally {
      if (owner === generation) {
        restoring.value = false
      }
    }
  }

  async function restoreAccount(owner: number) {
    const claimed = await restoreClaimedConversation()
    if (owner !== generation) {
      return false
    }
    if (claimed) {
      await open(claimed)
      return true
    }
    const restored = await restoreRememberedAccountConversation(owner)
    if (owner !== generation || restored) {
      return restored
    }
    await loadHistory()
    const latestConversation = histories.value[0]
    if (owner === generation && latestConversation) {
      await open(latestConversation.conversationId)
    }
    return true
  }

  async function readStatus() {
    const request = ++quotaRequest
    try {
      const status = await api.status()
      // 只接受最新读取，避免旧身份或受理前的快照覆盖新额度。
      if (scope.active && request === quotaRequest) {
        dailyQuota.value = status.dailyQuota
      }
      return status
    } catch (failure) {
      if (scope.active && request === quotaRequest) {
        dailyQuota.value = undefined
      }
      throw failure
    }
  }

  async function refreshDailyQuota() {
    if (!scope.active) {
      return
    }
    try {
      await readStatus()
    } catch {
      // 额度查询失败只隐藏额度提示，保留助手和当前会话的交互能力。
    }
  }

  /** 普通页面探测助手开关及个人额度；打开面板前无需读取会话正文。 */
  function loadStatus(): Promise<void> {
    if (statusLoaded.value) {
      return Promise.resolve()
    }
    if (statusPromise) {
      return statusPromise
    }
    statusPromise = (async () => {
      try {
        // 先确认身份并立即提交认领；站点开关与面板正文恢复彼此独立。
        await auth.ensureSession()
        if (scope.active) {
          void claimForCurrentAccount()
        }
        const status = await readStatus()
        if (!scope.active) {
          return
        }
        enabled.value = status.enabled
        offlineText.value = status.offlineText?.trim() || DEFAULT_ASSISTANT_OFFLINE_TEXT
        statusLoaded.value = true
      } catch {
        // 3. 引导接口失败时降级为关闭态，避免界面持续重试阻塞正常浏览。
        if (scope.active) {
          enabled.value = false
          statusLoaded.value = true
        }
      } finally {
        statusPromise = undefined
      }
    })()
    return statusPromise
  }

  /** 打开面板后按当前身份恢复，成功后复用，失败可在重开时重试。 */
  async function bootstrap() {
    const refreshOnOpen = !historyRequested && statusLoaded.value
    historyRequested = true
    if (refreshOnOpen) {
      // 重新打开时刷新滚动窗口内自然过期的用量。
      void refreshDailyQuota()
    }
    await loadStatus()
    if (!scope.active || !historyRequested || historyRestored) {
      return
    }
    const owner = generation
    restorePromise ??= initialize().then((restored) => {
      if (owner === generation) {
        historyRestored = restored
        restorePromise = undefined
      }
    })
    await restorePromise
  }

  function closeHistory() {
    historyRequested = false
  }

  function registerDrawerHost(host: AssistantDrawerHost): () => void {
    drawerHost = host
    return () => {
      if (drawerHost === host) {
        drawerHost = undefined
      }
    }
  }

  function openDrawer() {
    drawerHost?.open()
  }

  async function submitFromEntry(question: string) {
    if (drawerHost) {
      await drawerHost.submit(question)
      return
    }
    await bootstrap()
    if (historyRestored) {
      await send(question)
    }
  }

  function dismissInvitation() {
    welcomePlayed.value = true
    drawerHost?.dismissInvitation()
  }

  function dispose() {
    generation++
    abortActiveRun()
    cancelOlderRead()
    drawerHost = undefined
    statusPromise = undefined
    pendingInitialHistory = undefined
    scope.stop()
    onDispose()
  }

  // 登录身份变化时同步递增代际使所有在途异步响应失效，中断旧流并按新身份重新初始化会话。
  watch(
    key,
    () => {
      if (!statusPromise && !statusLoaded.value) {
        return
      }
      generation++
      // 同步清除前一身份的额度，下一次响应到达前避免展示旧用量。
      dailyQuota.value = undefined
      void refreshDailyQuota()
      historyRestored = false
      restorePromise = undefined
      claimPromise = undefined
      cancelOlderRead()
      pendingInitialHistory = undefined
      abortActiveRun()
      progress.value = undefined
      opening.value = false
      clearing.value = false
      restoring.value = false
      generating.value = false
      conversationId.value = undefined
      conversationTitle.value = undefined
      rememberedAccountConversation.value = null
      turns.value = []
      olderCursor.value = null
      histories.value = []
      nextCursor.value = null
      error.value = ''
      if (loggedIn.value) {
        void claimForCurrentAccount()
      }
      if (historyRequested) {
        void bootstrap()
      }
    },
    { flush: 'sync' },
  )

  return {
    enabled,
    offlineText,
    statusLoaded,
    dailyQuota,
    welcomePlayed,
    restoring: computed(() => restoring.value || opening.value),
    turns,
    generating,
    progress,
    finishedProgress,
    error,
    conversationId,
    conversationTitle,
    histories,
    nextCursor,
    olderCursor,
    loadingOlder,
    loggedIn,
    accountKey: key,
    latest: computed(() => turns.value.at(-1)),
    canStop,
    canCancelWait,
    clearing,
    canClearContent,
    bootstrap,
    loadStatus,
    closeHistory,
    loadOlderTurns,
    dispose,
    send,
    sendWhenReady,
    stop,
    clearContent,
    newConversation,
    open,
    loadHistory,
    registerDrawerHost,
    openDrawer,
    submitFromEntry,
    dismissInvitation,
  }
}

export type SiteAssistant = ReturnType<typeof createSiteAssistantSession>

// 按 NuxtApp 隔离全局单例，避免 SSR 跨请求共享状态，同时保证客户端跨公开页不中断会话。
const assistantSessions = new WeakMap<NuxtApp, SiteAssistant>()

/**
 * 获取当前 Nuxt 应用唯一的站点 AI 对话单例。
 * 在 app.vue 挂载的全局抽屉与首页 CTA 之间共享流式对话、历史记录与开关状态。
 */
export function useSiteAssistant(): SiteAssistant {
  const nuxtApp = useNuxtApp()
  let session = assistantSessions.get(nuxtApp)
  if (!session) {
    const scope = effectScope(true)
    session = scope.run(() =>
      createSiteAssistantSession(scope, () => {
        if (assistantSessions.get(nuxtApp) === session) {
          assistantSessions.delete(nuxtApp)
        }
      }),
    )!
    assistantSessions.set(nuxtApp, session)
  }
  return session
}
