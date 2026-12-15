<script setup lang="ts">
import { defineAsyncComponent, shallowRef } from 'vue'
import AssistantReplyProgress from './AssistantReplyProgress.vue'
import AssistantTurnQuestion from './AssistantTurnQuestion.vue'
import { isOfflineFallbackCode } from '../../api/agentChat'
import { useAssistantCitations } from '../../composables/useAssistantCitations'
import {
  ASSISTANT_NETWORK_ERROR_MESSAGE,
  ASSISTANT_TIMEOUT_ERROR_MESSAGE,
  isActiveTurnStatus,
  useSiteAssistant,
} from '../../composables/useSiteAssistant'
import { useFeedback } from '../../composables/useFeedback'
import { BLOG_PUBLIC_CACHE_PREFIX } from '../../constants/blogs'
import { createCitationTitleMap, hasVisibleBody } from '../../utils/site/assistantCitations'
import {
  ASSISTANT_QUESTION_LIMIT,
  ASSISTANT_QUOTE_LIMIT,
  prepareAssistantQuote,
  type AssistantPreparedQuote,
  type AssistantQuoteSource,
} from '../../utils/site/assistantQuestion'
import {
  computeSelectionToolsPosition,
  DEFAULT_SELECTION_TOOLS_SIZE,
  isEligibleSelectionRange,
  resolveSelectionSource,
  resolveSelectionViewport,
  type SelectionToolsPosition,
} from '../../utils/site/assistantSelection'

/**
 * 全局单实例站点 AI 向导（浮动入口、划词快捷栏与对话抽屉），统一由 app.vue 挂载。
 * 跨公开页路由跳转时保持挂载，确保流式回复、历史会话、引用标题缓存与欢迎动画状态不丢失。
 */
const props = withDefaults(
  defineProps<{
    name?: string
    githubUrl?: string | null
    email?: string | null
  }>(),
  {
    name: '站长',
    githubUrl: null,
    email: null,
  },
)
const assistantDisplayName = computed(() => props.name.trim() || '站长')
const nuxtApp = useNuxtApp()
// 异步加载回答 Markdown 渲染器，未打开抽屉或无回答时不把 Marked/DOMPurify/htmlparser2 拉入全站首屏；
// 分包失效或瞬时网络失败时降级为纯文本可读回退并提供一键重试。
const answerRendererFailed = ref(false)
const answerRendererRetryCount = ref(0)
function createAnswerRenderer() {
  return defineAsyncComponent({
    loader: async () => {
      const module = await import('./AssistantTurnAnswer.vue')
      answerRendererFailed.value = false
      return module
    },
    onError(_error, _retry, fail) {
      answerRendererFailed.value = true
      fail()
    },
  })
}
const AssistantTurnAnswer = shallowRef(createAnswerRenderer())
function retryAnswerRenderer() {
  answerRendererFailed.value = false
  answerRendererRetryCount.value++
  AssistantTurnAnswer.value = createAnswerRenderer()
}
function onAnswerMounted() {
  if (drawerOpen.value && follow.value) {
    void nextTick(() => {
      if (drawerOpen.value && follow.value) {
        jumpToLatest()
      }
    })
  }
}

function collectCachedPublicBlogTitles(): Record<string, string> {
  const titles = createCitationTitleMap()
  const cacheSources = [nuxtApp.payload?.data, nuxtApp.static?.data]
  for (const bucket of cacheSources) {
    if (!bucket) {
      continue
    }
    for (const [cacheKey, value] of Object.entries(bucket)) {
      if (!cacheKey.startsWith(BLOG_PUBLIC_CACHE_PREFIX) || !value || typeof value !== 'object') {
        continue
      }
      const data = (value as { data?: unknown }).data
      if (!data || typeof data !== 'object') {
        continue
      }
      const items = (data as { items?: unknown }).items
      if (Array.isArray(items)) {
        for (const item of items) {
          if (!item || typeof item !== 'object') {
            continue
          }
          const slug =
            typeof (item as { slug?: unknown }).slug === 'string'
              ? (item as { slug: string }).slug.trim()
              : ''
          const title =
            typeof (item as { title?: unknown }).title === 'string'
              ? (item as { title: string }).title.trim()
              : ''
          if (slug && title) {
            titles[slug] = title
          }
        }
        continue
      }
      const slug =
        typeof (data as { slug?: unknown }).slug === 'string'
          ? (data as { slug: string }).slug.trim()
          : ''
      const title =
        typeof (data as { title?: unknown }).title === 'string'
          ? (data as { title: string }).title.trim()
          : ''
      if (slug && title) {
        titles[slug] = title
      }
    }
  }
  return titles
}

