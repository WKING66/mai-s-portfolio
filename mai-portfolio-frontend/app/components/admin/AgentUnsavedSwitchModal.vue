<script setup lang="ts">
import type { TabSwitchDecision } from '../../composables/useAgentConfigCenter'

const props = defineProps<{
  open: boolean
  saving: boolean
  canSave: boolean
  targetLabel: string
}>()

const emit = defineEmits<{ decision: [choice: TabSwitchDecision] }>()

const modalOpen = computed({
  get: () => props.open,
  set: (value: boolean) => {
    if (!value && !props.saving) {
      emit('decision', 'stay')
    }
  },
})
</script>

<template>
  <UModal v-model:open="modalOpen" title="当前页面有未保存的修改" :dismissible="!saving">
    <template #body>
      <p class="text-sm leading-6 text-toned">
        即将切换至「<strong class="text-highlighted">{{ targetLabel }}</strong
        >」。请选择是否先保存当前未提交的修改，或放弃更改后继续切换。
      </p>
    </template>

    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-end gap-2">
        <UButton
          color="neutral"
          variant="outline"
          :disabled="saving"
          @click="emit('decision', 'stay')"
        >
          留在当前页
        </UButton>
        <UButton
          color="error"
          variant="soft"
          :disabled="saving"
          @click="emit('decision', 'discard')"
        >
          放弃未保存更改
        </UButton>
        <UButton v-if="canSave" color="primary" :loading="saving" @click="emit('decision', 'save')">
          保存并继续
        </UButton>
      </div>
    </template>
  </UModal>
</template>
