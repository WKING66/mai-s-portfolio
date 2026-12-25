import type {
  AgentModel,
  AgentModelCatalog,
  AgentModelRoute,
  AgentModelType,
  AgentProvider,
  AgentWallet,
} from '../../api/agentSettings'

/** 配置中心 5 个一级 Tab 静态元数据；界面层不展示任何内部架构分区术语。 */
export const AGENT_CONFIG_TABS = [
  { value: 'providers', label: '供应商与模型', icon: 'i-lucide-boxes' },
  { value: 'routes', label: '执行链', icon: 'i-lucide-workflow' },
  { value: 'wallets', label: '钱包', icon: 'i-lucide-wallet' },
  { value: 'prompts', label: 'Prompt', icon: 'i-lucide-text-cursor-input' },
  { value: 'site-protection', label: '站点与保护', icon: 'i-lucide-shield-check' },
] as const

export type AgentConfigTab = (typeof AGENT_CONFIG_TABS)[number]['value']
export type AgentModelTypeFilter = 'all' | '1' | '2'

export interface ModelRouteReference {
  type: AgentModelType
  sceneName: string
  shortScene: string
  rank: number
  label: string
  detail: string
}

export type ModelDeletionGuard =
  | { blocked: false; references: [] }
  | { blocked: true; references: ModelRouteReference[]; reason: string }

export type ProviderDeletionGuard =
  { blocked: false; modelCount: 0 } | { blocked: true; modelCount: number; reason: string }

const ROUTE_SCENE_META: Readonly<
  Record<AgentModelType, { sceneName: string; shortScene: string; description: string }>
> = {
  1: {
    sceneName: '对话回答（CHAT）',
    shortScene: 'Chat',
    description: '第一顺位为主模型，首段输出前遇到异常按顺位自动切换备用模型。',
  },
  2: {
    sceneName: '向量检索（EMBEDDING）',
    shortScene: 'Embedding',
    description: '链中模型的标识与有效输出维度须保持一致，保存时整条校验。',
  },
}

export function getRouteSceneMeta(type: AgentModelType) {
  return ROUTE_SCENE_META[type]
}

/** 检索某模型当前在已生效执行链（CHAT / EMBEDDING）中的所有占用顺位，供列表徽章与删前拦截复用。 */
export function getModelRouteReferences(
  routes: readonly AgentModelRoute[],
  modelId: number,
): ModelRouteReference[] {
  const refs: ModelRouteReference[] = []
  for (const route of routes) {
    const index = route.modelIds.indexOf(modelId)
    if (index === -1) {
      continue
    }
    const meta = ROUTE_SCENE_META[route.type]
    const rank = index + 1
    const roleLabel = rank === 1 ? '主用' : `备用 #${index}`
    const roleDetail = rank === 1 ? '主模型' : `备用模型 #${index}`
    refs.push({
      type: route.type,
      sceneName: meta.sceneName,
      shortScene: meta.shortScene,
      rank,
      label: `${meta.shortScene} ${roleLabel}`,
      detail: `${meta.sceneName} · 第 ${rank} 顺位（${roleDetail}）`,
    })
  }
  return refs
}

/** 本地删除模型前守卫：若已知被任一已生效执行链引用，直接拦截并列出所在执行链。 */
export function checkModelDeletionGuard(
  catalog: Pick<AgentModelCatalog, 'routes'>,
  modelId: number,
): ModelDeletionGuard {
  const references = getModelRouteReferences(catalog.routes, modelId)
  if (!references.length) {
    return { blocked: false, references: [] }
  }
  return {
    blocked: true,
    references,
    reason: '该模型正在以下执行链中引用，请先从执行链移出并保存后再删除。',
  }
}

/** 本地删除供应商前守卫：供应商下仍有关联模型时禁止直接删除，避免误操作。 */
export function checkProviderDeletionGuard(
  catalog: Pick<AgentModelCatalog, 'models'>,
  providerId: number,
): ProviderDeletionGuard {
  const modelCount = catalog.models.filter((model) => model.modelProviderId === providerId).length
  if (modelCount === 0) {
    return { blocked: false, modelCount: 0 }
  }
  return {
    blocked: true,
    modelCount,
    reason: `该供应商下仍有 ${modelCount} 个模型，请先删除其下全部模型后再删除供应商。`,
  }
}

