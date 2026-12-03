import { useState } from '#app'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { AgentChatError, createAgentChatApi } from '../api/agentChat'
import type {
  ChatProgressPhase,
  ChatSnapshot,
  ConversationSummary,
  SavedTurn,
} from '../api/agentChat'
import { ASSISTANT_QUESTION_LIMIT } from '../utils/site/assistantQuestion'
import { useAuthState } from './useAuthState'
import {
  rememberAnonymousConversation,
  restoreAnonymousConversation,
} from '../utils/site/assistantStorage'

export type DisplayPhase = ChatProgressPhase | 'output'

/** 判断单轮问答是否仍处于非终态执行阶段（含可恢复断流后的待续读状态）。 */
export function isActiveTurnStatus(status: SavedTurn['status']): boolean {
  return status === 'pending' || status === 'accepted' || status === 'running'
}

interface RememberedAccountConversation {
  accountKey: string
  conversationId: string
}

const ACCOUNT_CONVERSATION_STATE_KEY = 'site-assistant:account-conversation'

const RECOVERY_WINDOW_MS = 120_000
const RECOVERY_DELAYS_MS = [1_500, 3_000, 5_000, 8_000] as const
const RECOVERY_READ_TIMEOUT_MS = 8_000

interface RecoveryWindow {
  deadline: number
  attempt: number
}

