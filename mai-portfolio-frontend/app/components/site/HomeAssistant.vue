<script setup lang="ts">
import { defineAsyncComponent } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import { isOfflineFallbackCode } from '../../api/agentChat'
import { useAssistantCitations } from '../../composables/useAssistantCitations'
import {
  ASSISTANT_NETWORK_ERROR_MESSAGE,
  ASSISTANT_TIMEOUT_ERROR_MESSAGE,
  isActiveTurnStatus,
  useSiteAssistant,
  type SendTurnOutcome,
} from '../../composables/useSiteAssistant'
import { useFeedback } from '../../composables/useFeedback'
import { BLOG_PUBLIC_CACHE_PREFIX } from '../../constants/blogs'
import { createCitationTitleMap, hasVisibleBody } from '../../utils/site/assistantCitations'
import {
  ASSISTANT_MOBILE_BREAKPOINT,
  ASSISTANT_PANEL_DEFAULT_WIDTH,
  ASSISTANT_PANEL_MIN_WIDTH,
  SITE_ASSISTANT_DRAWER_EVENT,
  clampAssistantPanelWidth,
  readStoredAssistantPanelWidth,
  resolveCurrentConversationTitle,
  writeStoredAssistantPanelWidth,
} from '../../utils/site/assistantHistory'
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
 * 全局单实例站点 AI 向导（浮动入口、划词快捷栏与非阻塞并排侧边栏），统一由 app.vue 挂载。
 * 桌面端采用并排推挤模式（不锁主页面滚动、跨路由与来源跳转保持展开），移动端自动切换为底部抽屉。
 */
const props = withDefaults(
  defineProps<{
    name?: string
    githubUrl?: string | null
    email?: string | null
    showPendingLauncher?: boolean
    launcherSessionReady?: boolean
  }>(),
  {
    name: '站长',
    githubUrl: null,
    email: null,
    showPendingLauncher: false,
    launcherSessionReady: true,
  },
)
const assistantDisplayName = computed(() => props.name.trim() || '站长')
const nuxtApp = useNuxtApp()
// 侧边栏关闭或尚未产生对话时延迟加载历史菜单、提问气泡与进度条组件，避免将未使用的样式与脚本打入全站首屏入口；
// 与回答渲染器保持一致的容错策略：静态 ESM 分包失败（如发版后旧 hash 404）时展示降级内容并引导整页刷新恢复。
const historyMenuFailed = ref(false)
const AssistantHistoryMenu = defineAsyncComponent({
  loader: async () => {
    const module = await import('./AssistantHistoryMenu.vue')
    historyMenuFailed.value = false
    return module
  },
  onError(_error, _retry, fail) {
    historyMenuFailed.value = true
    fail()
  },
})
const progressRendererFailed = ref(false)
const AssistantReplyProgress = defineAsyncComponent({
  loader: async () => {
    const module = await import('./AssistantReplyProgress.vue')
    progressRendererFailed.value = false
    return module
  },
  onError(_error, _retry, fail) {
    progressRendererFailed.value = true
    fail()
  },
})
const questionRendererFailed = ref(false)
const AssistantTurnQuestion = defineAsyncComponent({
  loader: async () => {
    const module = await import('./AssistantTurnQuestion.vue')
    questionRendererFailed.value = false
    return module
  },
  onError(_error, _retry, fail) {
    questionRendererFailed.value = true
    fail()
  },
})
// 异步加载回答 Markdown 渲染器，未打开侧边栏或无回答时不把 Marked/DOMPurify/htmlparser2 拉入全站首屏；
// 静态 ESM 分包失败可能命中浏览器失败缓存或发版后旧 hash 404，降级纯文本展示并引导整页刷新恢复。
const answerRendererFailed = ref(false)
const AssistantTurnAnswer = defineAsyncComponent({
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
function reloadAnswerRenderer() {
  window.location.reload()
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
function onAnswerLayoutChange() {
  // 仅在用户处于贴底跟底态时随图表补间高度同步滚底，上翻阅读历史时绝不强拉。
  if (drawerOpen.value && follow.value) {
    jumpToLatest()
  }
}

function collectCachedPublicBlogTitles(): Record<string, string> {
  const titles = createCitationTitleMap()
  const cacheSources = [nuxtApp.payload?.data, nuxtApp.static?.data]

  function collectTitles(value: unknown) {
    if (!value || typeof value !== 'object' || !('data' in value)) {
      return
    }
    const data = value.data
    if (!data || typeof data !== 'object') {
      return
    }
    const items = (data as { items?: unknown }).items
    if (Array.isArray(items)) {
      for (const item of items) {
        collectTitle(item)
      }
    } else {
      collectTitle(data)
    }
  }

  function collectTitle(item: unknown) {
    if (!item || typeof item !== 'object') {
      return
    }
    const { slug, title } = item as { slug?: unknown; title?: unknown }
    if (typeof slug === 'string' && typeof title === 'string' && slug.trim() && title.trim()) {
      titles[slug.trim()] = title.trim()
    }
  }

  for (const bucket of cacheSources) {
    if (!bucket) {
      continue
    }
    for (const [cacheKey, value] of Object.entries(bucket)) {
      if (cacheKey.startsWith(BLOG_PUBLIC_CACHE_PREFIX)) {
        collectTitles(value)
      }
    }
  }
  return titles
}

const drawerOpen = ref(false)
// 首次打开抽屉后才挂载历史菜单，关闭后保留实例以维持筛选与展开状态。
const drawerActivated = ref(false)
const viewportWidth = ref(1280)
const isMobileViewport = computed(() => viewportWidth.value < ASSISTANT_MOBILE_BREAKPOINT)
const isResizing = ref(false)
const { titles: citationTitles, ensureTitles: ensureCitationTitles } = useAssistantCitations({
  initialTitles: collectCachedPublicBlogTitles(),
  active: drawerOpen,
})
const feedback = useFeedback()
const {
  enabled,
  statusLoaded,
  dailyQuota,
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
  conversationTitle,
  nextCursor,
  olderCursor,
  loadingOlder,
  loggedIn,
  accountKey,
  bootstrap,
  loadStatus,
  closeHistory,
  loadOlderTurns,
  sendWhenReady,
  stop,
  clearing,
  canClearContent,
  clearContent,
  newConversation,
  open: openConversation,
  loadHistory,
  registerDrawerHost,
} = useSiteAssistant()
const sessionReady = computed(() => props.launcherSessionReady !== false)
const canLaunch = computed(() => enabled.value && sessionReady.value)
const submitLocked = computed(
  () => !sessionReady.value || generating.value || restoring.value || clearing.value,
)
const stoppingRequestId = ref<string>()
const canAbortReply = computed(() => canStop.value || canCancelWait.value)
const isStoppingCurrent = computed(
  () =>
    Boolean(stoppingRequestId.value) &&
    stoppingRequestId.value === (latest.value?.requestId ?? '__active__'),
)
const abortActionLabel = computed(() => (canStop.value ? '停止生成' : '取消等待'))
const moreMenuOpen = ref(false)
const currentConversationTitle = computed(() =>
  resolveCurrentConversationTitle(
    histories.value,
    conversationId.value,
    turns.value,
    conversationTitle.value,
  ),
)

const clearTarget = ref<string>()
const actionError = ref('')
const historyMenu = useTemplateRef<{ close?: () => void }>('historyMenu')
const launchButton = useTemplateRef<HTMLButtonElement>('launchButton')
const panel = useTemplateRef<HTMLElement>('panel')
const log = useTemplateRef<HTMLElement>('log')
const input = useTemplateRef<HTMLTextAreaElement>('input')
const selectionToolsElement = useTemplateRef<HTMLElement>('selectionTools')
const draft = ref('')
const isInputComposing = ref(false)
const inviting = ref(false)
const ASSISTANT_INPUT_MAX_HEIGHT = 144

function supportsNativeFieldSizing(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('field-sizing', 'content')
  )
}

// 现代浏览器优先使用原生 CSS field-sizing: content 自动伸缩；不支持时按 scrollHeight 回退并限制最大高度。
function syncInputHeight() {
  const el = input.value
  if (!el?.style || supportsNativeFieldSizing()) {
    return
  }
  el.style.height = 'auto'
  const nextHeight = Math.min(el.scrollHeight, ASSISTANT_INPUT_MAX_HEIGHT)
  el.style.height = nextHeight > 0 ? `${nextHeight}px` : ''
  el.style.overflowY = el.scrollHeight > ASSISTANT_INPUT_MAX_HEIGHT ? 'auto' : 'hidden'
}

// Enter 发送、Shift+Enter 换行；中文等 IME 组合输入确认候选词时不误触发送。
function onInputKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey) {
    return
  }
  if (event.isComposing || isInputComposing.value || event.keyCode === 229) {
    return
  }
  event.preventDefault()
  void submit(draft.value, 'draft')
}

