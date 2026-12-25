import { computed, ref, shallowRef } from 'vue'
import {
  classifyAgentSettingsError,
  resolveAgentSettingsErrorMessage,
  shouldRefreshCatalogOnError,
  useAgentSettingsApi,
  type AgentModel,
  type AgentModelCatalog,
  type AgentModelType,
  type AgentProvider,
  type AgentSettingsErrorKind,
} from '../api/agentSettings'
import {
  checkModelDeletionGuard,
  checkProviderDeletionGuard,
  filterProviderModels,
  filterProviders,
  resolveSelectedProviderId,
  type AgentConfigTab,
  type AgentModelTypeFilter,
  type ModelRouteReference,
} from '../utils/agent/configCenter'
import { useFeedback } from './useFeedback'

export type DeleteModalState =
  | { kind: 'confirm-provider'; provider: AgentProvider }
  | { kind: 'blocked-provider'; provider: AgentProvider; modelCount: number; reason: string }
  | { kind: 'confirm-model'; model: AgentModel; providerTitle: string }
  | {
      kind: 'blocked-model'
      model: AgentModel
      references: ModelRouteReference[]
      reason: string
    }

export interface DeleteMutationOutcome {
  ok: boolean
  message?: string
  errorKind?: AgentSettingsErrorKind
  refreshed?: boolean
}

export interface TabDirtyHandler {
  isDirty: () => boolean
  isPending: () => boolean
  discard?: () => void
  save?: () => Promise<boolean>
}

export type TabSwitchDecision = 'stay' | 'discard' | 'save'

/**
 * 协调数字人配置中心的目录读取、Master-Detail 选中筛选、受保护删除（含 409/404 自动回源同步）、
 * 执行链快捷跳转以及内部 Tab 未保存变更切换守卫。
 */
