<script setup lang="ts">
/**
 * 表单 Label 行内悬浮提示：默认隐藏且不占垂直布局高度，
 * 避免多列网格因说明文字行数不同而导致输入控件错位。
 * 直接复用 Nuxt UI v4 UPopover(mode="hover") 原生非受控能力（底层为 Reka UI HoverCard）：
 * 标签与帮助按钮保持兄弟关系，避免交互控件嵌套；由帮助按钮统一承载悬停、键盘聚焦
 * 与触摸切换（enable-touch），原生支持可悬停内容、Escape/外部点击关闭与自动换行。
 */
defineProps<{
  label: string
  hint: string
  forId?: string
  descriptionId?: string
  required?: boolean
}>()
</script>

<template>
  <span class="inline-flex items-center gap-1 text-sm leading-5">
    <label v-if="forId" :for="forId" class="font-medium text-default">
      {{ label }}<span v-if="required" class="ms-0.5 text-error" aria-hidden="true">*</span>
    </label>
    <span v-else class="font-medium text-default">
      {{ label }}<span v-if="required" class="ms-0.5 text-error" aria-hidden="true">*</span>
    </span>
    <UPopover
      mode="hover"
      :open-delay="120"
      :close-delay="150"
      :enable-touch="true"
      :content="{ side: 'top', sideOffset: 6 }"
      :ui="{
        content:
          'max-w-72 px-2.5 py-1.5 text-xs leading-5 text-highlighted whitespace-normal break-words',
      }"
    >
      <template #default="{ open }">
        <button
          type="button"
          class="inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full text-dimmed transition-colors hover:text-highlighted focus-visible:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
          :aria-label="`${label}说明`"
          :aria-expanded="open"
        >
          <UIcon name="i-lucide-circle-help" class="size-3.5" aria-hidden="true" />
        </button>
      </template>
      <template #content>{{ hint }}</template>
    </UPopover>
    <span v-if="descriptionId" :id="descriptionId" class="sr-only">{{ hint }}</span>
  </span>
</template>