const drawerOpen = ref(false)
const { titles: citationTitles, ensureTitles: ensureCitationTitles } = useAssistantCitations({
  initialTitles: collectCachedPublicBlogTitles(),
  active: drawerOpen,
})
const feedback = useFeedback()
const {
  enabled,
  offlineText,
  welcomePlayed,
  turns,
  generating,
  progress,
  finishedProgress,
  restoring,
  latest,
  error,
  canStop,
  canCancelWait,
  histories,
  conversationId,
  nextCursor,
  loggedIn,
  accountKey,
  bootstrap,
  send,
  stop,
  clearing,
  canClearContent,
  clearContent,
  newConversation,
  open: openConversation,
  loadHistory,
  registerDrawerHost,
} = useSiteAssistant()
const submitLocked = computed(() => generating.value || restoring.value || clearing.value)

const showHistory = ref(false)
const clearTarget = ref<string>()
const actionError = ref('')
watch(conversationId, () => {
  clearTarget.value = undefined
  actionError.value = ''
})
// 原地登出或切换账号时清空当前草稿、引用与选区弹层，避免跨账号残留内容。
watch(accountKey, () => {
  draft.value = ''
  quote.value = undefined
  selectedText.value = ''
  selectedSource.value = undefined
  clearTarget.value = undefined
  actionError.value = ''
  showHistory.value = false
  hideTools()
})
const historyDate = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Shanghai',
})
function formatHistoryDate(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : historyDate.format(date)
}
async function manage(action: () => Promise<unknown>) {
  const ownerAccount = accountKey.value
  actionError.value = ''
  try {
    await action()
  } catch (failure) {
    if (accountKey.value === ownerAccount) {
      actionError.value = failure instanceof Error ? failure.message : '会话操作失败。'
    }
  }
}
function toggleHistory() {
  showHistory.value = !showHistory.value
  if (showHistory.value) {
    void manage(() => loadHistory())
  }
}
const dialog = useTemplateRef<HTMLDialogElement>('drawer')
const log = useTemplateRef<HTMLElement>('log')
const input = useTemplateRef<HTMLInputElement>('input')
const selectionToolsElement = useTemplateRef<HTMLElement>('selectionTools')
const draft = ref('')
const inviting = ref(false)

function dismissInvitation() {
  inviting.value = false
  welcomePlayed.value = true
}
function onWelcomeAnimationStart(event: AnimationEvent) {
  if (event.animationName.startsWith('launch-welcome')) {
    welcomePlayed.value = true
  }
}
const quote = ref<AssistantPreparedQuote>()
const selectedText = ref('')
const selectedSource = ref<AssistantQuoteSource>()
const tools = ref<SelectionToolsPosition | null>(null)
const drawerWidth = ref(940)
const follow = ref(true)
let previousOverflow = ''
let opener: HTMLElement | null = null
let selectionFrame = 0
let selectionSequence = 0
let measuredToolsSize: { width: number; height: number } = { ...DEFAULT_SELECTION_TOOLS_SIZE }

