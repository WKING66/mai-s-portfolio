<script setup lang="ts">
import type {
  AgentModel,
  AgentModelRoute,
  AgentModelType,
  AgentProvider,
} from '../../api/agentSettings'
import {
  formatModelConfigSummary,
  getModelRouteReferences,
  type AgentModelTypeFilter,
} from '../../utils/agent/configCenter'
import AgentModelTest from './AgentModelTest.vue'

const props = defineProps<{
  providers: readonly AgentProvider[]
  filteredProviders: readonly AgentProvider[]
  selectedProvider: AgentProvider | null
  selectedProviderModels: readonly AgentModel[]
  selectedProviderTotalModels: number
  routes: readonly AgentModelRoute[]
  providerQuery: string
  modelQuery: string
  modelTypeFilter: AgentModelTypeFilter
  modelsCountFor: (providerId: number) => number
}>()

const emit = defineEmits<{
  'update:providerQuery': [value: string]
  'update:modelQuery': [value: string]
  'update:modelTypeFilter': [value: AgentModelTypeFilter]
  selectProvider: [providerId: number]
  createProvider: []
  editProvider: [provider: AgentProvider]
  deleteProvider: [provider: AgentProvider]
  createModel: [provider: AgentProvider]
  editModel: [payload: { provider: AgentProvider; model: AgentModel }]
  deleteModel: [model: AgentModel]
  jumpToRoute: [payload: { model: AgentModel; type: AgentModelType }]
}>()

const modelFilterOptions: { label: string; value: AgentModelTypeFilter }[] = [
  { label: '全部', value: 'all' },
  { label: 'Chat', value: '1' },
  { label: 'Embedding', value: '2' },
]

function routeRefsOf(modelId: number) {
  return getModelRouteReferences(props.routes, modelId)
}

