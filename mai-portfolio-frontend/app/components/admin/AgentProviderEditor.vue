<script setup lang="ts">
import type { AgentProvider } from '../../api/agentSettings'
import { useAgentSettingsApi } from '../../api/agentSettings'
import AdminFieldLabelHint from './AdminFieldLabelHint.vue'

const props = defineProps<{ provider?: AgentProvider }>()
const emit = defineEmits<{ saved: [provider: AgentProvider]; cancel: [] }>()
const api = useAgentSettingsApi()
const title = ref(props.provider?.title ?? '')
const providerCode = ref(props.provider?.providerCode ?? '')
const baseUrl = ref(props.provider?.baseUrl ?? '')
const walletKey = ref(props.provider?.walletKey ?? '')
const apiKey = ref('')
const pending = ref(false)
const error = ref('')
const apiKeyHint = computed(() =>
  props.provider?.keyConfigured
    ? '已配置密钥。留空保留现有密钥，填写后将替换为新密钥。'
    : '填写供应商接口访问密钥，保存后加密存储。',
)
const providerCodeId = useId()
const baseUrlId = useId()
const apiKeyId = useId()
const walletKeyId = useId()
const fieldHints = {
  providerCode: '同一计费平台使用相同标识，如 bailian、deepseek。',
  baseUrl: '填写 OpenAI 兼容协议的基础接口地址。',
  walletKey: '共用计费账户的供应商填写相同别名，可选。',
} as const
const original = JSON.stringify([title.value, providerCode.value, baseUrl.value, walletKey.value])
const dirty = computed(
  () =>
    Boolean(apiKey.value) ||
    JSON.stringify([title.value, providerCode.value, baseUrl.value, walletKey.value]) !== original,
)
defineExpose({ dirty, pending })

async function save() {
  if (pending.value || (props.provider && !dirty.value)) {
    return
  }
  pending.value = true
  error.value = ''
  try {
    const result = await api.saveProvider(payload(), props.provider?.id)
    if (!result) {
      throw new Error('供应商未保存，请稍后重试。')
    }
    apiKey.value = ''
    emit('saved', result)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '供应商未保存，输入已保留。'
  } finally {
    pending.value = false
  }
}

function payload(): Parameters<typeof api.saveProvider>[0] {
  return {
    title: title.value.trim(),
    providerCode: providerCode.value.trim(),
    apiProtocol: 1,
    baseUrl: baseUrl.value.trim(),
    walletKey: walletKey.value.trim() || null,
    apiKey: apiKey.value || undefined,
    expectedRevision: props.provider?.revision,
  }
}

onBeforeUnmount(() => {
  apiKey.value = ''
})
</script>

<template>
  <form class="space-y-5" @submit.prevent="save">
    <UAlert v-if="error" color="error" variant="subtle" :description="error" />
    <fieldset :disabled="pending" class="space-y-4">
      <div class="grid items-start gap-4 sm:grid-cols-2">
        <UFormField label="供应商名称" required>
          <UInput
            v-model="title"
            required
            :maxlength="100"
            placeholder="例如：百炼 · 个人账户"
            class="w-full"
          />
        </UFormField>
        <div>
          <div class="mb-1 flex items-center justify-between gap-2">
            <AdminFieldLabelHint
              :for-id="providerCodeId"
              label="供应商标识"
              :hint="fieldHints.providerCode"
              required
            />
          </div>
          <UFormField
            required
            :description="fieldHints.providerCode"
            :ui="{ description: 'sr-only', container: 'mt-0' }"
          >
            <UInput
              :id="providerCodeId"
              v-model="providerCode"
              required
              pattern="[a-z][a-z0-9_-]*"
              :maxlength="64"
              class="w-full"
            />
          </UFormField>
        </div>
      </div>

      <div>
        <div class="mb-1 flex items-center justify-between gap-2">
          <AdminFieldLabelHint
            :for-id="baseUrlId"
            label="API 地址"
            :hint="fieldHints.baseUrl"
            required
          />
        </div>
        <UFormField
          required
          :description="fieldHints.baseUrl"
          :ui="{ description: 'sr-only', container: 'mt-0' }"
        >
          <UInput
            :id="baseUrlId"
            v-model="baseUrl"
            type="url"
            required
            placeholder="https://api.example.com/v1"
            :maxlength="2048"
            class="w-full font-mono"
          />
        </UFormField>
      </div>

      <div class="grid items-start gap-4 sm:grid-cols-2">
        <div>
          <div class="mb-1 flex items-center justify-between gap-2">
            <AdminFieldLabelHint :for-id="apiKeyId" label="API 密钥" :hint="apiKeyHint" />
            <UBadge
              :color="provider?.keyConfigured ? 'success' : 'neutral'"
              variant="subtle"
              size="sm"
              class="shrink-0 py-0.5 leading-4 whitespace-nowrap"
            >
              {{ provider?.keyConfigured ? '已配置' : '未配置' }}
            </UBadge>
          </div>
          <UFormField :description="apiKeyHint" :ui="{ description: 'sr-only', container: 'mt-0' }">
            <UInput
              :id="apiKeyId"
              v-model="apiKey"
              type="password"
              autocomplete="new-password"
              :placeholder="provider?.keyConfigured ? '留空保留现有密钥' : '输入 API 密钥'"
              :maxlength="2048"
              class="w-full"
            />
          </UFormField>
        </div>
        <div>
          <div class="mb-1 flex items-center justify-between gap-2">
            <AdminFieldLabelHint
              :for-id="walletKeyId"
              label="钱包别名"
              :hint="fieldHints.walletKey"
            />
          </div>
          <UFormField
            :description="fieldHints.walletKey"
            :ui="{ description: 'sr-only', container: 'mt-0' }"
          >
            <UInput :id="walletKeyId" v-model="walletKey" :maxlength="80" class="w-full" />
          </UFormField>
        </div>
      </div>

      <UFormField label="接口协议">
        <UInput model-value="OpenAI 兼容协议" disabled class="w-full" />
      </UFormField>
    </fieldset>

    <div class="flex justify-end gap-2 border-t border-default pt-4">
      <UButton variant="ghost" color="neutral" :disabled="pending" @click="emit('cancel')">
        取消
      </UButton>
      <UButton type="submit" :loading="pending" :disabled="!!provider && !dirty">
        保存供应商
      </UButton>
    </div>
  </form>
</template>