export function useAgentConfigCenter() {
  const api = useAgentSettingsApi()
  const feedback = useFeedback()

  const catalog = shallowRef<AgentModelCatalog | null>(null)
  const loading = ref(false)
  const loadError = ref('')

  const activeTab = ref<AgentConfigTab>('providers')
  const visitedTabs = ref<Record<AgentConfigTab, boolean>>({
    providers: true,
    routes: false,
    wallets: false,
    prompts: false,
    'site-protection': false,
  })

  // Master-Detail 供应商与模型筛选状态
  const selectedProviderId = ref<number | null>(null)
  const providerQuery = ref('')
  const modelQuery = ref('')
  const modelTypeFilter = ref<AgentModelTypeFilter>('all')

  // 执行链跳转定位目标（用于受保护删除拦截后一键定位到占用节点）
  const routeFocus = ref<{ type: AgentModelType; modelId: number | null } | null>(null)

  // 受保护删除弹窗与并发锁状态
  const deleteModal = shallowRef<DeleteModalState | null>(null)
  const deletePending = ref(false)
  const deleteError = ref('')
  const deleteErrorKind = ref<AgentSettingsErrorKind | null>(null)

  // 内部 Tab 未保存切换守卫状态
  const pendingTab = ref<AgentConfigTab | null>(null)
  const tabSwitchSaving = ref(false)
  let pendingTabAction: (() => void) | undefined

  let activeRead: Promise<boolean> | null = null
  let pendingReload: {
    promise: Promise<boolean>
    resolve: (value: boolean) => void
  } | null = null
  let disposed = false

  const filteredProviders = computed(() =>
    filterProviders(catalog.value?.providers ?? [], providerQuery.value),
  )

  const selectedProvider = computed(() => {
    const providers = catalog.value?.providers ?? []
    const resolvedId = resolveSelectedProviderId(providers, selectedProviderId.value)
    if (resolvedId === null) {
      return null
    }
    return providers.find((provider) => provider.id === resolvedId) ?? null
  })

  const selectedProviderAllModels = computed(() => {
    const provider = selectedProvider.value
    if (!provider || !catalog.value) {
      return []
    }
    return catalog.value.models.filter((model) => model.modelProviderId === provider.id)
  })

  const selectedProviderModels = computed(() => {
    const provider = selectedProvider.value
    if (!provider || !catalog.value) {
      return []
    }
    return filterProviderModels(
      catalog.value.models,
      provider.id,
      modelQuery.value,
      modelTypeFilter.value,
    )
  })

  function modelsCountFor(providerId: number): number {
    return catalog.value?.models.filter((model) => model.modelProviderId === providerId).length ?? 0
  }

  function providerTitleOf(providerId: number): string {
    return (
      catalog.value?.providers.find((provider) => provider.id === providerId)?.title ?? '未知供应商'
    )
  }

  function scheduleReload(): Promise<boolean> {
    if (!pendingReload) {
      let resolve!: (value: boolean) => void
      const promise = new Promise<boolean>((done) => {
        resolve = done
      })
      pendingReload = { promise, resolve }
    }
    return pendingReload.promise
  }

  function resolveWaiters(resolvers: Array<(value: boolean) => void>, value: boolean) {
    for (const resolve of resolvers) {
      resolve(value)
    }
    resolvers.length = 0
  }

  async function executeReadOnce(): Promise<boolean> {
    loadError.value = ''
    try {
      const result = await api.read()
      if (!result) {
        throw new Error('未能读取模型目录，请重试。')
      }
      if (!pendingReload && !disposed) {
        catalog.value = result
        selectedProviderId.value = resolveSelectedProviderId(
          result.providers,
          selectedProviderId.value,
        )
      }
      return true
    } catch (failure) {
      if (!pendingReload && !disposed) {
        loadError.value = resolveAgentSettingsErrorMessage(failure, '配置中心暂不可用。')
      }
      return false
    }
  }

  function readCatalog(): Promise<boolean> {
    if (disposed) {
      return Promise.resolve(false)
    }
    if (activeRead) {
      return scheduleReload()
    }
    loading.value = true
    const settlingResolvers: Array<(value: boolean) => void> = []
    const run = (async () => {
      try {
        let lastOk = await executeReadOnce()
        while (pendingReload && !disposed) {
          const nextReload = pendingReload
          pendingReload = null
          settlingResolvers.push(nextReload.resolve)
          lastOk = await executeReadOnce()
        }
        const finalOk = disposed ? false : lastOk
        resolveWaiters(settlingResolvers, finalOk)
        return finalOk
      } finally {
        if (pendingReload) {
          settlingResolvers.push(pendingReload.resolve)
          pendingReload = null
        }
        resolveWaiters(settlingResolvers, false)
        loading.value = false
        activeRead = null
      }
    })()
    activeRead = run
    return run
  }

  function selectProvider(providerId: number) {
    if (selectedProviderId.value === providerId) {
      return
    }
    selectedProviderId.value = providerId
    modelQuery.value = ''
    modelTypeFilter.value = 'all'
  }

  function applyTabSwitch(target: AgentConfigTab) {
    activeTab.value = target
    visitedTabs.value = { ...visitedTabs.value, [target]: true }
    if (target !== 'routes') {
      routeFocus.value = null
    }
  }

  /** 切换内部 Tab：若当前页有未保存改动则挂起切换并弹出确认守卫，保存中则阻止切页。 */
  function requestTabSwitch(
    target: AgentConfigTab,
    handler: TabDirtyHandler,
    afterSwitch?: () => void,
  ): boolean {
    if (target === activeTab.value && !afterSwitch) {
      return true
    }
    if (handler.isPending() || tabSwitchSaving.value) {
      return false
    }
    if (target !== activeTab.value && handler.isDirty()) {
      pendingTab.value = target
      pendingTabAction = afterSwitch
      return false
    }
    applyTabSwitch(target)
    afterSwitch?.()
    return true
  }

  function consumePendingTab(): { target: AgentConfigTab; afterSwitch?: () => void } | null {
    const target = pendingTab.value
    const afterSwitch = pendingTabAction
    pendingTab.value = null
    pendingTabAction = undefined
    return target ? { target, afterSwitch } : null
  }

  async function saveAndSwitchTab(
    target: AgentConfigTab,
    handler: TabDirtyHandler,
    afterSwitch?: () => void,
  ): Promise<boolean> {
    if (!handler.save) {
      return false
    }
    tabSwitchSaving.value = true
    try {
      const saved = await handler.save()
      consumePendingTab()
      if (!saved) {
        // 保存失败时关闭切页确认弹窗，留在当前页展示表单错误让用户修正。
        return false
      }
      applyTabSwitch(target)
      afterSwitch?.()
      return true
    } finally {
      tabSwitchSaving.value = false
    }
  }

  async function decideTabSwitch(
    decision: TabSwitchDecision,
    handler: TabDirtyHandler,
  ): Promise<boolean> {
    if (!pendingTab.value) {
      return false
    }
    if (decision === 'stay') {
      consumePendingTab()
      return false
    }
    if (decision === 'discard') {
      const pending = consumePendingTab()!
      handler.discard?.()
      applyTabSwitch(pending.target)
      pending.afterSwitch?.()
      return true
    }
    return saveAndSwitchTab(pendingTab.value, handler, pendingTabAction)
  }

  /** 请求删除供应商：非空时直接拦截，空供应商弹二次确认弹窗。 */
  function requestDeleteProvider(provider: AgentProvider) {
    if (!catalog.value || deletePending.value) {
      return
    }
    deleteError.value = ''
    deleteErrorKind.value = null
    const guard = checkProviderDeletionGuard(catalog.value, provider.id)
    if (guard.blocked) {
      deleteModal.value = {
        kind: 'blocked-provider',
        provider,
        modelCount: guard.modelCount,
        reason: guard.reason,
      }
      return
    }
    deleteModal.value = { kind: 'confirm-provider', provider }
  }

  /** 请求删除模型：被任一执行链引用时直接拦截并列出所在执行链，否则弹二次确认弹窗。 */
  function requestDeleteModel(model: AgentModel) {
    if (!catalog.value || deletePending.value) {
      return
    }
    deleteError.value = ''
    deleteErrorKind.value = null
    const guard = checkModelDeletionGuard(catalog.value, model.id)
    if (guard.blocked) {
      deleteModal.value = {
        kind: 'blocked-model',
        model,
        references: guard.references,
        reason: guard.reason,
      }
      return
    }
    deleteModal.value = {
      kind: 'confirm-model',
      model,
      providerTitle: providerTitleOf(model.modelProviderId),
    }
  }

  function closeDeleteModal() {
    if (deletePending.value) {
      return
    }
    deleteModal.value = null
    deleteError.value = ''
    deleteErrorKind.value = null
  }

  /** 跳转到执行链对应场景并高亮待移出模型，辅助解除受保护删除拦截。 */
  function jumpToRouteForModel(
    model: AgentModel,
    targetType: AgentModelType,
    handler: TabDirtyHandler,
  ) {
    closeDeleteModal()
    const focus = () => {
      routeFocus.value = { type: targetType, modelId: model.id }
    }
    requestTabSwitch('routes', handler, focus)
  }

  async function executeConfirmedDelete(
    state: Extract<DeleteModalState, { kind: 'confirm-provider' | 'confirm-model' }>,
  ) {
    if (state.kind === 'confirm-provider') {
      await api.deleteProvider(state.provider.id)
      deleteModal.value = null
      feedback.success(`已删除供应商「${state.provider.title}」。`)
      return
    }
    await api.deleteModel(state.model.id)
    deleteModal.value = null
    feedback.success(`已删除模型「${state.model.modelNickname}」。`)
  }

  function isConflictBlockedError(kind: AgentSettingsErrorKind | null): boolean {
    return kind === 'model_in_route' || kind === 'provider_has_models' || kind === 'conflict'
  }

  function clearDeleteModal() {
    deleteModal.value = null
    deleteError.value = ''
    deleteErrorKind.value = null
  }

  function reconcileDeleteModalAfterConflict(
    state: Extract<DeleteModalState, { kind: 'confirm-provider' | 'confirm-model' }>,
    message: string,
  ) {
    const latest = catalog.value
    if (!latest) {
      return
    }
    if (state.kind === 'confirm-model') {
      const freshModel = latest.models.find((model) => model.id === state.model.id)
      if (!freshModel) {
        clearDeleteModal()
        return
      }
      const guard = checkModelDeletionGuard(latest, freshModel.id)
      if (guard.blocked) {
        deleteModal.value = {
          kind: 'blocked-model',
          model: freshModel,
          references: guard.references,
          reason: message,
        }
      }
      return
    }
    const freshProvider = latest.providers.find((provider) => provider.id === state.provider.id)
    if (!freshProvider) {
      clearDeleteModal()
      return
    }
    const guard = checkProviderDeletionGuard(latest, freshProvider.id)
    if (guard.blocked) {
      deleteModal.value = {
        kind: 'blocked-provider',
        provider: freshProvider,
        modelCount: guard.modelCount,
        reason: message,
      }
    }
  }

  async function handleDeleteFailure(
    failure: unknown,
    state: Extract<DeleteModalState, { kind: 'confirm-provider' | 'confirm-model' }>,
  ): Promise<DeleteMutationOutcome> {
    const errorKind = classifyAgentSettingsError(failure)
    const fallback = state.kind === 'confirm-provider' ? '删除供应商失败。' : '删除模型失败。'
    const message = resolveAgentSettingsErrorMessage(failure, fallback)
    deleteError.value = message
    deleteErrorKind.value = errorKind
    feedback.error(message)

    const needSync = shouldRefreshCatalogOnError(failure)
    const refreshed = needSync ? await readCatalog() : false
    // 404 表示对象已被删除，同步目录后可直接关闭旧确认弹窗，避免用户对着已消失记录重试。
    if (errorKind === 'not_found') {
      clearDeleteModal()
    } else if (refreshed && isConflictBlockedError(errorKind)) {
      reconcileDeleteModalAfterConflict(state, message)
    }
    return { ok: false, message, errorKind, refreshed }
  }

  async function confirmDelete(): Promise<DeleteMutationOutcome> {
    const state = deleteModal.value
    if (
      deletePending.value ||
      !state ||
      (state.kind !== 'confirm-provider' && state.kind !== 'confirm-model') ||
      isConflictBlockedError(deleteErrorKind.value)
    ) {
      return { ok: false }
    }
    deletePending.value = true
    deleteError.value = ''
    deleteErrorKind.value = null
    try {
      await executeConfirmedDelete(state)
      const refreshed = await readCatalog()
      return { ok: true, refreshed }
    } catch (failure) {
      return handleDeleteFailure(failure, state)
    } finally {
      deletePending.value = false
    }
  }

  function dispose() {
    disposed = true
    if (pendingReload) {
      const dangling = pendingReload
      pendingReload = null
      dangling.resolve(false)
    }
  }

  return {
    catalog,
    loading,
    loadError,
    activeTab,
    visitedTabs,
    selectedProviderId,
    providerQuery,
    modelQuery,
    modelTypeFilter,
    filteredProviders,
    selectedProvider,
    selectedProviderAllModels,
    selectedProviderModels,
    routeFocus,
    deleteModal,
    deletePending,
    deleteError,
    deleteErrorKind,
    pendingTab,
    tabSwitchSaving,
    modelsCountFor,
    providerTitleOf,
    readCatalog,
    selectProvider,
    requestTabSwitch,
    decideTabSwitch,
    requestDeleteProvider,
    requestDeleteModel,
    closeDeleteModal,
    jumpToRouteForModel,
    confirmDelete,
    dispose,
  }
}
