<script setup lang="ts">
import { isActiveTurnStatus } from '../../api/agentChat'
import type { ChatProgressKind, ChatPublicProgress, TurnStatus } from '../../api/agentChat'
import type { ActiveTurnProgress } from '../../composables/useSiteAssistant'

/**
 * 站内助手单轮回复的公开进度展示：
 * - 首字正文前：展示简洁的单行动态状态条，实时平滑更新当前阶段文案与轻量加载指示；
 * - 首字正文到达、断线恢复已进入正文或回复结束时：自动折叠为紧凑摘要，可按需展开回看；
 * - 无公开进度事件时不渲染多余空白占位，停止/出错/超时后干净结束动态指示。
 */
const props = defineProps<{
  activeProgress?: ActiveTurnProgress
  finishedStages?: ChatPublicProgress[]
  status: TurnStatus
}>()

const SUMMARY_STEP_LABELS: Readonly<Record<ChatProgressKind, string>> = {
  queued: '排队等待',
  thinking: '思考问题',
  tool: '检索站内文章',
}

const BRIEF_STEP_LABELS: Readonly<Record<ChatProgressKind, string>> = {
  queued: '排队',
  thinking: '思考',
  tool: '站内检索',
}

const isLive = computed(() =>
  Boolean(
    isActiveTurnStatus(props.status) &&
    props.activeProgress &&
    !props.activeProgress.outputStarted &&
    props.activeProgress.current,
  ),
)

const liveStage = computed(() => (isLive.value ? (props.activeProgress?.current ?? null) : null))

const stages = computed(() => props.activeProgress?.stages ?? props.finishedStages ?? [])

const summaryText = computed(() => {
  const list = stages.value
  if (!list.length) {
    return ''
  }
  if (props.status === 'interrupted' || props.status === 'failed') {
    const prefix = props.status === 'interrupted' ? '已停止' : '未完成'
    const brief = list.map((stage) => BRIEF_STEP_LABELS[stage.kind]).join(' · ')
    return `${prefix} · ${brief}`
  }
  return completedSummary(list)
})

function completedSummary(list: ChatPublicProgress[]) {
  const kinds = new Set(list.map((stage) => stage.kind))
  if (kinds.has('thinking') && kinds.has('tool')) {
    return '已思考并检索站内文章'
  }
  if (kinds.has('tool')) {
    return '已检索站内文章'
  }
  if (kinds.has('thinking')) {
    return '已完成思考'
  }
  return '已完成排队'
}

const summaryIcon = computed(() => {
  if (props.status === 'interrupted') {
    return 'i-lucide-minus'
  }
  if (props.status === 'failed') {
    return 'i-lucide-circle-alert'
  }
  return 'i-lucide-check'
})

const summarySteps = computed(() =>
  stages.value.map((stage) => ({
    kind: stage.kind,
    label: SUMMARY_STEP_LABELS[stage.kind],
  })),
)
</script>

<template>
  <div v-if="isLive && liveStage" class="reply-progress-live reply-progress-row">
    <span class="reply-progress-dot-slot" aria-hidden="true">
      <span class="reply-progress-dot" />
    </span>
    <span class="reply-progress-live-text" role="status" aria-live="polite" aria-atomic="true">
      <Transition name="reply-progress-swap" type="transition">
        <span :key="liveStage.kind" class="reply-progress-label">{{ liveStage.label }}</span>
      </Transition>
    </span>
  </div>
  <details v-else-if="stages.length" class="reply-progress-summary">
    <summary class="reply-progress-row">
      <UIcon
        class="reply-progress-status-icon"
        :class="`is-${status}`"
        :name="summaryIcon"
        aria-hidden="true"
      />
      <span class="reply-progress-summary-text">{{ summaryText }}</span>
      <UIcon class="reply-progress-chevron" name="i-lucide-chevron-right" aria-hidden="true" />
    </summary>
    <ol class="reply-progress-steps" aria-label="本次回答过程">
      <li v-for="step in summarySteps" :key="step.kind">
        {{ step.label }}
      </li>
    </ol>
  </details>
</template>

<style scoped>
.reply-progress-live,
.reply-progress-summary {
  width: fit-content;
  max-width: 100%;
  margin: 0 0 0.25rem;
  color: var(--site-muted);
  font-size: 0.78125rem;
  line-height: 1.4;
}