function open() {
  dismissInvitation()
  if (!dialog.value?.open) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.value?.showModal()
  }
  drawerOpen.value = true
  input.value?.focus()
}
function close() {
  drawerOpen.value = false
  dialog.value?.close()
}
function afterClose() {
  drawerOpen.value = false
  clearTarget.value = undefined
  document.body.style.overflow = previousOverflow
  hideTools()
  opener?.focus({ preventScroll: true })
}
function jumpToLatest() {
  follow.value = true
  log.value?.scrollTo({ top: log.value.scrollHeight })
}
function trackScroll() {
  const element = log.value
  if (element) {
    follow.value = element.scrollHeight - element.clientHeight - element.scrollTop < 70
  }
}
async function submit(question: string, source?: 'draft' | 'external') {
  const trimmedQuestion = question.trim()
  if (!trimmedQuestion || submitLocked.value) {
    return
  }
  open()
  if (trimmedQuestion.length > ASSISTANT_QUESTION_LIMIT) {
    actionError.value = `问题共 ${trimmedQuestion.length} 字，最多 ${ASSISTANT_QUESTION_LIMIT} 字，请适当精简。`
    return
  }
  const contextQuote = source === 'external' ? undefined : quote.value
  actionError.value = ''
  follow.value = true
  // 发送瞬间立即清空输入框与当前引用；等待/生成期间保持输入框可继续预写下一句。
  if (source === 'draft') {
    draft.value = ''
  }
  if (contextQuote && quote.value === contextQuote) {
    quote.value = undefined
  }
  const outcome = await send(
    trimmedQuestion,
    contextQuote ? { quote: contextQuote.text, source: contextQuote.source } : undefined,
  )
  if (outcome.status === 'rolled_back') {
    // 仅当输入框仍为空时回填原问题，绝不覆盖用户在等待期间预写的新草稿。
    if (!draft.value) {
      draft.value = question
      if (contextQuote && !quote.value) {
        quote.value = contextQuote
      }
    }
    if (!drawerOpen.value) {
      feedback.error(
        outcome.reason === 'timeout'
          ? ASSISTANT_TIMEOUT_ERROR_MESSAGE
          : ASSISTANT_NETWORK_ERROR_MESSAGE,
      )
    }
  }
}
const citationSlugKey = computed(() =>
  [...new Set(turns.value.flatMap((turn) => turn.sources ?? []))].join('\0'),
)
watch(
  citationSlugKey,
  (joined) => {
    void ensureCitationTitles(joined ? joined.split('\0') : [])
  },
  { immediate: true },
)
watch(
  [
    () => latest.value?.text,
    () => latest.value?.sources?.join('\0'),
    () => latest.value?.status,
    () => progress.value?.current?.kind,
    () => progress.value?.stages.length,
    () => progress.value?.outputStarted,
  ],
  async () => {
    await nextTick()
    if (follow.value) {
      jumpToLatest()
    }
  },
)
function startConversation() {
  void manage(newConversation)
  quote.value = undefined
}
function requestClearContent() {
  if (canClearContent.value) {
    clearTarget.value = conversationId.value
    actionError.value = ''
  }
}
function confirmClearContent() {
  if (!clearTarget.value || clearTarget.value !== conversationId.value || !canClearContent.value) {
    return
  }
  clearTarget.value = undefined
  void manage(async () => {
    if (await clearContent()) {
      jumpToLatest()
    }
  })
}
function setWidth(value: number) {
  drawerWidth.value = Math.min(window.innerWidth, Math.max(420, value))
}
function resizeMove(event: PointerEvent) {
  if ((event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) {
    setWidth(window.innerWidth - event.clientX)
  }
}
function resizeStart(event: PointerEvent) {
  if (event.button === 0) {
    event.preventDefault()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  }
}
function resizeKey(event: KeyboardEvent) {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    setWidth(
      (dialog.value?.getBoundingClientRect().width ?? drawerWidth.value) +
        (event.key === 'ArrowLeft' ? 40 : -40),
    )
  }
}
function currentViewportSize() {
  return resolveSelectionViewport(window, {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  })
}
function readActiveSelection(): {
  text: string
  range: Range
  source?: AssistantQuoteSource
} | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) {
    return null
  }
  const range = selection.getRangeAt(0)
  const pathname = window.location?.pathname
  if (!isEligibleSelectionRange(range, { pathname })) {
    return null
  }
  const text = selection.toString().trim()
  if (!text) {
    return null
  }
  const source = resolveSelectionSource(range, {
    pathname,
    documentTitle: document.title,
  })
  return { text, range, source }
}
function hideTools() {
  selectionSequence++
  cancelAnimationFrame(selectionFrame)
  tools.value = null
}
function inspectSelection() {
  cancelAnimationFrame(selectionFrame)
  const sequence = ++selectionSequence
  selectionFrame = requestAnimationFrame(() => {
    if (sequence !== selectionSequence) {
      return
    }
    const activeSelection = readActiveSelection()
    if (!activeSelection) {
      tools.value = null
      return
    }
    selectedText.value = activeSelection.text
    selectedSource.value = activeSelection.source
    const rect = activeSelection.range.getBoundingClientRect()
    const viewport = currentViewportSize()
    const nextPosition = computeSelectionToolsPosition(rect, viewport, measuredToolsSize)
    tools.value = nextPosition
    if (!nextPosition) {
      return
    }
    void nextTick(() => {
      if (sequence !== selectionSequence || !tools.value || !selectionToolsElement.value) {
        return
      }
      const measured = selectionToolsElement.value.getBoundingClientRect()
      if (measured.width > 0 && measured.height > 0) {
        measuredToolsSize = { width: measured.width, height: measured.height }
        const freshSelection = readActiveSelection()
        const currentRect = freshSelection ? freshSelection.range.getBoundingClientRect() : rect
        tools.value = computeSelectionToolsPosition(
          currentRect,
          currentViewportSize(),
          measuredToolsSize,
        )
      }
    })
  })
}
function selectAction(action: string) {
  if (submitLocked.value) {
    return
  }
  const liveSelection = readActiveSelection()
  const quoteText = liveSelection?.text || selectedText.value
  const quoteSource = liveSelection ? liveSelection.source : selectedSource.value
  if (!quoteText) {
    hideTools()
    return
  }
  selectedText.value = quoteText
  selectedSource.value = quoteSource
  quote.value = prepareAssistantQuote(quoteText, quoteSource)
  hideTools()
  window.getSelection()?.removeAllRanges()
  open()
  if (action !== '就这段提问') {
    void submit(action)
  }
}
function onPointerUp(event: PointerEvent) {
  if (!(event.target instanceof Element) || !event.target.closest('.selection-tools')) {
    inspectSelection()
  }
}
function onSelectionChange() {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) {
    hideTools()
    return
  }
  inspectSelection()
}
function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape' && tools.value) {
    hideTools()
  }
}
function onKeyUp(event: KeyboardEvent) {
  if (event.shiftKey && event.key.startsWith('Arrow')) {
    inspectSelection()
  }
}
function onResize() {
  setWidth(drawerWidth.value)
  hideTools()
}
let unregisterHost: (() => void) | undefined
onMounted(() => {
  unregisterHost = registerDrawerHost({
    open,
    submit: (question) => submit(question, 'external'),
    dismissInvitation,
  })
  void bootstrap()
  // 浮动入口整个会话仅短暂邀请一次；待按钮实际渲染并开始播放 launch-welcome 动画时写入已播标记。
  inviting.value = !welcomePlayed.value && !matchMedia('(prefers-reduced-motion: reduce)').matches
  document.addEventListener('pointerup', onPointerUp)
  document.addEventListener('selectionchange', onSelectionChange)
  document.addEventListener('keydown', onKeyDown)
  document.addEventListener('keyup', onKeyUp)
  document.addEventListener('scroll', hideTools, true)
  window.addEventListener('resize', onResize)
  window.visualViewport?.addEventListener('resize', hideTools)
  window.visualViewport?.addEventListener('scroll', hideTools)
})
onBeforeUnmount(() => {
  unregisterHost?.()
  unregisterHost = undefined
  hideTools()
  document.removeEventListener('pointerup', onPointerUp)
  document.removeEventListener('selectionchange', onSelectionChange)
  document.removeEventListener('keydown', onKeyDown)
  document.removeEventListener('keyup', onKeyUp)
  document.removeEventListener('scroll', hideTools, true)
  window.removeEventListener('resize', onResize)
  window.visualViewport?.removeEventListener('resize', hideTools)
  window.visualViewport?.removeEventListener('scroll', hideTools)
  if (dialog.value?.open) {
    document.body.style.overflow = previousOverflow
  }
})
</script>

