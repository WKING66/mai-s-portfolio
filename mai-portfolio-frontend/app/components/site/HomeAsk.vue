<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useSiteAssistant } from '../../composables/useSiteAssistant'
import { ASSISTANT_QUESTION_LIMIT } from '../../utils/site/assistantQuestion'

/**
 * 首页独立 AI 提问入口 CTA 区块，挂载于 app/pages/index.vue。
 * 复用 app.vue 持有的全局 useSiteAssistant() 单例；
 * 开关加载前保留透明等高占位避免开启态 CLS 跳动，确认关闭时通过网格行平滑收起不留空白空洞；
 * 原地切换账号/登出时自动清空草稿，等待/生成期间保持可预写、仅锁提交。
 */
const assistant = useSiteAssistant()
const homeQuestion = ref('')
const submitLocked = computed(
  () => assistant.generating.value || assistant.restoring.value || assistant.clearing.value,
)
const isCollapsed = computed(() => assistant.statusLoaded.value && !assistant.enabled.value)

watch(assistant.accountKey, () => {
  homeQuestion.value = ''
})

function submitHomeQuestion() {
  const question = homeQuestion.value.trim()
  if (!question || submitLocked.value) {
    return
  }
  homeQuestion.value = ''
  void assistant.submitFromEntry(question)
}

function askSuggestion(question: string) {
  if (submitLocked.value) {
    return
  }
  void assistant.submitFromEntry(question)
}
</script>

<template>
  <div
    class="home-ask-slot"
    :class="{ 'is-collapsed': isCollapsed }"
    :aria-hidden="!assistant.enabled.value || undefined"
    data-assistant-selection-ignore
  >
    <div class="home-ask-slot-inner">
      <section
        v-if="assistant.statusLoaded.value && assistant.enabled.value"
        class="home-ask"
        aria-labelledby="home-ask-title"
        @focusin="assistant.dismissInvitation"
        @pointerdown="assistant.dismissInvitation"
      >
        <div>
          <p class="assistant-kicker">站内 AI 向导</p>
          <h2 id="home-ask-title">从一个问题开始，认识我。</h2>
          <p class="assistant-lead">问问我的项目、笔记和学习路线。</p>
        </div>
        <div>
          <form class="assistant-form" @submit.prevent="submitHomeQuestion">
            <input
              v-model="homeQuestion"
              aria-label="向 AI 提问"
              placeholder="这个个人站是怎么做出来的？"
              :maxlength="ASSISTANT_QUESTION_LIMIT"
              required
            /><button aria-label="发送首页问题" :disabled="submitLocked">↗</button>
          </form>
          <div class="assistant-suggestions">
            <button
              v-for="question in ['介绍一下站主', '做过哪些项目？', '推荐一篇文章']"
              :key="question"
              type="button"
              :disabled="submitLocked"
              @click="askSuggestion(question)"
            >
              {{ question }}
            </button>
          </div>
        </div>
      </section>
      <div v-else class="home-ask home-ask-placeholder" aria-hidden="true" />
    </div>
  </div>
</template>

<style scoped>
.home-ask-slot {
  display: grid;
  grid-template-rows: 1fr;
  transition:
    grid-template-rows 200ms ease,
    opacity 180ms ease;
}
.home-ask-slot-inner {
  min-height: 0;
  overflow: hidden;
}
.home-ask-slot.is-collapsed {
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
.home-ask {
  display: grid;
  grid-template-columns: 0.9fr 1.25fr;
  align-items: center;
  gap: 4%;
  min-height: 152px;
  padding: 30px 0;
  border-block: 1px solid var(--site-line);
  border-inline: 0;
  border-radius: 0;
  background: none;
  box-shadow: none;
}
.home-ask-placeholder {
  border-color: transparent;
  background: transparent;
  pointer-events: none;
}
.home-ask h2 {
  font-size: 21px;
  margin: 6px 0;
  font-weight: 650;
  line-height: 1.35;
}
.assistant-lead {
  margin: 0;
  font-size: 14px;
  color: var(--site-muted);
}
.assistant-kicker {
  display: inline-flex;
  align-items: center;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--site-accent);
}
.assistant-kicker::before {
  content: '';
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: 10px;
  border-radius: 50%;
  background: var(--site-success);
  animation: home-ask-pulse 3s infinite;
}
@keyframes home-ask-pulse {
  50% {
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--site-success) 12%, transparent);
  }
}
.assistant-form {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 8px 18px;
  border: 1px solid var(--site-border-accented);
  border-radius: 30px;
  background: var(--site-surface);
  box-shadow:
    inset 0 2px 4px rgb(0 0 0 / 3%),
    var(--site-shadow);
  transition:
    border-color 0.2s ease,
    box-shadow 0.2s ease;
}
.assistant-form:focus-within {
  border-color: var(--site-accent);
  box-shadow: 0 0 0 3px var(--site-bg-accented);
}
.assistant-form input {
  flex: 1;
  min-width: 0;
  background: none;
  border: 0;
  padding: 4px 0;
  font: inherit;
  font-size: 14px;
  outline: none;
  color: var(--site-text);
}
.assistant-form input::placeholder {
  color: var(--site-muted);
}
.assistant-form button {
  width: 34px;
  height: 34px;
  display: inline-grid;
  place-items: center;
  background: var(--site-accent);
  color: var(--site-inverted);
  border-radius: 30px;
  font-weight: 700;
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 19%),
    var(--site-shadow);
  transition: background-color 0.2s ease;
}
.assistant-form button:hover:not(:disabled),
.assistant-form button:focus-visible:not(:disabled) {
  background: var(--site-primary-hover);
}
.assistant-form button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.assistant-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.assistant-suggestions button {
  font-size: 12px;
  border: 1px solid var(--site-line);
  border-radius: 30px;
  padding: 3px 12px;
  color: var(--site-muted);
  background: var(--site-surface);
  transition:
    color 160ms ease,
    border-color 160ms ease;
}
.assistant-suggestions button:hover,
.assistant-suggestions button:focus-visible {
  color: var(--site-accent);
  border-color: var(--site-accent);
}
@media (max-width: 860px) {
  .home-ask {
    grid-template-columns: 1fr;
    gap: 18px;
    min-height: 224px;
    padding: 22px 0;
  }
  .home-ask h2 {
    font-size: 19px;
  }
  .assistant-suggestions {
    gap: 6px;
  }
  .assistant-suggestions button {
    padding: 4px 10px;
  }
}
@container site (max-width: 760px) {
  .home-ask {
    grid-template-columns: 1fr;
    gap: 18px;
    min-height: 224px;
    padding: 22px 0;
  }
  .home-ask h2 {
    font-size: 19px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .home-ask-slot,
  .assistant-form,
  .assistant-form button,
  .assistant-suggestions button {
    transition: none;
  }
  .assistant-kicker::before {
    animation: none;
  }
}
</style>