watch(draft, () => {
  void nextTick(syncInputHeight)
})

watch(conversationId, () => {
  clearTarget.value = undefined
  actionError.value = ''
  follow.value = true
  void nextTick(() => {
    if (drawerOpen.value && follow.value) {
      jumpToLatest()
    }
  })
})
// 原地登出或切换账号时清空当前草稿、引用与选区弹层，避免跨账号残留内容。
watch(accountKey, () => {
  draft.value = ''
  quote.value = undefined
  selectedText.value = ''
  selectedSource.value = undefined
  clearTarget.value = undefined
  actionError.value = ''
  moreMenuOpen.value = false
  historyMenu.value?.close?.()
  hideTools()
})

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

function onHistoryMenuOpen() {
  void manage(() => loadHistory())
}

function onSelectConversation(id: string) {
  void manage(() => openConversation(id))
}

function onLoadMoreHistory() {
  void manage(() => loadHistory(true))
}

function onLoadOlderTurns() {
  void manage(async () => {
    let anchor: { element: HTMLElement; top: number } | undefined
    await loadOlderTurns(() => {
      // 插入前记录原首轮的位置；请求期间用户仍可滚动，避免用过期的 scrollTop。
      const element = log.value?.querySelector<HTMLElement>('.assistant-turn')
      if (element) {
        anchor = { element, top: element.getBoundingClientRect().top }
      }
      follow.value = false
    })
    await nextTick()
    if (anchor?.element.isConnected && log.value) {
      // 对齐原轮次的视口位置，兼容浏览器已完成的部分滚动锚定。
      log.value.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
    }
  })
}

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
// 用户偏好宽度与当前视口安全限宽分离：临时缩窄窗口不覆盖用户拖拽值，恢复宽屏后自动回到偏好宽度。
const preferredDrawerWidth = ref(ASSISTANT_PANEL_DEFAULT_WIDTH)
const drawerWidth = computed(() =>
  clampAssistantPanelWidth(preferredDrawerWidth.value, viewportWidth.value),
)
const follow = ref(true)
const OLDER_TURNS_SCROLL_THRESHOLD = 96
let previousLogTop = 0
let previousOverflow = ''
let previousNuxtInert = false
let mobileBackgroundLocked = false
let opener: HTMLElement | null = null
let selectionFrame = 0
let selectionSequence = 0
let measuredToolsSize: { width: number; height: number } = { ...DEFAULT_SELECTION_TOOLS_SIZE }

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'

const canShowSelectionTools = computed(
  () =>
    sessionReady.value && Boolean(tools.value) && (!drawerOpen.value || !isMobileViewport.value),
)