function definiteRejection(failure: unknown): failure is AgentChatError {
  return (
    failure instanceof AgentChatError &&
    !failure.retryableBusy &&
    [400, 403, 404, 409, 422, 429].includes(failure.status)
  )
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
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

export function useSiteAssistant() {
  const auth = useAuthState()
  const api = createAgentChatApi(() => auth.state.value.csrfToken || '')
  const enabled = ref(false)
  const turns = ref<SavedTurn[]>([])
  const generating = ref(false)
  const recovering = ref(false)
  const progress = ref<{ requestId: string; phases: DisplayPhase[] }>()
  // A timeline belongs to its displayed turn and is not persisted as conversation data.
  const finishedProgress = reactive(new WeakMap<SavedTurn, ChatProgressPhase[]>())
  const error = ref('')
  const restoring = ref(false)
  const opening = ref(false)
  const clearing = ref(false)
  const canRetryRecovery = computed(
    () =>
      !generating.value &&
      !recovering.value &&
      !restoring.value &&
      !opening.value &&
      !clearing.value &&
      turns.value.some((turn) => isActiveTurnStatus(turn.status)),
  )
  const canClearContent = computed(
    () =>
      Boolean(conversationId.value) &&
      turns.value.length > 0 &&
      !generating.value &&
      !restoring.value &&
      !opening.value &&
      !clearing.value &&
      !turns.value.some((turn) => isActiveTurnStatus(turn.status)),
  )
  const conversationId = ref<string>()
  const rememberedAccountConversation = useState<RememberedAccountConversation | null>(
    ACCOUNT_CONVERSATION_STATE_KEY,
    () => null,
  )
  const histories = ref<ConversationSummary[]>([])
  const nextCursor = ref<string | null>(null)
  const loggedIn = computed(() => auth.state.value.loggedIn)
  const key = computed(() =>
    loggedIn.value ? `account:${auth.state.value.username}` : 'anonymous',
  )
  const pendingAcceptance = new Map<string, () => void>()
  let controller: AbortController | undefined
  let recoveryController: AbortController | undefined
  let recoveryRequestId: string | undefined
  let loaded = false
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

  function apply(turn: SavedTurn, snapshot: ChatSnapshot) {
    turn.executionId = snapshot.executionId
    turn.status = snapshot.status
    turn.text = snapshot.text
    turn.sources = snapshot.sources ?? []
    remember()
  }

  function finishProgress(turn: SavedTurn) {
    const current = progress.value
    if (current?.requestId !== turn.requestId) {
      return
    }
    const stages = current.phases.filter((phase) => phase !== 'output')
    if (stages.length) {
      finishedProgress.set(turn, stages)
    }
    progress.value = undefined
  }

  function markAccepted(turn: SavedTurn) {
    const notify = pendingAcceptance.get(turn.requestId)
    pendingAcceptance.delete(turn.requestId)
    notify?.()
  }

  function failTurn(turn: SavedTurn, failure: AgentChatError) {
    error.value = failure.message
    turn.status = 'failed'
    pendingAcceptance.delete(turn.requestId)
    finishProgress(turn)
    if (failure.status === 404) {
      if (!loggedIn.value) {
        conversationId.value = undefined
        rememberAnonymousConversation()
      } else if (rememberedAccountConversation.value?.conversationId === conversationId.value) {
        rememberedAccountConversation.value = null
      }
    }
  }

  function abortRecovery() {
    recoveryController?.abort()
    recoveryController = undefined
    recoveryRequestId = undefined
    recovering.value = false
  }

  async function recover(
    conversation: string,
    turn: SavedTurn,
    recoveryWindow: RecoveryWindow = {
      deadline: performance.now() + RECOVERY_WINDOW_MS,
      attempt: 0,
    },
    immediate = false,
  ) {
    abortRecovery()
    const recovery = new AbortController()
    recoveryController = recovery
    recoveryRequestId = turn.requestId
    recovering.value = true
    let missing = false

    function finishRecoveryWindow() {
      if (missing) {
        failTurn(turn, new AgentChatError('这次发送未受理，请重新发送。', 0))
      } else {
        error.value = '暂时无法确认本轮状态。'
      }
    }

    try {
      while (!recovery.signal.aborted && isActiveTurnStatus(turn.status)) {
        if (!immediate || recoveryWindow.attempt > 0) {
          const step = Math.min(recoveryWindow.attempt, RECOVERY_DELAYS_MS.length - 1)
          const backoff = RECOVERY_DELAYS_MS[step]!
          const delay = backoff + Math.random() * backoff * 0.15
          if (performance.now() + delay >= recoveryWindow.deadline) {
            finishRecoveryWindow()
            return
          }
          await waitForRetry(delay, recovery.signal)
          if (recovery.signal.aborted || !isActiveTurnStatus(turn.status)) {
            return
          }
        }
        const remaining = Math.ceil(recoveryWindow.deadline - performance.now())
        if (remaining <= 0) {
          // 后台标签页可能在截止后才唤醒，仍按最后一次会话详情结束等待。
          finishRecoveryWindow()
          return
        }
        recoveryWindow.attempt++
        let result: Awaited<ReturnType<typeof api.read>>
        try {
          const readDeadline = AbortSignal.timeout(Math.min(remaining, RECOVERY_READ_TIMEOUT_MS))
          result = await api.read(conversation, AbortSignal.any([recovery.signal, readDeadline]))
        } catch (failure) {
          if (recovery.signal.aborted || !isActiveTurnStatus(turn.status)) {
            return
          }
          if (failure instanceof AgentChatError && [403, 404].includes(failure.status)) {
            failTurn(turn, failure)
            return
          }
          missing = false
          continue
        }
        if (recovery.signal.aborted || !isActiveTurnStatus(turn.status)) {
          return
        }
        // 详情只用于确认当前请求。运行中先保留已展示正文，续接流会提供最新快照。
        const saved = result.turns.find((item) => item.requestId === turn.requestId)
        missing = !saved && !turn.executionId
        if (!saved) {
          continue
        }
        if (saved.executionId) {
          markAccepted(turn)
        }
        if (!isActiveTurnStatus(saved.status)) {
          apply(turn, saved)
          turn.errorMes = saved.errorMes
          pendingAcceptance.delete(turn.requestId)
          finishProgress(turn)
          error.value = ''
          return
        }
        if (saved.executionId && saved.status !== 'pending') {
          turn.executionId = saved.executionId
          turn.status = saved.status
          error.value = ''
          void run(turn, recoveryWindow)
          return
        }
      }
    } catch (failure) {
      if (!recovery.signal.aborted && isActiveTurnStatus(turn.status)) {
        error.value = failure instanceof Error ? failure.message : '暂时无法确认本轮状态。'
      }
    } finally {
      if (recoveryController === recovery) {
        abortRecovery()
      }
    }
  }

  /** 重新确认当前轮次的状态，复用恢复流程避免重复发送问题。 */
  function retryRecovery() {
    if (!conversationId.value || !canRetryRecovery.value) {
      return
    }
    const turn = turns.value.find((turn) => isActiveTurnStatus(turn.status))
    if (!turn) {
      return
    }
    error.value = ''
    void recover(
      conversationId.value,
      turn,
      { deadline: performance.now() + RECOVERY_WINDOW_MS, attempt: 0 },
      true,
    )
  }

  async function run(turn: SavedTurn, recoveryWindow?: RecoveryWindow) {
    if (!conversationId.value) {
      return
    }
    const runController = new AbortController()
    controller = runController
    progress.value = { requestId: turn.requestId, phases: [] }
    generating.value = true
    function recordPhase(phase: DisplayPhase) {
      const phases = progress.value?.phases
      if (phases && !phases.includes(phase) && !phases.includes('output')) {
        phases.push(phase)
      }
    }
    error.value = ''
    const receive: Parameters<typeof api.resume>[1] = (event) => {
      if (controller !== runController || runController.signal.aborted) {
        return
      }
      switch (event.kind) {
        case 'accepted':
          markAccepted(turn)
          turn.executionId = event.value.executionId
          turn.status = event.value.status
          remember()
          break
        case 'progress':
          if (isActiveTurnStatus(turn.status)) {
            recordPhase(event.value.phase)
          }
          break
        case 'sources':
          if (isActiveTurnStatus(turn.status)) {
            turn.sources = event.value.sources
          }
          break
        case 'snapshot':
        case 'terminal':
          if (event.value.executionId) {
            markAccepted(turn)
          }
          if (event.value.text.length > turn.text.length) {
            recoveryWindow = undefined
          }
          apply(turn, event.value)
          if (event.kind === 'terminal' || !isActiveTurnStatus(turn.status)) {
            pendingAcceptance.delete(turn.requestId)
            finishProgress(turn)
          } else if (turn.text.length) {
            recordPhase('output')
          }
          break
        case 'delta':
          if (!isActiveTurnStatus(turn.status)) {
            break
          }
          if (turn.text.length !== event.value.offset) {
            throw new AgentChatError('回答连接需要恢复。', 0)
          }
          turn.text += event.value.text
          if (event.value.text.length) {
            // 收到新的正文才结束上一次断线的恢复窗口，避免重复空流重置预算。
            recoveryWindow = undefined
            recordPhase('output')
          }
          break
      }
    }
    const conversation = conversationId.value
    const retryDeadline = performance.now() + 40_000
    let interrupted = false
    try {
      for (let retries = 0; ; retries++) {
        try {
          if (turn.executionId) {
            await api.resume(turn.executionId, receive, runController.signal)
          } else {
            await api.submit(
              conversation,
              { requestId: turn.requestId, question: turn.question },
              receive,
              runController.signal,
            )
          }
          interrupted = isActiveTurnStatus(turn.status)
          break
        } catch (failure) {
          if (!(failure instanceof AgentChatError) || !failure.retryableBusy || retries >= 2) {
            throw failure
          }
          const delayMs = (failure.retryAfterMs ?? 2_000) + Math.random() * 500
          if (performance.now() + delayMs >= retryDeadline) {
            throw failure
          }
          await waitForRetry(delayMs, runController.signal)
        }
      }
    } catch (failure) {
      if (controller === runController && isActiveTurnStatus(turn.status)) {
        if (!runController.signal.aborted && definiteRejection(failure)) {
          failTurn(turn, failure)
        } else {
          interrupted = true
        }
      }
    } finally {
      if (controller === runController) {
        controller = undefined
        progress.value = undefined
        generating.value = false
        if (interrupted && isActiveTurnStatus(turn.status)) {
          // 受理不确定时只读会话。发现执行编号后才重新订阅，避免重放发送。
          void recover(conversation, turn, recoveryWindow)
        }
      }
    }
  }

  async function open(id?: string) {
    if (generating.value || clearing.value) {
      return
    }
    const target = id ?? restoreAnonymousConversation()
    if (!target) {
      return
    }
    abortRecovery()
    const owner = generation
    const sequence = ++openSequence
    opening.value = true
    try {
      const result = await api.read(target)
      if (owner !== generation || sequence !== openSequence) {
        return
      }
      pendingAcceptance.clear()
      error.value = ''
      conversationId.value = target
      turns.value = result.turns.map(normalizeTurn)
      remember()
      const current = turns.value.find((turn) => isActiveTurnStatus(turn.status))
      if (current?.executionId) {
        void run(current)
      } else if (current) {
        void recover(target, current)
      }
    } finally {
      if (owner === generation && sequence === openSequence) {
        opening.value = false
      }
    }
  }

  async function loadHistory(more = false) {
    if (!loggedIn.value) {
      return
    }
    const owner = generation
    const sequence = ++historySequence
    const page = await api.list(more ? (nextCursor.value ?? undefined) : undefined)
    if (owner !== generation) {
      return
    }
    if (sequence !== historySequence) {
      return
    }
    histories.value = more ? [...histories.value, ...page.items] : page.items
    nextCursor.value = page.nextCursor
  }

  async function send(text: string, onAccepted?: () => void) {
    if (
      restoring.value ||
      opening.value ||
      clearing.value ||
      generating.value ||
      turns.value.some((turn) => isActiveTurnStatus(turn.status)) ||
      !text.trim() ||
      text.length > ASSISTANT_QUESTION_LIMIT
    ) {
      return
    }

    turns.value.push({
      requestId: crypto.randomUUID(),
      executionId: null,
      question: text,
      text: '',
      sources: [],
      status: 'pending',
    })
    const turn = turns.value.at(-1)!
    if (onAccepted) {
      pendingAcceptance.set(turn.requestId, onAccepted)
    }
    generating.value = true
    const owner = generation
    try {
      if (!conversationId.value) {
        const created = await api.create()
        if (owner !== generation) {
          return
        }
        conversationId.value = created.conversationId
      }
      remember()
      await run(turn)
    } catch (failure) {
      pendingAcceptance.delete(turn.requestId)
      if (owner === generation) {
        turn.status = 'failed'
        error.value = failure instanceof Error ? failure.message : '无法创建会话。'
      }
    } finally {
      if (owner === generation) {
        generating.value = false
      }
    }
  }

  async function stop() {
    const turn = turns.value.find((item) => isActiveTurnStatus(item.status))
    if (!turn?.executionId) {
      controller?.abort()
      return
    }
    const owner = generation
    const stoppedController = controller
    try {
      const stopped = await api.stop(turn.executionId)
      if (owner === generation && turns.value.includes(turn)) {
        const wasActive = isActiveTurnStatus(turn.status)
        apply(turn, stopped)
        if (!isActiveTurnStatus(turn.status)) {
          if (wasActive) {
            error.value = ''
          }
          if (controller === stoppedController) {
            finishProgress(turn)
          }
          // 等待停止响应期间可能已启动新的状态确认，按轮次编号中止。
          if (recoveryRequestId === turn.requestId) {
            abortRecovery()
          }
          if (progress.value?.requestId === turn.requestId) {
            controller?.abort()
          }
        }
        stoppedController?.abort()
      }
    } catch (failure) {
      if (owner === generation) {
        error.value = failure instanceof Error ? failure.message : '暂时无法停止生成。'
      }
    }
  }

  async function clearContent() {
    const id = conversationId.value
    if (!id || !canClearContent.value) {
      return false
    }
    const owner = generation
    abortRecovery()
    clearing.value = true
    try {
      const result = await api.clearContent(id)
      if (owner !== generation || id !== conversationId.value) {
        return false
      }
      turns.value = result.turns.map(normalizeTurn)
      error.value = ''
      // Ignore history requests started before the clear response.
      historySequence++
      histories.value = histories.value.map((item) =>
        item.conversationId === id
          ? { ...item, title: result.title, createdAt: result.createdAt }
          : item,
      )
      remember()
      return true
    } catch (failure) {
      if (owner !== generation || id !== conversationId.value) {
        return false
      }
      if (failure instanceof AgentChatError && failure.status === 409) {
        throw new AgentChatError('当前会话正在生成回复，请先停止生成，再清空聊天内容。', 409)
      }
      throw failure
    } finally {
      if (owner === generation) {
        clearing.value = false
      }
    }
  }

  async function newConversation() {
    if (!loggedIn.value || generating.value || restoring.value || opening.value || clearing.value) {
      return
    }
    abortRecovery()
    const owner = generation
    generating.value = true
    try {
      const created = await api.create()
      if (owner !== generation) {
        return
      }
      pendingAcceptance.clear()
      error.value = ''
      conversationId.value = created.conversationId
      turns.value = []
      remember()
      await loadHistory()
    } finally {
      if (owner === generation) {
        generating.value = false
      }
    }
  }

  async function initialize() {
    const owner = generation
    const anonymousId = restoreAnonymousConversation()
    if (!enabled.value) {
      return
    }
    restoring.value = true
    try {
      if (loggedIn.value) {
        // 即使本地编号丢失，服务端仍可通过 HttpOnly 访客 Cookie 认领。
        const claimed = await api.claim()
        if (owner !== generation) {
          return
        }
        if (claimed.conversationId) {
          await open(claimed.conversationId)
          if (owner === generation) {
            rememberAnonymousConversation()
          }
          return
        }
        rememberAnonymousConversation()
      } else {
        // 匿名访问时清理可能残留的账号会话记忆，避免跨登录身份串用。
        if (rememberedAccountConversation.value) {
          rememberedAccountConversation.value = null
        }
        if (anonymousId) {
          try {
            await open(anonymousId)
            return
          } catch (failure) {
            if (!(failure instanceof AgentChatError) || ![403, 404].includes(failure.status)) {
              throw failure
            }
            if (owner !== generation) {
              return
            }
            if (
              failure.status === 404 &&
              /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(anonymousId)
            ) {
              // The migrated conversation is looked up by the existing guest cookie.
              const restored = await api.create()
              if (owner === generation) {
                await open(restored.conversationId)
              }
              return
            }
            rememberAnonymousConversation()
          }
        }
      }
      if (loggedIn.value && owner === generation) {
        // 同一登录身份跨公开页跳转时优先恢复刚才选中的会话，避免重置回历史列表第一条。
        const saved = rememberedAccountConversation.value
        const rememberedId = saved?.accountKey === key.value ? saved.conversationId : undefined
        if (saved && !rememberedId) {
          rememberedAccountConversation.value = null
        }
        if (rememberedId) {
          try {
            await open(rememberedId)
            return
          } catch (failure) {
            if (!(failure instanceof AgentChatError) || ![403, 404].includes(failure.status)) {
              throw failure
            }
            if (owner !== generation) {
              return
            }
            if (rememberedAccountConversation.value?.conversationId === rememberedId) {
              rememberedAccountConversation.value = null
            }
          }
        }
        await loadHistory()
        const latestConversation = histories.value[0]
        if (owner === generation && latestConversation) {
          await open(latestConversation.conversationId)
        }
      }
    } catch (failure) {
      if (owner === generation) {
        error.value = failure instanceof Error ? failure.message : '无法恢复会话。'
      }
    } finally {
      if (owner === generation) {
        restoring.value = false
      }
    }
  }

  onMounted(async () => {
    const owner = generation
    try {
      await auth.ensureSession()
      const status = await api.status()
      if (owner !== generation) {
        return
      }
      enabled.value = status.enabled
      loaded = true
      await initialize()
    } catch {
      if (owner === generation) {
        enabled.value = false
      }
    }
  })
  watch(
    key,
    () => {
      if (!loaded) {
        return
      }
      generation++
      pendingAcceptance.clear()
      controller?.abort()
      controller = undefined
      abortRecovery()
      progress.value = undefined
      opening.value = false
      clearing.value = false
      restoring.value = false
      generating.value = false
      conversationId.value = undefined
      rememberedAccountConversation.value = null
      turns.value = []
      histories.value = []
      nextCursor.value = null
      error.value = ''
      void initialize()
    },
    { flush: 'sync' },
  )
  onBeforeUnmount(() => {
    generation++
    pendingAcceptance.clear()
    controller?.abort()
    controller = undefined
    abortRecovery()
  })

  return {
    enabled,
    restoring: computed(() => restoring.value || opening.value),
    turns,
    generating,
    recovering,
    progress,
    finishedProgress,
    error,
    conversationId,
    histories,
    nextCursor,
    loggedIn,
    latest: computed(() => turns.value.at(-1)),
    recoverable: computed(() => turns.value.some((turn) => isActiveTurnStatus(turn.status))),
    canRetryRecovery,
    canStop: computed(() => turns.value.some((turn) => isActiveTurnStatus(turn.status) && turn.executionId)),
    canCancelWait: computed(() =>
      turns.value.some(
        (turn) =>
          progress.value?.requestId === turn.requestId &&
          turn.status === 'pending' &&
          !turn.executionId,
      ),
    ),
    send,
    stop,
    retryRecovery,
    clearing,
    canClearContent,
    clearContent,
    newConversation,
    open,
    loadHistory,
  }
}