.reply-progress-row {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  min-height: 1.75rem;
}

.reply-progress-dot-slot {
  display: grid;
  flex: 0 0 1em;
  place-items: center;
}

.reply-progress-dot {
  width: 0.375rem;
  height: 0.375rem;
  border-radius: 50%;
  background-color: var(--site-accent);
}

.reply-progress-live-text {
  display: inline-grid;
  min-width: 0;
  overflow: hidden;
}

.reply-progress-label {
  grid-area: 1 / 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reply-progress-summary summary {
  border-radius: 0.375rem;
  list-style: none;
  cursor: pointer;
}

.reply-progress-summary summary::-webkit-details-marker {
  display: none;
}

.reply-progress-summary summary:hover,
.reply-progress-summary summary:focus-visible {
  color: var(--site-accent);
  background: var(--site-bg-muted);
}

.reply-progress-summary summary:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 2px;
}

.reply-progress-status-icon,
.reply-progress-chevron {
  flex: none;
}

.reply-progress-status-icon {
  width: 1em;
  height: 1em;
  color: var(--site-accent);
}

.reply-progress-status-icon.is-interrupted {
  color: var(--site-muted);
}

.reply-progress-status-icon.is-failed {
  color: var(--site-cite);
}

.reply-progress-summary-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reply-progress-summary[open] .reply-progress-chevron {
  rotate: 90deg;
}

.reply-progress-summary::details-content {
  interpolate-size: allow-keywords;
  overflow: clip;
  contain: layout;
}

.reply-progress-summary:not([open])::details-content {
  block-size: 0;
}

.reply-progress-steps {
  list-style: none;
  margin: 0.2rem 0 0.4rem 0.65rem;
  padding: 0;
}

.reply-progress-steps li {
  position: relative;
  border-inline-start: 1px solid var(--site-line);
  padding: 0.18rem 0.75rem 0.24rem;
}

.reply-progress-steps li::before {
  position: absolute;
  inset-inline-start: -0.21rem;
  inset-block-start: 0.56rem;
  width: 0.36rem;
  height: 0.36rem;
  border-radius: 50%;
  background: color-mix(in srgb, var(--site-accent) 70%, var(--site-muted));
  content: '';
}

@media (prefers-reduced-motion: no-preference) {
  .reply-progress-dot {
    animation: reply-progress-breathe 1.8s ease-in-out infinite;
  }

  .reply-progress-summary summary {
    animation: reply-progress-summary-in 140ms ease-out;
    transition:
      background-color 140ms ease,
      color 140ms ease;
  }

  @supports (background-clip: text) {
    .reply-progress-label {
      background-image: linear-gradient(
        105deg,
        var(--site-muted) 36%,
        var(--site-text) 50%,
        var(--site-muted) 64%
      );
      background-size: 240% 100%;
      background-clip: text;
      color: transparent;
      animation: reply-progress-shimmer 2.8s linear infinite;
    }
  }

  .reply-progress-chevron {
    transition: rotate 160ms ease;
  }

  .reply-progress-summary::details-content {
    transition: block-size, content-visibility, display;
    transition-duration: 0.2s;
    transition-timing-function: ease-in-out;
    transition-behavior: allow-discrete;
  }

  .reply-progress-swap-enter-active,
  .reply-progress-swap-leave-active {
    transition: opacity 120ms ease;
  }

  .reply-progress-swap-enter-from,
  .reply-progress-swap-leave-to {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .reply-progress-dot,
  .reply-progress-label {
    animation: none;
  }

  .reply-progress-label {
    color: var(--site-muted);
  }
}

@media (forced-colors: active) {
  .reply-progress-dot {
    forced-color-adjust: none;
    background-color: CanvasText;
  }

  .reply-progress-label {
    background-image: none;
    color: CanvasText;
    animation: none;
  }
}

@keyframes reply-progress-breathe {
  50% {
    opacity: 0.65;
    scale: 1.18;
  }
}

@keyframes reply-progress-shimmer {
  from {
    background-position: 100% 50%;
  }

  to {
    background-position: 0 50%;
  }
}

@keyframes reply-progress-summary-in {
  from {
    opacity: 0.65;
  }
}
</style>
