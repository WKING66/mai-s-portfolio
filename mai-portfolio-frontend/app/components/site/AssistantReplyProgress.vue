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
})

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
  <div v-if="isLive && liveStage" class="reply-progress-live">
    <progress class="reply-progress-spinner" aria-hidden="true" />
    <span class="reply-progress-live-text" role="status" aria-live="polite" aria-atomic="true">
      <Transition name="reply-progress-swap" mode="out-in">
        <span :key="liveStage.kind" class="reply-progress-label">{{ liveStage.label }}</span>
      </Transition>
    </span>
  </div>
  <details v-else-if="stages.length" class="reply-progress-summary">
    <summary>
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
.reply-progress-live {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  max-width: 100%;
  min-height: 1.75rem;
  margin: 0.5rem 0 0.25rem;
  padding: 0.125rem 0.625rem 0.125rem 0.45rem;
  border: 1px solid color-mix(in srgb, var(--site-line) 85%, transparent);
  border-radius: 999px;
  background: var(--site-bg-muted);
  color: var(--site-muted);
  font-size: 0.78125rem;
  line-height: 1.4;
}

progress.reply-progress-spinner:indeterminate::-webkit-progress-bar,
progress.reply-progress-spinner:indeterminate::-webkit-progress-value,
progress.reply-progress-spinner:indeterminate::-moz-progress-bar,
progress.reply-progress-spinner:indeterminate::slider-fill {
  display: none;
  background: none;
}

progress.reply-progress-spinner:indeterminate {
  --size: 0.8125rem;
  --thickness: 1.75px;
  --spinner-color: var(--site-accent);
  --track-color: color-mix(in srgb, var(--site-accent) 22%, transparent);
  --spinner-duration: 1.05s;
  --_used-spinner-duration: var(--spinner-duration);

  flex: none;
  width: var(--size);
  height: var(--size);
  border-radius: 50%;
  appearance: none;
  background: conic-gradient(from 90deg, var(--spinner-color) 120deg, transparent 0)
    var(--track-color);
  animation: reply-progress-spin var(--_used-spinner-duration) linear infinite;
}

@supports (background-clip: border-area) {
  progress.reply-progress-spinner:indeterminate {
    background-clip: border-area;
    border: var(--thickness) solid transparent;
    background-origin: border-box;
  }
}

@supports not (background-clip: border-area) {
  progress.reply-progress-spinner:indeterminate {
    --clip-boundary: calc(100% - var(--thickness));
    mask-image: radial-gradient(
      farthest-side,
      transparent var(--clip-boundary),
      black var(--clip-boundary)
    );
    border: 0;
  }
}

@media (forced-colors: active) {
  progress.reply-progress-spinner:indeterminate {
    forced-color-adjust: none;
    --spinner-color: CanvasText;
    --track-color: Canvas;
  }
}

@media (prefers-reduced-motion: reduce) {
  progress.reply-progress-spinner:indeterminate {
    --_used-spinner-duration: 6s;
  }
}

.reply-progress-live-text {
  display: inline-flex;
  min-width: 0;
  overflow: hidden;
}

.reply-progress-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reply-progress-summary {
  width: fit-content;
  max-width: 100%;
  margin: 0.45rem 0 0.25rem;
  color: var(--site-muted);
  font-size: 0.78125rem;
  line-height: 1.45;
}

.reply-progress-summary summary {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  max-width: 100%;
  min-height: 1.75rem;
  padding: 0.125rem 0.45rem 0.125rem 0.35rem;
  border-radius: 0.375rem;
  list-style: none;
  cursor: pointer;
  transition:
    background-color 140ms ease,
    color 140ms ease;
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
    transition:
      opacity 140ms ease,
      translate 140ms ease;
  }

  .reply-progress-swap-enter-from {
    opacity: 0;
    translate: 0 3px;
  }

  .reply-progress-swap-leave-to {
    opacity: 0;
    translate: 0 -3px;
  }
}

@keyframes reply-progress-spin {
  to {
    rotate: 1turn;
  }
}
</style>