<template>
  <button
    v-if="enabled"
    type="button"
    class="assistant-launch"
    :class="{ 'is-inviting': inviting }"
    data-assistant-selection-ignore
    @click="open"
    @animationstart.self="onWelcomeAnimationStart"
    @animationend.self="$event.animationName.startsWith('launch-welcome') && dismissInvitation()"
  >
    <span v-if="inviting" class="assistant-launch-hint" aria-hidden="true"
      >想了解我？从这里问问</span
    >
    <span class="assistant-launch-icon" aria-hidden="true"><UIcon name="i-lucide-sparkles" /></span>
    <span>问问 AI</span><span aria-hidden="true">↗</span>
  </button>
  <Teleport v-if="enabled" to="body">
    <div
      v-if="tools && !drawerOpen"
      ref="selectionTools"
      class="selection-tools"
      role="toolbar"
      aria-label="选区 AI 操作"
      data-assistant-selection-ignore
      :data-placement="tools.placement"
      :style="{
        left: tools.x + 'px',
        top: tools.y + 'px',
        maxInlineSize: tools.maxWidth + 'px',
      }"
      @pointerdown.prevent
    >
      <button
        v-for="action in ['解释这段', '展开讲讲', '就这段提问']"
        :key="action"
        type="button"
        @click="selectAction(action)"
      >
        {{ action }}
      </button>
    </div>
    <dialog
      ref="drawer"
      class="assistant-drawer"
      :class="{ 'narrow-drawer': drawerWidth < 800 }"
      :style="{ width: drawerWidth + 'px' }"
      aria-labelledby="assistant-title"
      data-assistant-selection-ignore
      @close="afterClose"
      @cancel="hideTools"
    >
      <div
        role="separator"
        tabindex="0"
        aria-label="调整聊天抽屉宽度"
        aria-orientation="vertical"
        :aria-valuenow="drawerWidth"
        :aria-valuemin="420"
        class="assistant-resize"
        @pointerdown="resizeStart"
        @pointermove="resizeMove"
        @keydown="resizeKey"
        @dblclick="drawerWidth = 940"
      />
      <div class="assistant-chat">
        <header class="assistant-head">
          <div>
            <strong id="assistant-title">{{ assistantDisplayName }}的 AI 向导</strong
            ><small>站长数字人</small>
          </div>
          <div class="assistant-head-actions">
            <button
              v-if="loggedIn"
              type="button"
              :aria-expanded="showHistory"
              @click="toggleHistory"
            >
              历史
            </button>
            <button
              v-if="loggedIn"
              type="button"
              :disabled="generating || restoring || clearing"
              @click="startConversation"
            >
              新建
            </button>
            <button
              v-if="conversationId && turns.length"
              type="button"
              :disabled="!canClearContent"
              @click="requestClearContent"
            >
              {{ clearing ? '正在清空…' : '清空聊天内容' }}
            </button>
            <button type="button" aria-label="关闭 AI 向导" @click="close">×</button>
          </div>
        </header>
        <div
          v-if="clearTarget && clearTarget === conversationId"
          class="flex flex-wrap items-center gap-2 px-4 py-3 text-sm"
          role="group"
          aria-label="确认清空聊天内容"
        >
          <p class="w-full">
            清空后，本会话的问答将无法恢复，也不会用于后续回复。会话与已用次数会保留。
          </p>
          <UButton size="sm" color="neutral" variant="outline" @click="clearTarget = undefined">
            取消
          </UButton>
          <UButton
            size="sm"
            color="error"
            :disabled="!canClearContent"
            @click="confirmClearContent"
          >
            确认清空
          </UButton>
        </div>
        <div v-if="loggedIn && showHistory" class="assistant-history">
          <button
            v-for="item in histories"
            :key="item.conversationId"
            class="assistant-history-item"
            :aria-current="item.conversationId === conversationId ? 'true' : undefined"
            :disabled="generating || restoring || clearing"
            @click="manage(() => openConversation(item.conversationId))"
          >
            <span>{{ item.title?.trim() || '会话' }}</span>
            <time :datetime="item.updatedAt">{{ formatHistoryDate(item.updatedAt) }}</time>
          </button>
          <button v-if="nextCursor" @click="manage(() => loadHistory(true))">加载更多</button>
        </div>
        <div
          ref="log"
          class="assistant-log"
          role="log"
          aria-label="AI 对话"
          data-assistant-source-type="assistant"
          data-assistant-source-title="对话记录"
          @scroll="trackScroll"
        >
          <div
            class="assistant-welcome"
            data-assistant-source-type="assistant"
            data-assistant-source-title="向导欢迎语"
          >
            <span>✳</span>
            <h2>你好，想了解什么？</h2>
            <p>你可以继续追问。资料不足时，回答会说明限制。</p>
          </div>
          <article v-for="turn in turns" :key="turn.requestId" class="assistant-turn">
            <AssistantTurnQuestion :raw-question="turn.question" />
            <div class="assistant-answer">
              <small>✳ AI 向导</small>
              <AssistantReplyProgress
                :active-progress="progress?.requestId === turn.requestId ? progress : undefined"
                :finished-stages="finishedProgress.get(turn)"
                :status="turn.status"
              />
              <component
                :is="AssistantTurnAnswer"
                v-if="drawerOpen && !answerRendererFailed"
                :key="answerRendererRetryCount"
                :text="turn.text"
                :sources="turn.sources ?? []"
                :titles="citationTitles"
                :streaming="isActiveTurnStatus(turn.status)"
                :show-caret="
                  Boolean(
                    progress?.requestId === turn.requestId &&
                    progress.outputStarted &&
                    hasVisibleBody(turn.text),
                  )
                "
                @vue:mounted="onAnswerMounted"
                @navigate="close"
              />
              <div v-else-if="drawerOpen && answerRendererFailed" class="assistant-answer-fallback">
                <p v-if="hasVisibleBody(turn.text)" class="assistant-answer-plain">
                  {{ turn.text }}
                </p>
                <div class="assistant-answer-fallback-bar" role="status">
                  <span>回答渲染组件加载失败，已按纯文本展示。</span>
                  <button type="button" @click="retryAnswerRenderer">重试加载</button>
                </div>
              </div>
              <p v-if="turn.status === 'interrupted'" class="assistant-status">
                {{
                  turn.errorMes ||
                  (hasVisibleBody(turn.text) ? '已停止生成，已输出内容保留。' : '你中止了本次回答')
                }}
              </p>
              <p
                v-if="
                  isActiveTurnStatus(turn.status) &&
                  progress?.requestId === turn.requestId &&
                  !progress.current &&
                  !progress.outputStarted &&
                  generating
                "
                class="assistant-status"
              >
                正在发送或确认受理。
              </p>
              <div
                v-if="turn.status === 'failed' && isOfflineFallbackCode(turn.errorCode)"
                class="assistant-offline"
              >
                <p role="status">{{ offlineText }}</p>
                <nav aria-label="站内导览">
                  <NuxtLink to="/blog" @click="close">文章</NuxtLink>
                  <NuxtLink to="/#projects" @click="close">项目</NuxtLink>
                  <NuxtLink to="/#contact" @click="close">联系</NuxtLink>
                  <a
                    v-if="props.githubUrl"
                    :href="props.githubUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    >GitHub</a
                  >
                  <a v-if="props.email" :href="'mailto:' + props.email">邮件</a>
                </nav>
              </div>
              <p v-else-if="turn.status === 'failed'" class="assistant-status">
                {{ turn.errorMes || '模型服务暂不可用。' }}
              </p>
            </div>
          </article>
        </div>
        <button v-if="!follow" class="latest-button" @click="jumpToLatest">回到最新回复 ↓</button>
        <div class="assistant-bottom">
          <div v-if="quote" class="assistant-quote">
            <div class="assistant-quote-content">
              <span v-if="quote.sourceLabel" class="assistant-quote-source">{{
                quote.sourceLabel
              }}</span>
              <span class="assistant-quote-text">{{ quote.text }}</span>
              <small v-if="quote.truncated">
                选区超过 {{ ASSISTANT_QUOTE_LIMIT }} 字，仅引用前段。
              </small>
            </div>
            <button type="button" aria-label="移除引用" @click="quote = undefined">×</button>
          </div>
          <p v-if="actionError || error" role="alert" class="assistant-status">
            {{ actionError || error }}
          </p>
          <div v-if="canStop || canCancelWait" class="assistant-actions">
            <button v-if="canStop" class="stop-button" type="button" @click="stop">
              ■ 停止生成
            </button>
            <button v-else-if="canCancelWait" class="stop-button" type="button" @click="stop">
              取消等待
            </button>
          </div>
          <form class="assistant-form" @submit.prevent="submit(draft, 'draft')">
            <input
              ref="input"
              v-model="draft"
              aria-label="继续提问"
              :placeholder="quote ? '关于所选内容，你想了解什么？' : '问问项目、文章或学习路线…'"
              :maxlength="ASSISTANT_QUESTION_LIMIT"
              required
            /><button aria-label="发送对话问题" :disabled="submitLocked || !draft.trim()">↑</button>
          </form>
          <p>{{ loggedIn ? '登录会话可在历史中恢复' : '匿名模式保留当前会话' }}</p>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.assistant-form {
  display: flex;
  gap: 8px;
  border: 1px solid var(--site-line);
  padding: 6px;
  border-radius: 9px;
  background: var(--site-bg);
}
.assistant-form:focus-within {
  outline: 2px solid var(--site-accent);
}
.assistant-form input {
  flex: 1;
  min-width: 0;
  background: none;
  border: 0;
  padding: 8px;
  font: inherit;
  font-size: 13px;
  outline: none;
  color: var(--site-text);
}
.assistant-form button {
  background: var(--site-accent);
  color: var(--site-inverted);
  border-radius: 6px;
  padding: 5px 13px;
}
.assistant-form button:disabled {
  opacity: 0.45;
}
.assistant-launch {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 35;
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--site-text);
  color: var(--site-bg);
  padding: 11px 18px 11px 11px;
  border: 1px solid color-mix(in srgb, var(--site-accent) 40%, var(--site-text));
  border-radius: 30px;
  box-shadow: var(--site-shadow);
  transition:
    transform 180ms ease,
    box-shadow 180ms ease;
}
.assistant-launch::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  opacity: 0;
  background: linear-gradient(110deg, transparent 15%, #ffffff30 48%, transparent 80%);
  transform: scaleX(0.3);
}
.assistant-launch.is-inviting {
  animation: launch-welcome 8s ease both;
}
.assistant-launch.is-inviting::after {
  animation: launch-shimmer 2.6s ease-in-out 0.6s 2;
}
.assistant-launch-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--site-accent);
  color: var(--site-inverted);
}
.assistant-launch-hint {
  position: absolute;
  right: 0;
  bottom: calc(100% + 12px);
  padding: 10px 14px;
  white-space: nowrap;
  font-size: 12px;
  color: var(--site-text);
  background: var(--site-surface);
  border: 1px solid var(--site-line);
  border-radius: 12px 12px 4px 12px;
  box-shadow: var(--site-shadow);
  pointer-events: none;
  animation: launch-hint 8s ease both;
}
.assistant-launch:hover,
.assistant-launch:focus-visible {
  transform: translateY(-3px);
  box-shadow: 0 7px 24px color-mix(in srgb, var(--site-accent) 25%, transparent);
}
@keyframes launch-welcome {
  0% {
    opacity: 0;
    transform: translateY(18px) scale(0.96);
  }
  8%,
  35%,
  70%,
  100% {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  22%,
  56% {
    opacity: 1;
    transform: translateY(-5px) scale(1.025);
  }
}
@keyframes launch-shimmer {
  0%,
  100% {
    opacity: 0;
    transform: scaleX(0.3);
  }
  40% {
    opacity: 1;
    transform: scaleX(1);
  }
}
@keyframes launch-hint {
  0%,
  10%,
  100% {
    opacity: 0;
    transform: translateY(6px);
  }
  20%,
  78% {
    opacity: 1;
    transform: translateY(0);
  }
}
.assistant-drawer {
  position: fixed;
  inset: 0 0 0 auto;
  margin: 0;
  padding: 0;
  border: 0;
  border-left: 1px solid var(--site-line);
  height: 100dvh;
  max-height: 100dvh;
  max-width: 100%;
  background: var(--site-bg);
  color: var(--site-text);
  overflow: hidden;
}
.assistant-drawer[open] {
  display: flex;
  animation: drawer-in 0.23s ease-out;
}
.assistant-drawer:modal {
  overscroll-behavior: contain;
}
.assistant-drawer::backdrop {
  background: #0006;
  backdrop-filter: blur(3px);
  overflow: hidden;
  overscroll-behavior: contain;
}
.assistant-chat {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  flex: 1;
}
.assistant-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 22px;
  border-bottom: 1px solid var(--site-line);
}
.assistant-head small {
  display: block;
  font-size: 10px;
  color: var(--site-muted);
  margin-top: 4px;
}
.assistant-head-actions {
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: 11px;
  white-space: nowrap;
}
.assistant-head-actions button:last-child {
  font-size: 22px;
}
.assistant-log {
  overflow: auto;
  flex: 1;
  min-height: 0;
  padding: 24px;
  overscroll-behavior: contain;
}
.assistant-welcome span {
  color: var(--site-accent);
  font-size: 28px;
}
.assistant-welcome h2 {
  font-size: 28px;
  margin: 12px 0;
}
.assistant-welcome p {
  font-size: 13px;
  color: var(--site-muted);
}
.assistant-turn {
  margin-top: 25px;
  font-size: 14px;
}
.assistant-answer {
  padding-top: 22px;
}
.assistant-answer > small {
  display: block;
  margin-bottom: 0.25rem;
  font-size: 10px;
  color: var(--site-accent);
}
.assistant-bottom {
  padding: 16px 24px 20px;
  border-top: 1px solid var(--site-line);
}
.assistant-bottom > p {
  font-size: 10px;
  color: var(--site-muted);
  text-align: center;
  margin-top: 8px;
}
.assistant-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}
.assistant-quote {
  display: flex;
  gap: 10px;
  border-left: 2px solid var(--site-accent);
  background: var(--site-bg-muted);
  padding: 8px 12px;
  margin-bottom: 10px;
  font-size: 12px;
}
.assistant-quote-content {
  display: grid;
  min-width: 0;
  flex: 1;
  gap: 4px;
}
.assistant-quote-source {
  font-size: 11px;
  color: var(--site-accent);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.assistant-quote-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 80px;
  overflow: auto;
  flex: 1;
}
.stop-button,
.latest-button {
  font-size: 12px;
  color: var(--site-accent);
  padding: 6px 0;
}
.latest-button {
  align-self: center;
}
.assistant-resize {
  position: absolute;
  inset: 0 auto 0 0;
  width: 8px;
  cursor: ew-resize;
  touch-action: none;
  z-index: 5;
}
.assistant-resize::after {
  content: '';
  position: absolute;
  top: 45%;
  left: 2px;
  width: 3px;
  height: 45px;
  border-radius: 3px;
  background: var(--site-muted);
}
.assistant-history {
  display: flex;
  flex-wrap: wrap;
  max-height: min(15rem, 30dvh);
  overflow-y: auto;
  gap: 8px;
  padding: 10px 24px;
}
.assistant-history-item {
  min-width: 0;
  max-width: 100%;
  padding: 5px 9px;
  border: 1px solid var(--site-line);
  border-radius: 7px;
  text-align: start;
}
.assistant-history-item span,
.assistant-history-item time {
  display: block;
}
.assistant-history-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.assistant-history-item time {
  color: var(--site-muted);
  font-size: 11px;
}
.assistant-history-item[aria-current='true'] {
  border-color: var(--site-accent);
  background: var(--site-bg-elevated);
}
.assistant-offline {
  margin: 0.5rem 0;
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--site-line);
  border-radius: 0.625rem;
  background: var(--site-bg-muted);
  font-size: 0.875rem;
}
.assistant-offline nav {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 0.875rem;
  margin-top: 0.5rem;
}
.assistant-offline a {
  color: var(--site-accent);
  text-decoration: underline;
  text-underline-offset: 0.2em;
}
.assistant-status {
  font-size: 11px;
  color: var(--site-muted);
  margin: 14px 0;
}
.selection-tools {
  position: fixed;
  z-index: 60;
  box-sizing: border-box;
  display: flex;
  flex-wrap: wrap;
  max-inline-size: calc(100% - 16px);
  padding: 4px;
  border: 1px solid var(--site-line);
  border-radius: 8px;
  background: var(--site-surface);
  color: var(--site-text);
  box-shadow: var(--site-shadow);
}
.selection-tools button {
  min-inline-size: 24px;
  min-block-size: 24px;
  font-size: 12px;
  padding: 8px 10px;
  border-radius: 6px;
}
.selection-tools button:hover,
.selection-tools button:focus-visible {
  background: var(--site-bg-muted);
}
.selection-tools button:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 2px;
}
@keyframes drawer-in {
  from {
    opacity: 0;
    transform: translateX(25px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
@media (max-width: 600px) {
  .assistant-drawer {
    width: 100% !important;
  }
  .assistant-resize {
    display: none;
  }
  .assistant-head {
    padding: 17px;
  }
  .assistant-head-actions {
    gap: 9px;
  }
  .assistant-head strong {
    font-size: 14px;
  }
  .assistant-launch {
    right: 16px;
    bottom: 16px;
    padding: 10px 14px;
    font-size: 12px;
  }
  .assistant-log {
    padding: 20px;
  }
}
.assistant-answer-fallback {
  display: grid;
  gap: 10px;
}
.assistant-answer-plain {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.75;
}
.assistant-answer-fallback-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--site-muted);
}
.assistant-answer-fallback-bar button {
  padding: 3px 10px;
  border: 1px solid var(--site-line);
  border-radius: 999px;
  color: var(--site-accent);
  font-weight: 600;
}
.assistant-answer-fallback-bar button:hover,
.assistant-answer-fallback-bar button:focus-visible {
  border-color: var(--site-accent);
  background: var(--site-bg-accented);
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation: none !important;
    transition: none !important;
  }
}
</style>
