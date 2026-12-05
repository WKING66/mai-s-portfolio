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
          <p class="assistant-kicker">● AMAI / AI GUIDE</p>
          <h2 id="home-ask-title">从一个问题开始，认识我。</h2>
          <p class="text-muted text-sm">关于我的项目、笔记和学习路线，问问站内向导。</p>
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
  margin-bottom: 34px;
  transition:
    grid-template-rows 200ms ease,
    margin-bottom 200ms ease,
    opacity 180ms ease;
}
.home-ask-slot-inner {
  min-height: 0;
  overflow: hidden;
}
.home-ask-slot.is-collapsed {
  grid-template-rows: 0fr;
  margin-bottom: 0;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
.home-ask {
  display: grid;
  grid-template-columns: 1fr 1.15fr;
  gap: 32px;
  min-height: 152px;
  padding: 28px 30px;
  border: 1px solid var(--site-line);
  border-radius: 14px;
  background: var(--site-surface);
}
.home-ask-placeholder {
  border-color: transparent;
  background: transparent;
  pointer-events: none;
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
@media (max-width: 800px) {
  .home-ask {
    grid-template-columns: 1fr;
    gap: 18px;
    min-height: 224px;
    padding: 22px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .home-ask-slot,
  .assistant-suggestions button {
    transition: none;
  }
}
</style>
