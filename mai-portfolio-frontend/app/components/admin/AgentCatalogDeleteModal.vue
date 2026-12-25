<script setup lang="ts">
import type { AgentModel, AgentModelType, AgentSettingsErrorKind } from '../../api/agentSettings'
import type { DeleteModalState } from '../../composables/useAgentConfigCenter'

const props = defineProps<{
  state: DeleteModalState | null
  pending: boolean
  error: string
  errorKind: AgentSettingsErrorKind | null
}>()

const emit = defineEmits<{
  close: []
  confirm: []
  jumpToRoute: [payload: { model: AgentModel; type: AgentModelType }]
}>()

const open = computed({
  get: () => Boolean(props.state),
  set: (value: boolean) => {
    if (!value && !props.pending) {
      emit('close')
    }
  },
})

const title = computed(() => {
  const current = props.state
  if (!current) {
    return ''
  }
  if (current.kind === 'blocked-provider') {
    return '暂不可删除供应商'
  }
  if (current.kind === 'blocked-model') {
    return '暂不可删除模型'
  }
  if (current.kind === 'confirm-provider') {
    return '确认删除供应商？'
  }
  return '确认删除模型？'
})

const canJumpFromServerError = computed(
  () => props.state?.kind === 'confirm-model' && props.errorKind === 'model_in_route',
)

const isConflictLocked = computed(
  () =>
    props.errorKind === 'model_in_route' ||
    props.errorKind === 'provider_has_models' ||
    props.errorKind === 'conflict',
)

function jumpFromBlocked() {
  if (props.state?.kind !== 'blocked-model') {
    return
  }
  const firstRef = props.state.references[0]
  emit('jumpToRoute', {
    model: props.state.model,
    type: firstRef?.type ?? props.state.model.modelType,
  })
}

function jumpFromServerError() {
  if (props.state?.kind !== 'confirm-model') {
    return
  }
  emit('jumpToRoute', {
    model: props.state.model,
    type: props.state.model.modelType,
  })
}
</script>

<template>
  <UModal v-model:open="open" :title="title" :dismissible="!pending">
    <template #body>
      <div v-if="state" class="space-y-4 text-sm leading-6 text-toned">
        <!-- 非空供应商拦截 -->
        <template v-if="state.kind === 'blocked-provider'">
          <UAlert
            color="warning"
            variant="subtle"
            icon="i-lucide-shield-alert"
            :title="`供应商「${state.provider.title}」下仍有 ${state.modelCount} 个模型`"
            :description="state.reason"
          />
          <p class="text-xs text-muted">
            请先在右侧模型列表中清理其下全部模型，随后即可安全删除该供应商配置。
          </p>
        </template>

        <!-- 被执行链引用的模型拦截 -->
        <template v-else-if="state.kind === 'blocked-model'">
          <p>
            模型
            <strong class="text-highlighted">{{ state.model.modelNickname }}</strong>
            （<code class="font-mono text-xs">{{ state.model.modelKey }}</code
            >）正在被以下执行链占用：
          </p>
          <ul
            role="list"
            class="space-y-2 rounded-xl border border-warning/35 bg-warning/10 p-3.5 text-xs"
          >
            <li
              v-for="refItem in state.references"
              :key="`${refItem.type}-${refItem.rank}`"
              class="flex items-center gap-2 font-medium text-highlighted"
            >
              <UIcon name="i-lucide-workflow" class="size-4 shrink-0 text-warning" />
              <span>{{ refItem.detail }}</span>
            </li>
          </ul>
          <p class="text-xs text-muted">
            {{ state.reason }}
          </p>
        </template>

        <!-- 删除空供应商二次确认 -->
        <template v-else-if="state.kind === 'confirm-provider'">
          <UAlert v-if="error" color="error" variant="subtle" :description="error" />
          <p v-if="isConflictLocked" class="text-xs text-muted">
            当前配置已发生并发变更，请关闭弹窗核对最新目录后再决定是否删除。
          </p>
          <p>
            确定要删除供应商
            <strong class="text-highlighted">{{ state.provider.title }}</strong>
            （<code class="font-mono text-xs">{{ state.provider.providerCode }}</code
            >）吗？
          </p>
          <p class="text-xs text-muted">
            删除后其接入地址与已加密保存的密钥将被移除，操作不可撤销。
          </p>
        </template>

        <!-- 删除未占用模型二次确认 -->
        <template v-else>
          <UAlert v-if="error" color="error" variant="subtle" :description="error" />
          <p v-if="isConflictLocked" class="text-xs text-muted">
            当前配置已发生并发变更，请关闭弹窗核对最新目录后再决定是否删除。
          </p>
          <p>
            确定要删除供应商「{{ state.providerTitle }}」下的模型
            <strong class="text-highlighted">{{ state.model.modelNickname }}</strong>
            （<code class="font-mono text-xs">{{ state.model.modelKey }}</code
            >）吗？
          </p>
          <p class="text-xs text-muted">删除后需重新配置才可再次加入执行链，操作不可撤销。</p>
        </template>
      </div>
    </template>

    <template #footer>
      <div v-if="state" class="flex w-full flex-wrap justify-end gap-2">
        <template v-if="state.kind === 'blocked-provider'">
          <UButton color="neutral" variant="outline" @click="emit('close')">我知道了</UButton>
        </template>

        <template v-else-if="state.kind === 'blocked-model'">
          <UButton color="neutral" variant="outline" @click="emit('close')">取消</UButton>
          <UButton icon="i-lucide-workflow" @click="jumpFromBlocked">前往执行链</UButton>
        </template>

        <template v-else>
          <UButton color="neutral" variant="outline" :disabled="pending" @click="emit('close')">
            {{ isConflictLocked ? '关闭并核对' : '取消' }}
          </UButton>
          <UButton
            v-if="canJumpFromServerError"
            icon="i-lucide-workflow"
            variant="soft"
            :disabled="pending"
            @click="jumpFromServerError"
          >
            前往执行链
          </UButton>
          <UButton
            v-if="!isConflictLocked"
            color="error"
            :loading="pending"
            @click="emit('confirm')"
          >
            确认删除
          </UButton>
        </template>
      </div>
    </template>
  </UModal>
</template>
