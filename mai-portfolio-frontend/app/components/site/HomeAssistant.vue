<script setup lang="ts">
import AssistantReplyProgress from './AssistantReplyProgress.vue'
import AssistantTurnAnswer from './AssistantTurnAnswer.vue'
import { useAssistantCitations } from '../../composables/useAssistantCitations'
import { isActiveTurnStatus, useSiteAssistant } from '../../composables/useSiteAssistant'
import { BLOG_PUBLIC_CACHE_PREFIX } from '../../constants/blogs'
import { createCitationTitleMap } from '../../utils/site/assistantCitations'
import {
  ASSISTANT_QUESTION_LIMIT,
  formatAssistantQuestion,
  prepareAssistantQuote,
  resolveAssistantQuoteLimit,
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

const props = withDefaults(
  defineProps<{
    name?: string
    showHomeAsk?: boolean
  }>(),
  {
    name: '站长',
    showHomeAsk: true,
  },
)
const assistantDisplayName = computed(() => props.name.trim() || '站长')
const nuxtApp = useNuxtApp()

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
const {
  enabled,
  turns,
  generating,
  recovering,
  progress,
  finishedProgress,
  restoring,
  latest,
  error,
  recoverable,
  canRetryRecovery,
  canStop,
  canCancelWait,
  histories,
  conversationId,
  nextCursor,
  loggedIn,
  send,
  stop,
  retryRecovery,
  clearing,
  canClearContent,
  clearContent,
  newConversation,
  open: openConversation,
  loadHistory,
} = useSiteAssistant()

const showHistory = ref(false)
const clearTarget = ref<string>()
const actionError = ref('')
watch(conversationId, () => {
  clearTarget.value = undefined
  actionError.value = ''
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
  actionError.value = ''
  try {
    await action()
  } catch (failure) {
    actionError.value = failure instanceof Error ? failure.message : '会话操作失败。'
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
const homeQuestion = ref('')
let draftRevision = 0
let homeQuestionRevision = 0
watch(
  draft,
  () => {
    draftRevision++
  },
  { flush: 'sync' },
)
watch(
  homeQuestion,
  () => {
    homeQuestionRevision++
  },
  { flush: 'sync' },
)
const inviting = ref(false)

function dismissInvitation() {
  inviting.value = false
}
const quote = ref<AssistantPreparedQuote>()
const quoteLimit = computed(() => resolveAssistantQuoteLimit(quote.value?.source))
const quotedLength = computed(() => formatAssistantQuestion(draft.value, quote.value).length)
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
async function submit(question: string, source?: 'draft' | 'home') {
  if (
    !question.trim() ||
    generating.value ||
    restoring.value ||
    recoverable.value ||
    clearing.value
  ) {
    return
  }
  open()
  const contextQuote = quote.value
  const payload = formatAssistantQuestion(question, contextQuote)
  if (payload.length > ASSISTANT_QUESTION_LIMIT) {
    actionError.value = `问题和引用合计 ${payload.length} 字，最多 ${ASSISTANT_QUESTION_LIMIT} 字（含提示语和换行）。请缩短问题或移除引用。`
    return
  }
  actionError.value = ''
  follow.value = true
  const originalDraftRevision = draftRevision
  const originalHomeRevision = homeQuestionRevision
  await send(payload, () => {
    if (source === 'draft' && draftRevision === originalDraftRevision) {
      draft.value = ''
    }
    if (source === 'home' && homeQuestionRevision === originalHomeRevision) {
      homeQuestion.value = ''
    }
    if (quote.value === contextQuote) {
      quote.value = undefined
    }
  })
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
    () => progress.value?.phases.length,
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
  if (!isEligibleSelectionRange(range)) {
    return null
  }
  const text = selection.toString().trim()
  if (!text) {
    return null
  }
  const source = resolveSelectionSource(range, {
    pathname: window.location?.pathname,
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
  if (generating.value || restoring.value || recoverable.value || clearing.value) {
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
onMounted(() => {
  // 浮动入口短暂邀请一次，交互后停止；不循环提醒。
  inviting.value = !matchMedia('(prefers-reduced-motion: reduce)').matches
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
  <section
    v-if="enabled && showHomeAsk"
    class="home-ask"
    aria-labelledby="home-ask-title"
    @focusin="dismissInvitation"
    @pointerdown="dismissInvitation"
  >
    <div>
      <p class="assistant-kicker">● AMAI / AI GUIDE</p>
      <h2 id="home-ask-title">从一个问题开始，认识我。</h2>
      <p class="text-muted text-sm">关于我的项目、笔记和学习路线，问问站内向导。</p>
    </div>
    <div>
      <form class="assistant-form" @submit.prevent="submit(homeQuestion, 'home')">
        <input
          v-model="homeQuestion"
          aria-label="向 AI 提问"
          placeholder="这个个人站是怎么做出来的？"
          :maxlength="ASSISTANT_QUESTION_LIMIT"
          required
        /><button aria-label="发送首页问题" :disabled="generating || restoring || recoverable">
          ↗
        </button>
      </form>
      <div class="assistant-suggestions">
        <button
          v-for="question in ['介绍一下站主', '做过哪些项目？', '推荐一篇文章']"
          :key="question"
          type="button"
          :disabled="generating || restoring || recoverable"
          @click="submit(question)"
        >
          {{ question }}
        </button>
      </div>
    </div>
  </section>
  <button
    v-if="enabled"
    type="button"
    class="assistant-launch"
    :class="{ 'is-inviting': inviting }"
    @click="open"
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
            <div
              class="assistant-question"
              data-assistant-source-type="assistant"
              data-assistant-source-title="用户提问"
            >
              {{ turn.question }}
            </div>
            <div class="assistant-answer">
              <small>✳ AI 向导</small>
              <AssistantReplyProgress
                :live-phases="progress?.requestId === turn.requestId ? progress.phases : undefined"
                :finished-phases="finishedProgress.get(turn)"
                :status="turn.status"
              />
              <AssistantTurnAnswer
                :text="turn.text"
                :sources="turn.sources ?? []"
                :titles="citationTitles"
                :streaming="isActiveTurnStatus(turn.status)"
                :show-caret="
                  Boolean(
                    progress?.requestId === turn.requestId &&
                    progress.phases.includes('output') &&
                    turn.text,
                  )
                "
                @navigate="close"
              />
              <p v-if="turn.status === 'interrupted'" class="assistant-status">
                已停止生成，已输出内容保留。
              </p>
              <p
                v-if="
                  turn.status === 'pending' &&
                  !progress?.phases.length &&
                  (generating || recovering)
                "
                class="assistant-status"
              >
                正在发送或确认受理。
              </p>
              <p v-if="turn.status === 'failed'" class="assistant-status">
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
              <small v-if="quote.truncated">选区超过 {{ quoteLimit }} 字，仅引用前段。</small>
            </div>
            <button aria-label="移除引用" @click="quote = undefined">×</button>
          </div>
          <p v-if="actionError || error" role="alert" class="assistant-status">
            {{ actionError || error }}
          </p>
          <div v-if="canStop || canCancelWait || canRetryRecovery" class="assistant-actions">
            <button v-if="canStop" class="stop-button" type="button" @click="stop">
              ■ 停止生成
            </button>
            <button v-else-if="canCancelWait" class="stop-button" type="button" @click="stop">
              取消等待
            </button>
            <button
              v-if="canRetryRecovery"
              class="stop-button"
              type="button"
              @click="retryRecovery"
            >
              重新确认状态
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
            /><button
              aria-label="发送对话问题"
              :disabled="generating || restoring || recoverable || clearing || !draft.trim()"
            >
              ↑
            </button>
          </form>
          <p
            v-if="quote && draft.trim()"
            :class="{ 'text-error': quotedLength > ASSISTANT_QUESTION_LIMIT }"
          >
            含引用 {{ quotedLength }} / {{ ASSISTANT_QUESTION_LIMIT }} 字
          </p>
          <p>{{ loggedIn ? '登录会话可在历史中恢复' : '匿名模式保留当前会话' }}</p>
        </div>
      </div>
      <div
        v-if="tools && drawerOpen"
        ref="selectionTools"
        class="selection-tools"
        role="toolbar"
        aria-label="选区 AI 操作"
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
    </dialog>
  </Teleport>
</template>

<style scoped>
.home-ask {
  display: grid;
  grid-template-columns: 1fr 1.15fr;
  gap: 32px;
  padding: 28px 30px;
  border: 1px solid var(--site-line);
  border-radius: 14px;
  background: var(--site-surface);
  margin-bottom: 34px;
}
.home-ask h2 {
  font-size: 25px;
  margin: 5px 0 7px;
  font-weight: 650;
}
.assistant-kicker {
  font-size: 10px;
  letter-spacing: 1px;
  color: var(--site-accent);
}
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
.assistant-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 11px;
}
.assistant-suggestions button {
  font-size: 11px;
  border: 1px solid var(--site-line);
  border-radius: 20px;
  padding: 5px 11px;
  color: var(--site-muted);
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
.assistant-suggestions button {
  transition:
    color 160ms ease,
    background-color 160ms ease,
    border-color 160ms ease;
}
.assistant-suggestions button:hover,
.assistant-suggestions button:focus-visible {
  color: var(--site-text);
  border-color: var(--site-accent);
  background: var(--site-bg-muted);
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
.assistant-question {
  padding: 12px 16px;
  margin-left: 30px;
  background: var(--site-bg-muted);
  border-radius: 12px;
}
.assistant-question blockquote {
  font-size: 12px;
  border-left: 2px solid var(--site-accent);
  padding-left: 10px;
  margin-bottom: 10px;
  max-height: 120px;
  overflow: auto;
}
.assistant-answer {
  padding-top: 22px;
}
.assistant-answer small {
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
@media (max-width: 800px) {
  .home-ask {
    grid-template-columns: 1fr;
    gap: 18px;
    padding: 22px;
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
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation: none !important;
    transition: none !important;
  }
}
</style>
