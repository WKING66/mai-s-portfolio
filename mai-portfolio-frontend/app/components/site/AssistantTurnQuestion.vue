<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  parseAssistantQuestion,
  shouldCollapseAssistantQuote,
} from '../../utils/site/assistantQuestion'

/**
 * 渲染单轮用户提问气泡（来源标签、保换行可折叠摘录块与提问正文）。
 * 本地乐观提交与后端历史回放共用同一解析与渲染逻辑，观感完全一致；由 HomeAssistant.vue 调用。
 */
const props = defineProps<{
  rawQuestion: string
}>()

const parsed = computed(() => parseAssistantQuestion(props.rawQuestion))
const collapsible = computed(() =>
  Boolean(parsed.value.quote && shouldCollapseAssistantQuote(parsed.value.quote)),
)
const expanded = ref(false)

watch(
  () => props.rawQuestion,
  () => {
    expanded.value = false
  },
)
</script>

<template>
  <div
    class="assistant-question"
    data-assistant-source-type="assistant"
    data-assistant-source-title="用户提问"
  >
    <div v-if="parsed.quote" class="question-quote">
      <div v-if="parsed.sourceLabel" class="question-quote-source">{{ parsed.sourceLabel }}</div>
      <blockquote class="question-quote-text" :class="{ 'is-collapsed': collapsible && !expanded }">
        {{ parsed.quote }}
      </blockquote>
      <button
        v-if="collapsible"
        type="button"
        class="question-quote-toggle"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        {{ expanded ? '收起摘录' : '展开摘录' }}
      </button>
    </div>
    <p v-if="parsed.question" class="question-body">{{ parsed.question }}</p>
  </div>
</template>

<style scoped>
.assistant-question {
  padding: 12px 16px;
  margin-left: 30px;
  background: var(--site-bg-muted);
  border-radius: 12px;
}
.question-quote {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  margin-bottom: 10px;
  border-left: 2px solid var(--site-accent);
  border-radius: 0 8px 8px 0;
  background: color-mix(in srgb, var(--site-bg) 55%, transparent);
}
.question-quote-source {
  font-size: 11px;
  font-weight: 500;
  color: var(--site-accent);
  line-height: 1.4;
}
.question-quote-text {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--site-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.question-quote-text.is-collapsed {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.question-quote-toggle {
  justify-self: start;
  min-block-size: 24px;
  padding: 2px 4px;
  margin-inline-start: -4px;
  border-radius: 4px;
  font-size: 11px;
  color: var(--site-accent);
  cursor: pointer;
}
.question-quote-toggle:hover,
.question-quote-toggle:focus-visible {
  background: color-mix(in srgb, var(--site-accent) 12%, transparent);
}
.question-quote-toggle:focus-visible {
  outline: 2px solid var(--site-accent);
  outline-offset: 2px;
}
.question-body {
  margin: 0;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
