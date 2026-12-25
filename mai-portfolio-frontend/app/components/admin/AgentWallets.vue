<script setup lang="ts">
import { useAgentSettingsApi } from '../../api/agentSettings'
import type { AgentProvider, AgentWallet } from '../../api/agentSettings'
import { getAgentWalletKey } from '../../utils/agent/configCenter'

const props = defineProps<{ providers: AgentProvider[] }>()
const api = useAgentSettingsApi()
const wallets = ref<AgentWallet[]>([])
const pending = ref(false)
const loaded = ref(false)
const error = ref('')
const configurationChanged = ref(false)
const providerVersion = computed(() =>
  JSON.stringify(props.providers.map((provider) => [provider.id, provider.revision])),
)
watch(providerVersion, () => {
  wallets.value = []
  loaded.value = false
  configurationChanged.value = true
})
const labels = {
  available: '余额已更新',
  stale: '上次结果 · 已过期',
  unavailable: '查询失败',
  unsupported: '暂不支持查询',
}
function providerNames(wallet: AgentWallet) {
  return props.providers
    .filter((provider) => wallet.providerIds.includes(provider.id))
    .map((provider) => provider.title)
    .join('、')
}
async function read() {
  if (pending.value) {
    return
  }
  pending.value = true
  error.value = ''
  const version = providerVersion.value
  try {
    const result = await api.wallets()
    if (!result) {
      throw new Error('未能读取供应商余额。')
    }
    if (version !== providerVersion.value) {
      return
    }
    wallets.value = result.wallets
    loaded.value = true
    configurationChanged.value = false
  } catch (failure) {
    if (version !== providerVersion.value) {
      return
    }
    error.value = failure instanceof Error ? failure.message : '钱包查询失败。'
    wallets.value = wallets.value.map((wallet) => ({
      ...wallet,
      status: wallet.balances.length ? 'stale' : wallet.status,
    }))
  } finally {
    pending.value = false
  }
}
onMounted(read)
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="供应商钱包与余额">
    <header
      class="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-default bg-default px-5 py-4 sm:px-6"
    >
      <div class="space-y-1">
        <h2 class="text-base font-semibold text-highlighted">供应商钱包</h2>
        <p class="text-sm text-muted">按计费账户查看可用余额，共用钱包别名的供应商合并展示。</p>
      </div>
      <UButton
        variant="outline"
        color="neutral"
        size="sm"
        icon="i-lucide-refresh-cw"
        :loading="pending"
        @click="read"
      >
        刷新余额
      </UButton>
    </header>

    <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-6">
      <div class="mx-auto max-w-6xl space-y-5">
        <UAlert
          v-if="configurationChanged"
          color="info"
          variant="subtle"
          description="供应商配置已更新，请点击右上角「刷新余额」同步最新状态。"
        />
        <UAlert
          v-if="error"
          color="warning"
          variant="subtle"
          title="余额查询未完成"
          :description="error"
        />

        <div
          v-if="pending && !loaded"
          class="grid gap-5 sm:grid-cols-2 xl:grid-cols-3"
          role="status"
          aria-label="正在读取供应商余额"
        >
          <USkeleton v-for="index in 3" :key="index" class="h-44 rounded-xl" />
        </div>

        <div v-else-if="wallets.length" class="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
          <article
            v-for="(wallet, index) in wallets"
            :key="getAgentWalletKey(wallet, index)"
            class="flex flex-col gap-4 rounded-xl border border-default bg-default p-5 shadow-xs"
          >
            <div class="flex items-start justify-between gap-3">
              <div class="flex min-w-0 items-start gap-3">
                <span
                  class="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
                >
                  <UIcon name="i-lucide-wallet" class="size-4.5" />
                </span>
                <div class="min-w-0 space-y-0.5">
                  <h3 class="truncate text-sm font-semibold text-highlighted">
                    {{ wallet.walletKey || providerNames(wallet) || wallet.providerCode }}
                  </h3>
                  <p class="truncate text-xs text-muted">
                    {{ providerNames(wallet) || wallet.providerCode }}
                  </p>
                </div>
              </div>
              <UBadge
                :color="wallet.status === 'available' ? 'success' : 'neutral'"
                variant="subtle"
                size="sm"
                class="shrink-0"
              >
                {{ labels[wallet.status] }}
              </UBadge>
            </div>

            <div v-if="wallet.balances.length" class="space-y-1.5">
              <div
                v-for="balance in wallet.balances"
                :key="balance.currency"
                class="flex items-baseline gap-2"
              >
                <strong class="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                  {{ balance.totalBalance }}
                </strong>
                <span class="text-sm text-muted">{{ balance.currency }}</span>
              </div>
            </div>

            <p
              v-else-if="wallet.status === 'unsupported'"
              class="rounded-lg border border-dashed border-default bg-muted/25 px-3.5 py-2.5 text-xs leading-5 text-muted"
            >
              此接入尚未提供可用余额查询接口，请前往对应供应商控制台查看。
            </p>
            <p
              v-else-if="wallet.status === 'unavailable'"
              class="rounded-lg border border-dashed border-warning/40 bg-warning/8 px-3.5 py-2.5 text-xs leading-5 text-muted"
            >
              暂未取得余额，请检查供应商密钥与网络后重新刷新。
            </p>

            <footer
              v-if="wallet.queriedAt"
              class="mt-auto border-t border-default pt-3 text-xs text-muted"
            >
              查询于 {{ new Date(wallet.queriedAt).toLocaleString('zh-CN') }}
            </footer>
          </article>
        </div>

        <div
          v-else-if="loaded"
          class="rounded-2xl border border-dashed border-default px-6 py-14 text-center text-sm text-muted"
        >
          添加供应商后，可在这里集中查看各计费账户的可用余额。
        </div>
      </div>
    </div>
  </section>
</template>