function resetModelFilters() {
  emit('update:modelQuery', '')
  emit('update:modelTypeFilter', 'all')
}
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="供应商与模型管理">
    <div
      v-if="!providers.length"
      class="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center"
    >
      <span
        class="inline-flex size-14 items-center justify-center rounded-2xl bg-primary/10 text-primary"
      >
        <UIcon name="i-lucide-boxes" class="size-7" />
      </span>
      <h2 class="mt-4 text-base font-semibold text-highlighted">连接你的第一个模型供应商</h2>
      <p class="mt-2 max-w-md text-sm leading-6 text-muted">
        添加 OpenAI 兼容接口地址与密钥后，可在右侧管理其下的对话与向量模型，并按需加入执行链。
      </p>
      <UButton class="mt-6" icon="i-lucide-plus" @click="emit('createProvider')">
        新增供应商
      </UButton>
    </div>

    <div
      v-else
      class="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[304px_minmax(0,1fr)] lg:overflow-hidden xl:grid-cols-[328px_minmax(0,1fr)]"
    >
      <!-- 左侧：固定宽度供应商主列表 -->
      <aside
        class="flex min-h-0 min-w-0 flex-col border-b border-default bg-muted/20 lg:border-r lg:border-b-0"
        aria-label="供应商列表"
      >
        <div
          class="sticky top-0 z-10 space-y-3 border-b border-default bg-default/95 p-4 backdrop-blur-sm"
        >
          <UInput
            :model-value="providerQuery"
            icon="i-lucide-search"
            size="sm"
            :placeholder="`搜索供应商（共 ${providers.length} 家）…`"
            aria-label="搜索供应商"
            class="w-full"
            @update:model-value="emit('update:providerQuery', String($event ?? ''))"
          />
          <UButton icon="i-lucide-plus" size="sm" block @click="emit('createProvider')">
            新增供应商
          </UButton>
        </div>

        <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto p-3">
          <ul
            v-if="filteredProviders.length"
            role="list"
            class="space-y-2"
            aria-label="已配置的模型供应商"
          >
            <li v-for="provider in filteredProviders" :key="provider.id">
              <button
                type="button"
                class="group flex w-full min-w-0 flex-col gap-2 rounded-xl border px-3.5 py-3 text-left transition-colors"
                :class="
                  selectedProvider?.id === provider.id
                    ? 'border-primary/45 bg-default shadow-xs'
                    : 'border-transparent bg-transparent hover:border-default hover:bg-default/70'
                "
                :aria-current="selectedProvider?.id === provider.id ? 'true' : undefined"
                @click="emit('selectProvider', provider.id)"
              >
                <div class="flex w-full min-w-0 items-center justify-between gap-2">
                  <span class="flex min-w-0 items-center gap-2">
                    <span
                      class="size-2 shrink-0 rounded-full"
                      :class="provider.keyConfigured ? 'bg-success' : 'bg-warning'"
                    />
                    <span class="truncate text-sm font-semibold text-highlighted">
                      {{ provider.title }}
                    </span>
                  </span>
                  <UBadge
                    color="neutral"
                    variant="subtle"
                    size="sm"
                    class="shrink-0 font-mono tabular-nums"
                  >
                    {{ modelsCountFor(provider.id) }}
                  </UBadge>
                </div>
                <div
                  class="flex w-full min-w-0 items-center justify-between gap-2 pl-4 text-xs text-muted"
                >
                  <span class="min-w-0 flex-1 truncate font-mono" :title="provider.providerCode">
                    {{ provider.providerCode }}
                  </span>
                  <span class="shrink-0">
                    {{ provider.keyConfigured ? '密钥已配置' : '待配置密钥' }}
                  </span>
                </div>
              </button>
            </li>
          </ul>
          <p v-else class="px-3 py-8 text-center text-sm text-muted">无匹配供应商</p>
        </div>
      </aside>

      <!-- 右侧：所选供应商摘要 + 独立滚动模型工作表 -->
      <section
        v-if="selectedProvider"
        class="@container/models flex min-h-0 min-w-0 flex-col bg-default lg:overflow-hidden"
      >
        <!-- 供应商摘要头 -->
        <header class="shrink-0 space-y-3.5 border-b border-default px-5 py-5 sm:px-6">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 max-w-full flex-1 space-y-1.5">
              <div class="flex flex-wrap items-center gap-2.5">
                <h2
                  class="min-w-0 max-w-full truncate text-base font-semibold text-highlighted sm:text-lg"
                >
                  {{ selectedProvider.title }}
                </h2>
                <UBadge
                  :color="selectedProvider.keyConfigured ? 'success' : 'warning'"
                  variant="subtle"
                  size="sm"
                >
                  {{ selectedProvider.keyConfigured ? '密钥已配置' : '待配置密钥' }}
                </UBadge>
                <UBadge
                  v-if="selectedProvider.walletKey"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  class="max-w-full break-all"
                >
                  钱包：{{ selectedProvider.walletKey }}
                </UBadge>
              </div>
              <p class="min-w-0 break-all text-xs text-muted">
                <code class="font-mono">{{ selectedProvider.providerCode }}</code> · OpenAI 兼容协议
              </p>
            </div>

            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <UButton
                icon="i-lucide-settings-2"
                color="neutral"
                variant="outline"
                size="sm"
                :aria-label="`编辑 ${selectedProvider.title} 接入信息`"
                @click="emit('editProvider', selectedProvider)"
              >
                编辑接入
              </UButton>
              <UButton
                icon="i-lucide-trash-2"
                color="error"
                variant="ghost"
                size="sm"
                :aria-label="`删除供应商 ${selectedProvider.title}`"
                @click="emit('deleteProvider', selectedProvider)"
              >
                删除供应商
              </UButton>
            </div>
          </div>

          <div
            class="flex flex-wrap items-center gap-2 rounded-lg border border-default bg-muted/30 px-3.5 py-2 text-xs text-muted"
          >
            <span class="shrink-0 font-medium text-toned">接口地址</span>
            <code
              class="min-w-0 max-w-full flex-1 truncate font-mono text-highlighted"
              :title="selectedProvider.baseUrl"
            >
              {{ selectedProvider.baseUrl }}
            </code>
          </div>
        </header>

        <!-- 模型筛选与操作栏 -->
        <div
          class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-default bg-muted/20 px-5 py-3.5 sm:px-6"
        >
          <div class="flex flex-wrap items-center gap-3">
            <span class="text-sm font-medium text-highlighted">
              模型列表
              <span class="ml-1 font-mono text-xs text-muted tabular-nums">
                ({{ selectedProviderModels.length }}/{{ selectedProviderTotalModels }})
              </span>
            </span>
            <div
              class="inline-flex items-center gap-1 rounded-lg border border-default bg-default p-0.5"
              role="group"
              aria-label="按模型能力筛选"
            >
              <button
                v-for="option in modelFilterOptions"
                :key="option.value"
                type="button"
                class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
                :class="
                  modelTypeFilter === option.value
                    ? 'bg-primary/12 text-primary'
                    : 'text-muted hover:text-highlighted'
                "
                :aria-pressed="modelTypeFilter === option.value"
                @click="emit('update:modelTypeFilter', option.value)"
              >
                {{ option.label }}
              </button>
            </div>
          </div>

          <div class="flex w-full flex-wrap items-center gap-2.5 sm:w-auto">
            <UInput
              :model-value="modelQuery"
              icon="i-lucide-search"
              size="sm"
              placeholder="搜索模型名称或 ID…"
              aria-label="搜索模型"
              class="min-w-0 flex-1 sm:w-56 sm:flex-none"
              @update:model-value="emit('update:modelQuery', String($event ?? ''))"
            />
            <UButton icon="i-lucide-plus" size="sm" @click="emit('createModel', selectedProvider)">
              新增模型
            </UButton>
          </div>
        </div>

        <!-- 独立滚动模型区（吸顶表头 + 高性能列表项，按右栏容器宽度自适应） -->
        <div class="agent-scroll-pane min-h-0 flex-1 overflow-y-auto">
          <div
            v-if="selectedProviderModels.length"
            class="sticky top-0 z-10 hidden grid-cols-[minmax(180px,1.6fr)_minmax(128px,1fr)_minmax(116px,0.9fr)_minmax(212px,1.15fr)] items-center gap-4 border-b border-default bg-default/95 px-6 py-2.5 text-xs font-medium text-muted backdrop-blur-sm @3xl/models:grid"
          >
            <span>模型名称 / ID</span>
            <span>能力与参数</span>
            <span>执行链占用</span>
            <span class="text-right">探活与操作</span>
          </div>

          <ul
            v-if="selectedProviderModels.length"
            role="list"
            class="divide-y divide-default"
            :aria-label="`${selectedProvider.title} 的模型列表`"
          >
            <li
              v-for="model in selectedProviderModels"
              :key="model.id"
              class="agent-virtual-row grid grid-cols-1 items-start gap-4 px-5 py-4 transition-colors hover:bg-muted/25 sm:px-6 @3xl/models:grid-cols-[minmax(180px,1.6fr)_minmax(128px,1fr)_minmax(116px,0.9fr)_minmax(212px,1.15fr)] @3xl/models:items-center"
            >
              <!-- 模型标识与探活结果 -->
              <div class="min-w-0 space-y-1.5">
                <div class="flex items-center gap-2.5">
                  <span
                    class="size-2 shrink-0 rounded-full"
                    :class="model.isActive ? 'bg-success' : 'bg-muted'"
                    :title="model.isActive ? '已启用' : '未启用'"
                  />
                  <span class="truncate text-sm font-medium text-highlighted">
                    {{ model.modelNickname }}
                  </span>
                  <UBadge
                    :color="model.isActive ? 'success' : 'neutral'"
                    variant="subtle"
                    size="sm"
                    class="shrink-0"
                  >
                    {{ model.isActive ? '已启用' : '未启用' }}
                  </UBadge>
                </div>
                <p class="truncate pl-4.5 font-mono text-xs text-muted" :title="model.modelKey">
                  {{ model.modelKey }}
                </p>
              </div>

              <!-- 类型与参数摘要 -->
              <div
                class="flex min-w-0 flex-wrap items-center gap-2 @3xl/models:flex-col @3xl/models:items-start @3xl/models:gap-1.5"
              >
                <UBadge
                  :color="model.modelType === 1 ? 'primary' : 'info'"
                  variant="subtle"
                  size="sm"
                >
                  {{ model.modelType === 1 ? 'Chat · 对话' : 'Embedding · 向量' }}
                </UBadge>
                <span class="text-xs text-muted">{{ formatModelConfigSummary(model) }}</span>
              </div>

              <!-- 执行链引用徽章（点击可快捷跳转执行链） -->
              <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                <template v-if="routeRefsOf(model.id).length">
                  <button
                    v-for="refItem in routeRefsOf(model.id)"
                    :key="`${refItem.type}-${refItem.rank}`"
                    type="button"
                    class="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-primary/18"
                    :title="`点击前往 ${refItem.sceneName}`"
                    @click="emit('jumpToRoute', { model, type: refItem.type })"
                  >
                    <UIcon name="i-lucide-workflow" class="size-3" />
                    {{ refItem.label }}
                  </button>
                </template>
                <span v-else class="text-xs text-muted">未加入执行链</span>
              </div>

              <!-- 探活 + 编辑 + 删除 -->
              <div
                class="flex min-w-0 flex-wrap items-center justify-start gap-2 @3xl/models:justify-end"
              >
                <AgentModelTest :model="model" :provider-revision="selectedProvider.revision" />
                <UButton
                  icon="i-lucide-pencil"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :aria-label="`编辑模型 ${model.modelNickname}`"
                  @click="emit('editModel', { provider: selectedProvider, model })"
                >
                  编辑
                </UButton>
                <UButton
                  icon="i-lucide-trash-2"
                  color="error"
                  variant="ghost"
                  size="xs"
                  :aria-label="`删除模型 ${model.modelNickname}`"
                  @click="emit('deleteModel', model)"
                >
                  删除
                </UButton>
              </div>
            </li>
          </ul>

          <div
            v-else
            class="flex flex-col items-center justify-center px-6 py-14 text-center text-sm text-muted"
          >
            <p v-if="selectedProviderTotalModels === 0">
              当前供应商下暂无模型，点击右上角「新增模型」即可添加。
            </p>
            <p v-else>没有符合当前筛选条件的模型。</p>
            <UButton
              v-if="selectedProviderTotalModels > 0"
              class="mt-3"
              size="xs"
              color="neutral"
              variant="outline"
              @click="resetModelFilters"
            >
              重置筛选
            </UButton>
          </div>
        </div>

        <footer
          class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-default bg-muted/20 px-5 py-2.5 text-xs text-muted sm:px-6"
        >
          <span>
            当前展示 {{ selectedProviderModels.length }} / {{ selectedProviderTotalModels }} 个模型
          </span>
          <span>正在执行链中使用的模型受保护，需先从执行链移出后再删除</span>
        </footer>
      </section>
    </div>
  </section>
</template>