const moreMenuItems = computed<DropdownMenuItem[]>(() => {
  const items: DropdownMenuItem[] = []
  if (!isMobileViewport.value) {
    items.push({
      label: `恢复默认宽度 (${ASSISTANT_PANEL_DEFAULT_WIDTH}px)`,
      icon: 'i-lucide-panel-right',
      disabled: preferredDrawerWidth.value === ASSISTANT_PANEL_DEFAULT_WIDTH,
      onSelect: resetWidth,
    })
  }
  items.push({
    label: clearing.value ? '正在清空…' : '清空当前对话内容',
    icon: 'i-lucide-trash-2',
    color: 'error',
    disabled: !canClearContent.value,
    onSelect: requestClearContent,
  })
  return items
})

function resolveBackgroundRoot(): HTMLElement | null {
  return typeof document.getElementById === 'function' ? document.getElementById('__nuxt') : null
}

function isFocusableElementVisible(element: HTMLElement): boolean {
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') {
    return false
  }
  return !element.closest('[hidden], [aria-hidden="true"]')
}

function isRestorableFocusTarget(element: HTMLElement | null): element is HTMLElement {
  if (
    !element ||
    element === document.body ||
    element === document.documentElement ||
    element.isConnected === false
  ) {
    return false
  }
  if ('disabled' in element && Boolean((element as HTMLButtonElement).disabled)) {
    return false
  }
  return isFocusableElementVisible(element)
}

function collectPanelFocusables(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    isFocusableElementVisible,
  )
}

function isFocusInsidePanel(): boolean {
  const active = document.activeElement
  return Boolean(panel.value && active instanceof Node && panel.value.contains(active))
}

function focusMobilePanelEntry() {
  if (!drawerOpen.value || !isMobileViewport.value || isFocusInsidePanel()) {
    return
  }
  if (isRestorableFocusTarget(input.value)) {
    input.value.focus({ preventScroll: true })
    return
  }
  if (panel.value) {
    collectPanelFocusables(panel.value)[0]?.focus({ preventScroll: true })
  }
}