/** 按关键词过滤供应商列表（匹配标题、供应商标识、接口地址与钱包别名）。 */
export function filterProviders(
  providers: readonly AgentProvider[],
  query: string,
): AgentProvider[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized) {
    return [...providers]
  }
  return providers.filter((provider) =>
    `${provider.title} ${provider.providerCode} ${provider.baseUrl} ${provider.walletKey ?? ''}`
      .toLocaleLowerCase()
      .includes(normalized),
  )
}

/** 按供应商、模型能力类型与关键词过滤模型列表。 */
export function filterProviderModels(
  models: readonly AgentModel[],
  providerId: number,
  query: string,
  typeFilter: AgentModelTypeFilter,
): AgentModel[] {
  const normalized = query.trim().toLocaleLowerCase()
  return models.filter((model) => {
    if (model.modelProviderId !== providerId) {
      return false
    }
    if (typeFilter !== 'all' && String(model.modelType) !== typeFilter) {
      return false
    }
    if (!normalized) {
      return true
    }
    return `${model.modelNickname} ${model.modelKey}`.toLocaleLowerCase().includes(normalized)
  })
}

/** 目录更新或删供应商后自动保持合法选中项，避免右侧详情区落空。 */
export function resolveSelectedProviderId(
  providers: readonly AgentProvider[],
  currentId: number | null,
): number | null {
  if (!providers.length) {
    return null
  }
  if (currentId !== null && providers.some((provider) => provider.id === currentId)) {
    return currentId
  }
  return providers[0]!.id
}

function countSetSymmetricDelta(savedIds: readonly number[], draftIds: readonly number[]): number {
  const savedSet = new Set(savedIds)
  const draftSet = new Set(draftIds)
  const added = draftIds.filter((id) => !savedSet.has(id)).length
  const removed = savedIds.filter((id) => !draftSet.has(id)).length
  return added + removed
}

/** 比较草稿执行链与已保存执行链的差异数，供右上角保存按钮提供克制的变更计数。 */
export function countRouteChanges(
  savedIds: readonly number[],
  draftIds: readonly number[],
): number {
  const membershipDelta = countSetSymmetricDelta(savedIds, draftIds)
  if (membershipDelta > 0) {
    return membershipDelta
  }
  const reordered = draftIds.filter((id, index) => id !== savedIds[index]).length
  return reordered > 0 ? Math.max(1, Math.ceil(reordered / 2)) : 0
}

/** 上下移动执行链中的模型顺位，越界时原样返回副本。 */
export function reorderRouteIds(
  ids: readonly number[],
  index: number,
  direction: -1 | 1,
): number[] {
  const target = index + direction
  if (index < 0 || index >= ids.length || target < 0 || target >= ids.length) {
    return [...ids]
  }
  const next = [...ids]
  const current = next[index]!
  next[index] = next[target]!
  next[target] = current
  return next
}

/** 将指定备用模型一键提升至第 1 顺位主模型。 */
export function promoteRoutePrimary(ids: readonly number[], index: number): number[] {
  if (index <= 0 || index >= ids.length) {
    return [...ids]
  }
  const next = [...ids]
  const [picked] = next.splice(index, 1)
  if (picked !== undefined) {
    next.unshift(picked)
  }
  return next
}

/** 生成无碰撞的钱包卡片稳定键，明确区分具名 walletKey 与匿名（null）钱包。 */
export function getAgentWalletKey(
  wallet: Pick<AgentWallet, 'providerCode' | 'walletKey' | 'providerIds'>,
  index: number,
): string {
  if (wallet.walletKey !== null) {
    return JSON.stringify([wallet.providerCode, 'key', wallet.walletKey])
  }
  const identity = wallet.providerIds.length
    ? [...wallet.providerIds].sort((a, b) => a - b).join(',')
    : `idx-${index}`
  return JSON.stringify([wallet.providerCode, 'anon', identity])
}

/** 格式化模型摘要参数，供舒展列表行直观展示关键能力配置。 */
export function formatModelConfigSummary(model: AgentModel): string {
  if (model.modelType === 2) {
    return model.config.dimensions ? `${model.config.dimensions} 维向量` : '未指定维度'
  }
  const tokens = model.config.maxOutputTokens ? `最大输出 ${model.config.maxOutputTokens}` : ''
  let think = ''
  if (model.config.enableThink === true) {
    think = '思考开启'
  } else if (model.config.enableThink === false) {
    think = '思考关闭'
  }
  return [tokens, think].filter(Boolean).join(' · ') || '默认参数'
}
