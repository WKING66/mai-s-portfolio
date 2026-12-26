<script setup lang="ts">
// 说明放在 label 旁的 hint 插槽，避免说明行数影响同排控件的起点。
defineProps<{
  label: string
  help?: string
  required?: boolean
}>()
</script>

<template>
  <UFormField
    :label="label"
    :required="required"
    :ui="{ labelWrapper: 'justify-start min-h-5', hint: 'inline-flex' }"
    class="min-w-0"
  >
    <template v-if="help" #hint>
      <UPopover
        mode="hover"
        :open-delay="150"
        :enable-touch="true"
        :content="{ side: 'top', collisionPadding: 12 }"
      >
        <button
          type="button"
          class="inline-flex size-5 items-center justify-center rounded-full text-muted hover:text-primary focus-visible:outline-primary"
          :aria-label="label + '说明：' + help"
        >
          <UIcon name="i-lucide-circle-question-mark" class="size-4" />
        </button>
        <template #content>
          <p class="max-w-[min(20rem,80vw)] p-3 text-sm leading-6 text-default">
            {{ help }}
          </p>
        </template>
      </UPopover>
    </template>
    <slot />
  </UFormField>
</template>
