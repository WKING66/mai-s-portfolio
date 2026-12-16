<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string
    eyebrow: string
    title: string
    description?: string
    headingTag?: 'h1' | 'h2' | 'h3'
  }>(),
  {
    id: undefined,
    description: undefined,
    headingTag: 'h2',
  },
)
</script>

<template>
  <div class="mb-9 flex flex-col items-start justify-between gap-5 md:flex-row md:items-end">
    <div>
      <span class="eyebrow">{{ eyebrow }}</span>
      <component
        :is="headingTag"
        :id="id"
        class="mt-3 text-[clamp(1.5rem,3vw,2rem)] leading-tight font-semibold tracking-tight"
      >
        {{ title }}
      </component>
    </div>
    <div
      v-if="description || $slots.actions"
      class="flex max-w-[480px] flex-col gap-4 md:items-end"
    >
      <slot name="actions" />
      <p v-if="description" class="leading-7 text-muted">{{ description }}</p>
    </div>
  </div>
</template>