// 移动端抽屉打开或桌面缩窄切入移动端时，锁滚动、置背景主树为 inert，并将丢失到 body/惰性区的焦点迁入抽屉。
function lockMobileBackground() {
  if (!mobileBackgroundLocked) {
    if (document.body?.style) {
      previousOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    const backgroundRoot = resolveBackgroundRoot()
    if (backgroundRoot) {
      previousNuxtInert = Boolean(backgroundRoot.inert)
      backgroundRoot.inert = true
    }
    mobileBackgroundLocked = true
  }
  void nextTick(focusMobilePanelEntry)
}

function unlockMobileBackground() {
  if (!mobileBackgroundLocked) {
    return
  }
  if (document.body?.style) {
    document.body.style.overflow = previousOverflow
  }
  const backgroundRoot = resolveBackgroundRoot()
  if (backgroundRoot) {
    backgroundRoot.inert = previousNuxtInert
  }
  mobileBackgroundLocked = false
}

// 同步桌面端并排推挤偏移与移动端背景约束：桌面端绝不锁主页面滚动或置 inert，移动端抽屉开启时才约束背景。
function syncLayoutOffset() {
  const rootStyle = document.documentElement?.style
  if (drawerOpen.value && !isMobileViewport.value) {
    rootStyle?.setProperty('--site-assistant-offset', `${drawerWidth.value}px`)
    unlockMobileBackground()
    return
  }
  rootStyle?.removeProperty('--site-assistant-offset')
  if (drawerOpen.value && isMobileViewport.value) {
    lockMobileBackground()
  } else {
    unlockMobileBackground()
  }
}

// 移动端抽屉内统一串联主面板与旧版浏览器 Teleport 出去的历史菜单，确保 Tab/Shift+Tab 能从菜单回到抽屉输入框。
function collectMobileFocusOrder(container: HTMLElement) {
  const panelFocusables = collectPanelFocusables(container)
  const active = document.activeElement
  const externalPopover =
    active instanceof Element ? active.closest<HTMLElement>('.assistant-history-popover') : null
  if (externalPopover && !container.contains(externalPopover)) {
    return {
      focusables: [...panelFocusables, ...collectPanelFocusables(externalPopover)],
      externalStartIndex: panelFocusables.length,
    }
  }
  return { focusables: panelFocusables, externalStartIndex: -1 }
}

function shouldWrapMobileFocus(
  currentIndex: number,
  total: number,
  externalStartIndex: number,
  shiftKey: boolean,
): boolean {
  if (shiftKey) {
    return currentIndex === 0 || currentIndex === externalStartIndex
  }
  return currentIndex === total - 1
}

// 移动端抽屉为模态对话框，在 document 级拦截 Tab / Shift+Tab（即使焦点掉在 body 上也能拉回抽屉内循环）。
function cycleMobileFocus(container: HTMLElement, shiftKey: boolean, event: KeyboardEvent) {
  const { focusables, externalStartIndex } = collectMobileFocusOrder(container)
  if (!focusables.length) {
    event.preventDefault()
    return
  }
  const active = document.activeElement
  const currentIndex = active instanceof HTMLElement ? focusables.indexOf(active) : -1
  if (currentIndex === -1) {
    event.preventDefault()
    ;(shiftKey ? focusables.at(-1)! : focusables[0]!).focus()
    return
  }
  const nextIndex = (currentIndex + (shiftKey ? -1 : 1) + focusables.length) % focusables.length
  if (shouldWrapMobileFocus(currentIndex, focusables.length, externalStartIndex, shiftKey)) {
    event.preventDefault()
    focusables[nextIndex]!.focus()
  }
}

function syncResizingAttr(active: boolean) {
  const dataset = document.documentElement?.dataset
  if (!dataset) {
    return
  }
  if (active) {
    dataset.assistantResizing = 'true'
  } else {
    delete dataset.assistantResizing
  }
}

function notifyDrawerState(open: boolean) {
  if (
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function' ||
    typeof CustomEvent !== 'function'
  ) {
    return
  }
  window.dispatchEvent(
    new CustomEvent(SITE_ASSISTANT_DRAWER_EVENT, {
      detail: { open, mobile: isMobileViewport.value },
    }),
  )
}

watch([drawerOpen, isMobileViewport], ([isOpen, mobile], [prevOpen, prevMobile]) => {
  if (isOpen !== prevOpen || (isOpen && mobile !== prevMobile)) {
    notifyDrawerState(isOpen)
  }
})

watch([drawerOpen, drawerWidth, isMobileViewport], () => {
  if (drawerOpen.value) {
    drawerActivated.value = true
  }
  syncLayoutOffset()
  if (drawerOpen.value) {
    void nextTick(syncInputHeight)
  }
})

function open() {
  if (!sessionReady.value) {
    return
  }
  dismissInvitation()
  if (!drawerOpen.value) {
    const active = document.activeElement
    opener = active instanceof HTMLElement && isRestorableFocusTarget(active) ? active : null
    drawerActivated.value = true
    drawerOpen.value = true
    void bootstrap()
  }
  syncLayoutOffset()
  void nextTick(() => {
    input.value?.focus({ preventScroll: true })
  })
}

function close() {
  if (!drawerOpen.value) {
    return
  }
  const shouldRestoreFocus = isMobileViewport.value || isFocusInsidePanel()
  const restoreTarget = opener
  opener = null
  drawerOpen.value = false
  closeHistory()
  clearTarget.value = undefined
  moreMenuOpen.value = false
  historyMenu.value?.close?.()
  syncLayoutOffset()
  if (isMobileViewport.value) {
    hideTools()
  }
  if (!shouldRestoreFocus) {
    return
  }
  // 原触发按钮在生成期间可能被禁用、卸载或本来是 body（如划词入口），此时回退聚焦重新可见的浮动入口按钮。
  if (isRestorableFocusTarget(restoreTarget)) {
    restoreTarget.focus({ preventScroll: true })
    return
  }
  void nextTick(() => {
    if (!drawerOpen.value && isRestorableFocusTarget(launchButton.value)) {
      launchButton.value.focus({ preventScroll: true })
    }
  })
}

// 方案 A：桌面并排推挤模式下点击回答来源或导览链接时在左侧跳转，右侧侧边栏保持打开不中断；
// 移动端底部抽屉覆盖主体视图，跳转时收起抽屉以便用户直接阅读目标文章。
function onSourceNavigate() {
  if (isMobileViewport.value) {
    close()
  }
}

function activeProgressFallbackLabel(requestId: string): string | null {
  const active = progress.value
  if (!active || active.requestId !== requestId) {
    return null
  }
  if (active.current) {
    return active.current.label
  }
  return active.stages.length > 0 ? '生成进度展示加载失败。' : null
}

function turnProgressFallbackLabel(turn: (typeof turns.value)[number]): string | null {
  const activeLabel = activeProgressFallbackLabel(turn.requestId)
  if (activeLabel) {
    return activeLabel
  }
  const saved = finishedProgress.get(turn)
  const hasSaved = Boolean(saved && saved.length > 0)
  return hasSaved || isActiveTurnStatus(turn.status) ? '生成进度展示加载失败。' : null
}

function jumpToLatest() {
  follow.value = true
  log.value?.scrollTo({ top: log.value.scrollHeight })
  previousLogTop = log.value?.scrollTop ?? 0
}
function trackScroll() {
  const element = log.value
  if (element) {
    follow.value = element.scrollHeight - element.clientHeight - element.scrollTop < 70
    // 只在向上浏览到顶部附近时请求，插入后恢复滚动位置不会继续触发下一页。
    const movingUp = element.scrollTop < previousLogTop
    previousLogTop = element.scrollTop
    if (
      movingUp &&
      element.scrollTop <= OLDER_TURNS_SCROLL_THRESHOLD &&
      olderCursor.value &&
      !loadingOlder.value &&
      !restoring.value &&
      !clearing.value
    ) {
      onLoadOlderTurns()
    }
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
  const ownerAccount = accountKey.value
  const contextQuote = source === 'external' ? undefined : quote.value
  actionError.value = ''
  follow.value = true
  clearSubmittedDraft(source, contextQuote)
  const outcome = await sendWhenReady(
    trimmedQuestion,
    contextQuote ? { quote: contextQuote.text, source: contextQuote.source } : undefined,
  )
  if (ownerAccount === accountKey.value) {
    restoreDraftAfterSend(outcome, question, contextQuote)
  }
}

function clearSubmittedDraft(
  source: 'draft' | 'external' | undefined,
  contextQuote?: AssistantPreparedQuote,
) {
  // 发送瞬间立即清空输入框与当前引用；等待/生成期间保持输入框可继续预写下一句。
  if (source === 'draft') {
    draft.value = ''
  }
  if (contextQuote && quote.value === contextQuote) {
    quote.value = undefined
  }
}

function restoreDraftAfterSend(
  outcome: SendTurnOutcome,
  question: string,
  contextQuote?: AssistantPreparedQuote,
) {
  if (outcome.status !== 'rolled_back' && outcome.status !== 'ignored') {
    return
  }
  // 提交被恢复流程拦住或超时回退时，只回填空白输入框，保留手头的新草稿。
  if (!draft.value) {
    draft.value = question
    quote.value ??= contextQuote
  }
  if (outcome.status === 'rolled_back' && !drawerOpen.value) {
    feedback.error(
      outcome.reason === 'timeout'
        ? ASSISTANT_TIMEOUT_ERROR_MESSAGE
        : ASSISTANT_NETWORK_ERROR_MESSAGE,
    )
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
// 防止停止请求提交瞬间重复触发；按当前轮次 requestId 绑定锁定，避免影响停止后立即发出的下一问。
async function handleStop() {
  if (!canAbortReply.value || isStoppingCurrent.value) {
    return
  }
  const targetRequestId = latest.value?.requestId ?? '__active__'
  stoppingRequestId.value = targetRequestId
  try {
    await stop()
  } finally {
    if (stoppingRequestId.value === targetRequestId) {
      stoppingRequestId.value = undefined
    }
  }
}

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
  const clamped = clampAssistantPanelWidth(value, viewportWidth.value)
  preferredDrawerWidth.value = clamped
  writeStoredAssistantPanelWidth(clamped)
}
function resetWidth() {
  preferredDrawerWidth.value = ASSISTANT_PANEL_DEFAULT_WIDTH
  writeStoredAssistantPanelWidth(ASSISTANT_PANEL_DEFAULT_WIDTH)
}
function resizeMove(event: PointerEvent) {
  if ((event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) {
    setWidth(window.innerWidth - event.clientX)
  }
}
function resizeStart(event: PointerEvent) {
  if (event.button === 0 && !isMobileViewport.value) {
    event.preventDefault()
    isResizing.value = true
    syncResizingAttr(true)
    hideTools()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  }
}
function resizeEnd() {
  if (!isResizing.value) {
    return
  }
  isResizing.value = false
  syncResizingAttr(false)
}
function resizeKey(event: KeyboardEvent) {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    setWidth(
      (panel.value?.getBoundingClientRect().width ?? drawerWidth.value) +
        (event.key === 'ArrowLeft' ? 40 : -40),
    )
  }
}
function currentViewportSize() {
  const base = resolveSelectionViewport(window, {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  })
  // 桌面并排推挤展开时按左侧可用阅读宽度钳制划词工具栏，防止工具栏越界覆盖到右侧 AI 侧边栏上。
  if (drawerOpen.value && !isMobileViewport.value) {
    return { ...base, width: Math.max(0, base.width - drawerWidth.value) }
  }
  return base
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
function handleEscapeKey(event: KeyboardEvent) {
  if (tools.value) {
    // 消费本次 Esc，避免同时关闭划词工具条与文章详情页的 Mermaid 放大层。
    event.preventDefault()
    hideTools()
  } else if (drawerOpen.value && isMobileViewport.value) {
    close()
  }
}
function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Tab') {
    if (drawerOpen.value && isMobileViewport.value && panel.value) {
      cycleMobileFocus(panel.value, event.shiftKey, event)
    }
    return
  }
  if (event.key === 'Escape' && !event.defaultPrevented) {
    handleEscapeKey(event)
  }
}
function onKeyUp(event: KeyboardEvent) {
  if (event.shiftKey && event.key.startsWith('Arrow')) {
    inspectSelection()
  }
}
function syncViewportMode() {
  viewportWidth.value = window.innerWidth
}
function onResize() {
  syncViewportMode()
  hideTools()
}
let unregisterHost: (() => void) | undefined
onMounted(() => {
  syncViewportMode()
  preferredDrawerWidth.value = readStoredAssistantPanelWidth()
  unregisterHost = registerDrawerHost({
    open,
    submit: (question) => submit(question, 'external'),
    dismissInvitation,
  })
  void loadStatus()
  void nextTick(syncInputHeight)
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
  if (drawerOpen.value) {
    notifyDrawerState(false)
  }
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
  document.documentElement?.style?.removeProperty('--site-assistant-offset')
  syncResizingAttr(false)
  unlockMobileBackground()
})
</script>

<template>
  <button
    v-if="enabled || (showPendingLauncher && !statusLoaded)"
    ref="launchButton"
    type="button"
    class="assistant-launch"
    :class="{ 'is-inviting': canLaunch && inviting, 'is-hidden': drawerOpen }"
    :aria-hidden="drawerOpen || undefined"
    :tabindex="drawerOpen ? -1 : undefined"
    :disabled="!canLaunch"
    :aria-label="!canLaunch ? '正在确认 AI 向导是否可用' : undefined"
    data-assistant-selection-ignore
    @click="open"
    @animationstart.self="onWelcomeAnimationStart"
    @animationend.self="$event.animationName.startsWith('launch-welcome') && dismissInvitation()"
  >
    <span
      v-if="canLaunch && inviting && !drawerOpen"
      class="assistant-launch-hint"
      aria-hidden="true"
      >想了解我？从这里问问</span
    >
    <span class="assistant-launch-icon" aria-hidden="true"><UIcon name="i-lucide-sparkles" /></span>
    <span>问问 AI</span><span aria-hidden="true">↗</span>
  </button>

  <Teleport v-if="enabled" to="body">
    <div
      v-if="canShowSelectionTools && tools"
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

    <div
      v-if="drawerOpen && isMobileViewport"
      class="assistant-mobile-scrim"
      aria-hidden="true"
      data-assistant-selection-ignore
      @click="close"
    />

    <aside
      ref="panel"
      class="assistant-drawer assistant-panel"
      :class="{
        'is-closed': !drawerOpen,
        'is-resizing': isResizing,
        'is-mobile': isMobileViewport,
      }"
      :style="!isMobileViewport ? { width: drawerWidth + 'px' } : undefined"
      :role="isMobileViewport ? 'dialog' : undefined"
      :aria-modal="isMobileViewport && drawerOpen ? 'true' : undefined"
      :aria-hidden="!drawerOpen || undefined"
      aria-label="AI 向导侧边栏"
      data-assistant-selection-ignore
    >
      <div
        v-if="!isMobileViewport"
        role="separator"
        tabindex="0"
        aria-label="调整 AI 侧边栏宽度"
        aria-orientation="vertical"
        :aria-valuenow="drawerWidth"
        :aria-valuemin="ASSISTANT_PANEL_MIN_WIDTH"
        title="拖拽调宽，双击恢复默认宽度"
        class="assistant-resize"
        @pointerdown="resizeStart"
        @pointermove="resizeMove"
        @pointerup="resizeEnd"
        @pointercancel="resizeEnd"
        @lostpointercapture="resizeEnd"
        @keydown="resizeKey"
        @dblclick="resetWidth"
      />
      <div class="assistant-chat">
        <header class="assistant-head">
          <AssistantHistoryMenu
            v-if="loggedIn && drawerActivated && !historyMenuFailed"
            ref="historyMenu"
            :histories="histories"
            :conversation-id="conversationId"
            :current-title="currentConversationTitle"
            :next-cursor="nextCursor"
            :disabled="submitLocked"
            @open-menu="onHistoryMenuOpen"
            @select="onSelectConversation"
            @load-more="onLoadMoreHistory"
            @new-conversation="startConversation"
          />
          <div
            v-else-if="loggedIn && drawerActivated && historyMenuFailed"
            class="assistant-head-fallback"
            role="status"
          >
            <span>历史菜单加载失败</span>
            <button type="button" @click="reloadAnswerRenderer">刷新恢复</button>
          </div>
          <div v-else class="assistant-head-title">
            <span class="assistant-head-mark" aria-hidden="true">
              <UIcon name="i-lucide-sparkles" class="size-4" />
            </span>
            <strong id="assistant-title">{{ assistantDisplayName }}的 AI 向导</strong>
          </div>

          <div class="assistant-head-actions">
            <button
              v-if="loggedIn"
              type="button"
              class="assistant-icon-btn"
              title="新建对话"
              aria-label="新建对话"
              :disabled="submitLocked"
              @click="startConversation"
            >
              <UIcon name="i-lucide-plus" class="size-4" />
            </button>
            <UDropdownMenu
              v-model:open="moreMenuOpen"
              :modal="false"
              :items="moreMenuItems"
              :content="{ align: 'end', sideOffset: 6 }"
              :ui="{ content: 'z-[80] w-48 rounded-xl p-1' }"
            >
              <button
                type="button"
                class="assistant-icon-btn"
                title="更多选项"
                aria-label="更多选项"
              >
                <UIcon name="i-lucide-ellipsis" class="size-4" />
              </button>
            </UDropdownMenu>
            <button
              type="button"
              class="assistant-icon-btn"
              title="收起侧边栏"
              aria-label="关闭 AI 向导"
              @click="close"
            >
              <UIcon name="i-lucide-x" class="size-4" />
            </button>
          </div>
        </header>

        <div
          v-if="clearTarget && clearTarget === conversationId"
          class="assistant-clear-confirm"
          role="group"
          aria-label="确认清空聊天内容"
        >
          <p>清空后，本会话的问答将无法恢复，也不会用于后续回复。会话与已用次数会保留。</p>
          <div class="assistant-clear-confirm-btns">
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
            <p>你可以边浏览左侧页面或划词摘录，边在这里继续追问。资料不足时，回答会说明限制。</p>
          </div>
          <UButton
            v-if="olderCursor"
            size="sm"
            color="neutral"
            variant="outline"
            :loading="loadingOlder"
            :disabled="restoring || clearing"
            @click="onLoadOlderTurns"
          >
            加载更早的对话
          </UButton>
          <article v-for="turn in turns" :key="turn.requestId" class="assistant-turn">
            <AssistantTurnQuestion v-if="!questionRendererFailed" :raw-question="turn.question" />
            <div
              v-else
              class="assistant-question-fallback"
              data-assistant-source-type="assistant"
              data-assistant-source-title="用户提问"
            >
              <p class="assistant-question-plain">{{ turn.question }}</p>
              <div class="assistant-answer-fallback-bar" role="status">
                <span>提问组件加载失败，已切换为纯文本展示。</span>
                <button type="button" @click="reloadAnswerRenderer">刷新页面恢复</button>
              </div>
            </div>
            <div class="assistant-answer">
              <small>✳ AI 向导</small>
              <AssistantReplyProgress
                v-if="!progressRendererFailed"
                :active-progress="progress?.requestId === turn.requestId ? progress : undefined"
                :finished-stages="finishedProgress.get(turn)"
                :status="turn.status"
              />
              <div
                v-else-if="turnProgressFallbackLabel(turn)"
                class="assistant-answer-fallback-bar assistant-progress-fallback"
                role="status"
              >
                <span>{{ turnProgressFallbackLabel(turn) }}</span>
                <button type="button" @click="reloadAnswerRenderer">刷新页面恢复</button>
              </div>
              <AssistantTurnAnswer
                v-if="drawerOpen && !answerRendererFailed"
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
                @navigate="onSourceNavigate"
                @layout-change="onAnswerLayoutChange"
                @reload-renderer="reloadAnswerRenderer"
              />
              <div v-else-if="drawerOpen && answerRendererFailed" class="assistant-answer-fallback">
                <p v-if="hasVisibleBody(turn.text)" class="assistant-answer-plain">
                  {{ turn.text }}
                </p>
                <div class="assistant-answer-fallback-bar" role="status">
                  <span>富文本渲染加载失败，已切换为纯文本展示。</span>
                  <button type="button" @click="reloadAnswerRenderer">刷新页面恢复</button>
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
                  <NuxtLink to="/blog" @click="onSourceNavigate">文章</NuxtLink>
                  <NuxtLink to="/#projects" @click="onSourceNavigate">项目</NuxtLink>
                  <NuxtLink to="/#contact" @click="onSourceNavigate">联系</NuxtLink>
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

        <button v-if="!follow" type="button" class="latest-button" @click="jumpToLatest">
          回到最新回复 ↓
        </button>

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
            <button
              type="button"
              class="assistant-quote-remove"
              aria-label="移除引用"
              @click="quote = undefined"
            >
              ×
            </button>
          </div>
          <p v-if="actionError || error" role="alert" class="assistant-status">
            {{ actionError || error }}
          </p>
          <form class="assistant-form" @submit.prevent="submit(draft, 'draft')">
            <textarea
              ref="input"
              v-model="draft"
              rows="1"
              aria-label="继续提问"
              :placeholder="quote ? '关于所选内容，你想了解什么？' : '继续提问，或在左侧划词追问…'"
              :maxlength="ASSISTANT_QUESTION_LIMIT"
              required
              @keydown="onInputKeydown"
              @compositionstart="isInputComposing = true"
              @compositionend="isInputComposing = false"
            />
            <button
              v-if="canAbortReply"
              type="button"
              class="assistant-form-action is-stop"
              :aria-label="abortActionLabel"
              :title="abortActionLabel"
              :disabled="isStoppingCurrent"
              @click="handleStop"
            >
              <span class="assistant-stop-icon" aria-hidden="true" />
            </button>
            <button
              v-else
              type="submit"
              class="assistant-form-action"
              aria-label="发送对话问题"
              title="发送对话问题"
              :disabled="submitLocked || !draft.trim()"
            >
              ↑
            </button>
          </form>
          <p v-if="dailyQuota" role="status">
            每日对话额度剩余 {{ dailyQuota.remaining }} / {{ dailyQuota.limit }} 次（滚动 24 小时）
          </p>
          <p>{{ loggedIn ? '已登录 · 会话可在顶部历史菜单切换' : '匿名模式保留当前会话' }}</p>
        </div>
      </div>
    </aside>
  </Teleport>
</template>

<style scoped>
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
  padding: 10px 17px 10px 10px;
  border: 1px solid color-mix(in srgb, var(--site-accent) 40%, var(--site-text));
  border-radius: 999px;
  box-shadow: var(--site-shadow);
  transition:
    transform 180ms ease,
    opacity 180ms ease,
    box-shadow 180ms ease;
}
.assistant-launch.is-hidden {
  opacity: 0;
  pointer-events: none;
  transform: translateY(12px) scale(0.95);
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
  width: 28px;
  height: 28px;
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
.assistant-launch:hover:not(:disabled),
.assistant-launch:focus-visible {
  transform: translateY(-2px);
  box-shadow: 0 7px 24px color-mix(in srgb, var(--site-accent) 25%, transparent);
}
@keyframes launch-welcome {
  0% {
    /* 开关确认时才播放邀请动画，第一帧保持可见，避免再次隐藏已绘制的入口。 */
    opacity: 1;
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

.assistant-mobile-scrim {
  position: fixed;
  inset: 0;
  z-index: 38;
  background: rgb(0 0 0 / 28%);
}

/* 桌面端并排停靠侧边栏：展开态使用 transform: none 避免为旧版浏览器回退的 fixed 菜单建立新包含块。 */
.assistant-panel {
  position: fixed;
  inset: 0 0 0 auto;
  z-index: 40;
  height: 100dvh;
  max-height: 100dvh;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  background: var(--site-surface);
  color: var(--site-text);
  border-left: 1px solid var(--site-line);
  transform: none;
  transition:
    transform 240ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease;
}
.assistant-panel.is-resizing {
  transition: none;
}
.assistant-panel.is-closed {
  transform: translateX(104%);
  opacity: 0;
  pointer-events: none;
  visibility: hidden;
}

/* 移动端底部滑出面板 */
.assistant-panel.is-mobile {
  inset: auto 0 0 0;
  width: 100%;
  height: 82dvh;
  max-height: 82dvh;
  border-left: 0;
  border-top: 1px solid var(--site-line);
  border-radius: 20px 20px 0 0;
  box-shadow: 0 -16px 42px rgb(0 0 0 / 22%);
  transform: none;
}
.assistant-panel.is-mobile.is-closed {
  transform: translateY(105%);
}

.assistant-resize {
  position: absolute;
  inset: 0 auto 0 -5px;
  width: 10px;
  cursor: ew-resize;
  touch-action: none;
  z-index: 12;
  display: grid;
  place-items: center;
}
.assistant-resize::after {
  content: '';
  width: 3px;
  height: 44px;
  border-radius: 99px;
  background: transparent;
  transition: background-color 150ms ease;
}
.assistant-resize:hover::after,
.assistant-resize:focus-visible::after,
.assistant-panel.is-resizing .assistant-resize::after {
  background: var(--site-accent);
}

.assistant-chat {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  flex: 1;
}

/* 精简单行 54px 头部（对标 Chrome Gemini 侧边栏） */
.assistant-head {
  height: 54px;
  padding: 0 12px 0 14px;
  border-bottom: 1px solid var(--site-line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
  background: var(--site-surface);
}
.assistant-head-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 650;
  color: var(--site-text);
}
.assistant-head-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.assistant-head-mark {
  display: inline-grid;
  place-items: center;
  color: var(--site-accent);
  flex-shrink: 0;
}
.assistant-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.assistant-icon-btn {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  display: inline-grid;
  place-items: center;
  color: var(--site-muted);
  transition:
    background-color 150ms ease,
    color 150ms ease;
}
.assistant-icon-btn:hover:not(:disabled),
.assistant-icon-btn:focus-visible:not(:disabled) {
  background: var(--site-bg-muted);
  color: var(--site-text);
}
.assistant-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.assistant-clear-confirm {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  background: color-mix(in srgb, var(--site-error) 8%, var(--site-surface));
  border-bottom: 1px solid color-mix(in srgb, var(--site-error) 28%, var(--site-line));
  font-size: 12.5px;
  flex-shrink: 0;
}
.assistant-clear-confirm p {
  margin: 0;
  line-height: 1.5;
  color: var(--site-text);
}
.assistant-clear-confirm-btns {
  display: flex;
  gap: 8px;
}

.assistant-log {
  overflow-y: auto;
  flex: 1 1 auto;
  min-height: 0;
  padding: 18px 16px 20px;
  overscroll-behavior: contain;
  background: var(--site-bg);
}
.assistant-welcome {
  padding: 10px 4px 12px;
}
.assistant-welcome span {
  color: var(--site-accent);
  font-size: 22px;
  line-height: 1;
}
.assistant-welcome h2 {
  font-size: 20px;
  font-weight: 700;
  margin: 10px 0 6px;
}
.assistant-welcome p {
  font-size: 13px;
  line-height: 1.65;
  color: var(--site-muted);
}
.assistant-turn {
  margin-top: 20px;
  font-size: 13.5px;
}
.assistant-answer {
  padding-top: 16px;
}
.assistant-answer > small {
  display: block;
  margin-bottom: 0.25rem;
  font-size: 11px;
  font-weight: 600;
  color: var(--site-accent);
}

.latest-button {
  align-self: center;
  font-size: 12px;
  font-weight: 600;
  color: var(--site-accent);
  padding: 6px 12px;
}

.assistant-bottom {
  padding: 10px 14px 12px;
  border-top: 1px solid var(--site-line);
  background: var(--site-surface);
  flex-shrink: 0;
}
.assistant-bottom > p {
  font-size: 11px;
  color: var(--site-muted);
  text-align: center;
  margin: 7px 0 0;
}
.assistant-quote {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  border-left: 2.5px solid var(--site-accent);
  border-radius: 0 8px 8px 0;
  background: var(--site-bg-muted);
  padding: 7px 10px;
  margin-bottom: 8px;
  font-size: 12px;
}
.assistant-quote-content {
  display: grid;
  min-width: 0;
  flex: 1;
  gap: 3px;
}
.assistant-quote-source {
  font-size: 11px;
  color: var(--site-accent);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.assistant-quote-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 76px;
  overflow-y: auto;
  color: var(--site-muted);
}
.assistant-quote-remove {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-grid;
  place-items: center;
  color: var(--site-muted);
  flex-shrink: 0;
}
.assistant-quote-remove:hover {
  background: var(--site-bg-accented);
  color: var(--site-text);
}

.assistant-form {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  border: 1px solid var(--site-border-accented);
  padding: 5px 6px 5px 12px;
  border-radius: 12px;
  background: var(--site-bg);
  transition:
    border-color 150ms ease,
    box-shadow 150ms ease;
}
.assistant-form:focus-within {
  border-color: var(--site-accent);
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--site-accent) 18%, transparent);
}
.assistant-form textarea {
  flex: 1;
  min-width: 0;
  width: 100%;
  background: none;
  border: 0;
  padding: 6px 0;
  margin: 0;
  font: inherit;
  font-size: 13px;
  line-height: 1.55;
  outline: none;
  color: var(--site-text);
  resize: none;
  field-sizing: content;
  height: auto;
  min-height: 32px;
  max-height: 144px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.assistant-form button {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--site-accent);
  color: var(--site-inverted);
  display: inline-grid;
  place-items: center;
  font-weight: 700;
  flex-shrink: 0;
  transition:
    background-color 150ms ease,
    opacity 150ms ease;
}
.assistant-form button:hover:not(:disabled) {
  background: var(--site-primary-hover);
}
.assistant-form-action:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 2px;
}
.assistant-form-action.is-stop {
  background: var(--site-text);
  color: var(--site-bg);
}
.assistant-form-action.is-stop:hover:not(:disabled) {
  background: color-mix(in srgb, var(--site-text) 85%, var(--site-bg));
}
.assistant-stop-icon {
  width: 10px;
  height: 10px;
  border-radius: 2.5px;
  background: currentColor;
}
.assistant-form button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.assistant-offline {
  margin: 0.5rem 0;
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--site-line);
  border-radius: 0.625rem;
  background: var(--site-surface);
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
  font-size: 11.5px;
  color: var(--site-muted);
  margin: 10px 0;
}

.selection-tools {
  position: fixed;
  z-index: 60;
  box-sizing: border-box;
  display: flex;
  flex-wrap: wrap;
  max-inline-size: calc(100% - 16px);
  padding: 4px;
  border: 1px solid color-mix(in srgb, var(--site-accent) 35%, var(--site-line));
  border-radius: 10px;
  background: var(--site-surface);
  color: var(--site-text);
  box-shadow: 0 14px 36px rgb(24 44 40 / 12%);
}
.selection-tools button {
  min-inline-size: 24px;
  min-block-size: 24px;
  font-size: 12px;
  font-weight: 600;
  padding: 6px 10px;
  border-radius: 7px;
  transition:
    background-color 140ms ease,
    color 140ms ease;
}
.selection-tools button:hover,
.selection-tools button:focus-visible {
  background: color-mix(in srgb, var(--site-accent) 12%, var(--site-surface));
  color: var(--site-accent);
}
.selection-tools button:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 2px;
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
.assistant-head-fallback {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  color: var(--site-muted);
}
.assistant-head-fallback button {
  padding: 2px 8px;
  border: 1px solid var(--site-line);
  border-radius: 999px;
  color: var(--site-accent);
  font-weight: 600;
  flex-shrink: 0;
}
.assistant-head-fallback button:hover,
.assistant-head-fallback button:focus-visible {
  border-color: var(--site-accent);
  background: var(--site-bg-accented);
}
.assistant-question-fallback {
  display: grid;
  gap: 8px;
  padding: 12px 16px;
  margin-left: 30px;
  background: var(--site-bg-muted);
  border-radius: 12px;
}
.assistant-question-plain {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.65;
}
.assistant-progress-fallback {
  margin-bottom: 6px;
}

@media (max-width: 600px) {
  .assistant-launch {
    right: 16px;
    bottom: 16px;
    padding: 9px 14px 9px 9px;
    font-size: 12.5px;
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
