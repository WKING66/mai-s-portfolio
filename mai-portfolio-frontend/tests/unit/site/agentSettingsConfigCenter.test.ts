import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import * as Vue from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_SETTINGS_ERROR_CODE,
  AGENT_SETTINGS_HTTP_STATUS,
  classifyAgentSettingsError,
  resolveAgentSettingsErrorMessage,
  shouldRefreshCatalogOnError,
  useAgentSettingsApi,
  type AgentModel,
  type AgentModelCatalog,
  type AgentProvider,
} from '../../../app/api/agentSettings'
import { ApiRequestError } from '../../../app/api/request'
import { AUTH_ACCESS } from '../../../app/constants/auth'
import {
  useAgentConfigCenter,
  type TabDirtyHandler,
} from '../../../app/composables/useAgentConfigCenter'
import {
  AGENT_CONFIG_TABS,
  checkModelDeletionGuard,
  checkProviderDeletionGuard,
  countRouteChanges,
  filterProviderModels,
  filterProviders,
  formatModelConfigSummary,
  getAgentWalletKey,
  getModelRouteReferences,
  promoteRoutePrimary,
  reorderRouteIds,
} from '../../../app/utils/agent/configCenter'

const authRequest = vi.hoisted(() => vi.fn())
const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: () => ({ request: authRequest }),
}))
vi.mock('../../../app/composables/useFeedback', () => ({
  useFeedback: () => feedback,
}))

function readFrontendSource(relativePath: string): string {
  return readFileSync(new URL(`../../../${relativePath}`, import.meta.url), 'utf8')
}

/** 按花括号配平截取目标函数体，避免源码契约断言跨函数误命中。 */
function extractFunctionBlock(source: string, signature: string): string {
  const start = source.indexOf(signature)
  if (start < 0) {
    throw new Error(`未找到函数签名: ${signature}`)
  }
  const openBrace = source.indexOf('{', start + signature.length)
  if (openBrace < 0) {
    throw new Error(`函数缺少起始花括号: ${signature}`)
  }
  let depth = 0
  for (let index = openBrace; index < source.length; index += 1) {
    const ch = source[index]
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return source.slice(start, index + 1)
      }
    }
  }
  throw new Error(`函数花括号未闭合: ${signature}`)
}

function sampleProvider(overrides: Partial<AgentProvider> = {}): AgentProvider {
  return {
    id: 1,
    title: '阿里云百炼',
    providerCode: 'bailian',
    apiProtocol: 1,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    walletKey: 'bailian-main',
    keyConfigured: true,
    revision: 3,
    ...overrides,
  }
}

function sampleModel(overrides: Partial<AgentModel> = {}): AgentModel {
  return {
    id: 101,
    modelProviderId: 1,
    modelKey: 'qwen-plus',
    modelNickname: 'Qwen Plus',
    modelType: 1,
    config: { maxOutputTokens: 2048, enableThink: false },
    isActive: true,
    revision: 2,
    ...overrides,
  }
}

function sampleCatalog(overrides: Partial<AgentModelCatalog> = {}): AgentModelCatalog {
  return {
    providers: [
      sampleProvider({ id: 1, title: '阿里云百炼', providerCode: 'bailian' }),
      sampleProvider({
        id: 2,
        title: 'DeepSeek 官方',
        providerCode: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        walletKey: null,
        keyConfigured: false,
      }),
    ],
    models: [
      sampleModel({ id: 101, modelProviderId: 1, modelNickname: 'Qwen Plus', modelType: 1 }),
      sampleModel({
        id: 102,
        modelProviderId: 1,
        modelKey: 'text-embedding-v3',
        modelNickname: '百炼向量 v3',
        modelType: 2,
        config: { dimensions: 1024 },
      }),
      sampleModel({
        id: 103,
        modelProviderId: 1,
        modelKey: 'qwen-turbo',
        modelNickname: 'Qwen Turbo',
        modelType: 1,
        isActive: false,
      }),
    ],
    routes: [
      { type: 1, modelIds: [101] },
      { type: 2, modelIds: [102] },
    ],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('数字人配置中心 API 与协议错误码契约', () => {
  it('deleteProvider 与 deleteModel 调用受保护 DELETE 端点并要求 OWNER 权限，返回删除确认载荷', async () => {
    authRequest
      .mockResolvedValueOnce({ id: 12, deleted: true })
      .mockResolvedValueOnce({ id: 88, deleted: true })
    const api = useAgentSettingsApi()

    await expect(api.deleteProvider(12)).resolves.toEqual({ id: 12, deleted: true })
    expect(authRequest).toHaveBeenLastCalledWith(
      '/api/v1/admin/agent/settings/catalog/providers/12',
      { method: 'DELETE' },
      AUTH_ACCESS.OWNER,
      '删除供应商失败',
    )

    await expect(api.deleteModel(88)).resolves.toEqual({ id: 88, deleted: true })
    expect(authRequest).toHaveBeenLastCalledWith(
      '/api/v1/admin/agent/settings/catalog/models/88',
      { method: 'DELETE' },
      AUTH_ACCESS.OWNER,
      '删除模型失败',
    )
  })

  it('集中识别 409/404 与业务错误码并决策自动刷新目录与中文提示', () => {
    const inRoute = new ApiRequestError(
      '模型仍在执行链中引用，无法删除。',
      AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
      AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE,
    )
    const hasModels = new ApiRequestError(
      '',
      AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
      AGENT_SETTINGS_ERROR_CODE.PROVIDER_HAS_MODELS,
    )
    const conflict = new ApiRequestError(
      '目录已被其他操作更新',
      AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
      AGENT_SETTINGS_ERROR_CODE.CONFLICT,
    )
    const notFound = new ApiRequestError(
      '',
      AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND,
      AGENT_SETTINGS_ERROR_CODE.NOT_FOUND,
    )
    const unknown = new Error('网络超时')

    expect(classifyAgentSettingsError(inRoute)).toBe('model_in_route')
    expect(shouldRefreshCatalogOnError(inRoute)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(inRoute, '兜底')).toBe(
      '模型仍在执行链中引用，无法删除。',
    )

    expect(classifyAgentSettingsError(hasModels)).toBe('provider_has_models')
    expect(shouldRefreshCatalogOnError(hasModels)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(hasModels, '兜底')).toContain('先删除其下全部模型')

    expect(classifyAgentSettingsError(conflict)).toBe('conflict')
    expect(shouldRefreshCatalogOnError(conflict)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(conflict, '兜底')).toBe('目录已被其他操作更新')

    expect(classifyAgentSettingsError(notFound)).toBe('not_found')
    expect(shouldRefreshCatalogOnError(notFound)).toBe(true)
    expect(resolveAgentSettingsErrorMessage(notFound, '兜底')).toContain('不存在或已被删除')

    expect(classifyAgentSettingsError(unknown)).toBe('unknown')
    expect(shouldRefreshCatalogOnError(unknown)).toBe(false)
    expect(resolveAgentSettingsErrorMessage(unknown, '兜底')).toBe('网络超时')
  })
})

describe('5 Tab 收口、界面去内部术语与固定视口工作台结构', () => {
  it('收口为 5 个清晰 Tab 且顺序与文案准确', () => {
    expect(AGENT_CONFIG_TABS.map((item) => [item.value, item.label])).toEqual([
      ['providers', '供应商与模型'],
      ['routes', '执行链'],
      ['wallets', '钱包'],
      ['prompts', 'Prompt'],
      ['site-protection', '站点与保护'],
    ])
  })

  it('所有配置中心界面文件均不出现内部架构术语，且保留固定视口、顶部执行链操作栏与离开守卫', () => {
    const uiFiles = [
      'app/pages/admin/agent-settings.vue',
      'app/components/admin/AgentSettingsEditor.vue',
      'app/components/admin/AgentProvidersWorkspace.vue',
      'app/components/admin/AgentCatalogDeleteModal.vue',
      'app/components/admin/AgentExecutionChain.vue',
      'app/components/admin/AgentUnsavedSwitchModal.vue',
      'app/components/admin/AgentWallets.vue',
      'app/components/admin/AgentPromptEditor.vue',
      'app/components/admin/AgentSiteProtectionPanel.vue',
      'app/components/admin/AgentSiteSettings.vue',
    ]

    for (const file of uiFiles) {
      const content = readFrontendSource(file)
      expect(content).not.toContain('模型网关域')
      expect(content).not.toContain('站点业务域')
    }

    const pageSource = readFrontendSource('app/pages/admin/agent-settings.vue')
    expect(pageSource).toContain('contained')

    const routeSource = readFrontendSource('app/components/admin/AgentExecutionChain.vue')
    const headerMatch = routeSource.match(/<header[\s\S]*?<\/header>/)
    expect(headerMatch?.[0]).toContain('撤销更改')
    expect(headerMatch?.[0]).toContain('保存执行链')
    expect(routeSource).not.toContain('撤销未保存修改')

    const editorSource = readFrontendSource('app/components/admin/AgentSettingsEditor.vue')
    expect(editorSource).toContain('useAdminFormLeave(dirty, saving)')
    expect(editorSource).toContain('AgentUnsavedSwitchModal')
    expect(editorSource).toContain('AgentSiteProtectionPanel')
  })

  it('表单提示统一收口到 Label 悬浮浮层，保留控件无障碍描述关联且不嵌套交互控件', () => {
    const formFiles = [
      'app/components/admin/AgentProviderEditor.vue',
      'app/components/admin/AgentModelEditor.vue',
      'app/components/admin/AgentSiteSettings.vue',
      'app/components/admin/AgentPromptEditor.vue',
    ]

    for (const file of formFiles) {
      const content = readFrontendSource(file)
      expect(content).toContain('AdminFieldLabelHint')
      expect(content).not.toMatch(/<USwitch[^>]*:?\bdescription=/)
      expect(content).not.toMatch(
        /<template #label>[\s\S]*?AdminFieldLabelHint[\s\S]*?<\/template>/,
      )
    }

    const fieldEditors = [
      'app/components/admin/AgentProviderEditor.vue',
      'app/components/admin/AgentModelEditor.vue',
      'app/components/admin/AgentPromptEditor.vue',
    ]
    for (const file of fieldEditors) {
      const content = readFrontendSource(file)
      const hintedFields = content.match(/<UFormField[\s\S]*?:description=[\s\S]*?>/g) ?? []
      expect(hintedFields.length).toBeGreaterThan(0)
      for (const fieldTag of hintedFields) {
        expect(fieldTag).toContain("description: 'sr-only'")
        expect(fieldTag).toContain("container: 'mt-0'")
      }
    }

    const switchEditors = [
      'app/components/admin/AgentModelEditor.vue',
      'app/components/admin/AgentSiteSettings.vue',
    ]
    for (const file of switchEditors) {
      const content = readFrontendSource(file)
      expect(content).toMatch(/<USwitch[\s\S]*?:aria-describedby=/)
      expect(content).toMatch(/<AdminFieldLabelHint[\s\S]*?:description-id=/)
    }

    const providerSource = readFrontendSource('app/components/admin/AgentProviderEditor.vue')
    expect(providerSource).toContain("provider?.keyConfigured ? '已配置' : '未配置'")
    expect(providerSource).toContain(
      ":placeholder=\"provider?.keyConfigured ? '留空保留现有密钥' : '输入 API 密钥'\"",
    )

    const hintSource = readFrontendSource('app/components/admin/AdminFieldLabelHint.vue')
    expect(hintSource).toContain('UTooltip')
    expect(hintSource).toContain(':disable-closing-trigger="true"')
    expect(hintSource).toContain(':reference="wrapperRef ?? undefined"')
    expect(hintSource).toContain(':aria-expanded="open"')
    expect(hintSource).toContain('onEscapeKeyDown: dismiss')
    expect(hintSource).toContain('onPointerDownOutside: handlePointerDownOutside')
    expect(hintSource).toContain('whitespace-normal break-words')
  })
})

interface TestNode {
  kind: 'element' | 'text' | 'comment'
  tag: string
  text: string
  props: Record<string, unknown>
  children: TestNode[]
  parent: TestNode | null
  contains: (target: unknown) => boolean
}

function createTestNode(kind: TestNode['kind'], tag = '', text = ''): TestNode {
  const node: TestNode = {
    kind,
    tag,
    text,
    props: {},
    children: [],
    parent: null,
    contains: (target) => node === target || node.children.some((child) => child.contains(target)),
  }
  return node
}

function removeChildNode(child: TestNode) {
  const parent = child.parent
  if (!parent) {
    return
  }
  const index = parent.children.indexOf(child)
  if (index >= 0) {
    parent.children.splice(index, 1)
  }
  child.parent = null
}

function insertChildNode(child: TestNode, parent: TestNode, anchor: TestNode | null) {
  removeChildNode(child)
  child.parent = parent
  const index = anchor ? parent.children.indexOf(anchor) : -1
  if (index >= 0) {
    parent.children.splice(index, 0, child)
  } else {
    parent.children.push(child)
  }
}

const testRenderer = Vue.createRenderer<TestNode, TestNode>({
  createElement: (tag) => createTestNode('element', tag),
  createText: (text) => createTestNode('text', '', text),
  createComment: (text) => createTestNode('comment', '', text),
  setText: (node, text) => {
    node.text = text
  },
  setElementText: (node, text) => {
    node.children = [createTestNode('text', '', text)]
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => {
    const siblings = node.parent?.children
    if (!siblings) {
      return null
    }
    const index = siblings.indexOf(node)
    return index >= 0 ? (siblings[index + 1] ?? null) : null
  },
  insert: insertChildNode,
  remove: removeChildNode,
  patchProp: (el, key, _prev, next) => {
    el.props[key] = next
  },
})

function findNode(root: TestNode, predicate: (node: TestNode) => boolean): TestNode | null {
  if (predicate(root)) {
    return root
  }
  for (const child of root.children) {
    const hit = findNode(child, predicate)
    if (hit) {
      return hit
    }
  }
  return null
}

function readNodeText(node: TestNode): string {
  if (node.kind === 'text') {
    return node.text
  }
  return node.children.map(readNodeText).join('')
}

function readEventHandler(node: TestNode, eventName: string): ((event?: unknown) => void) | null {
  const key = `on${eventName[0]!.toUpperCase()}${eventName.slice(1)}`
  const handler = node.props[key]
  if (typeof handler === 'function') {
    return handler as (event?: unknown) => void
  }
  return null
}

function createFakeEvent(target: TestNode | null = null) {
  let defaultPrevented = false
  return {
    target,
    detail: { originalEvent: { target } },
    preventDefault() {
      defaultPrevented = true
    },
    get defaultPrevented() {
      return defaultPrevented
    },
  }
}

function compileLabelHintComponent() {
  const source = readFrontendSource('app/components/admin/AdminFieldLabelHint.vue')
  const { descriptor } = parse(source, { filename: 'AdminFieldLabelHint.vue' })
  const { code, errors } = compileTemplate({
    source: descriptor.template!.content,
    filename: 'AdminFieldLabelHint.vue',
    id: 'AdminFieldLabelHint',
    compilerOptions: { mode: 'function', isTS: true },
  })
  if (errors.length) {
    throw new Error(`AdminFieldLabelHint 模板编译失败: ${errors.join('; ')}`)
  }
  const render = new Function(
    'Vue',
    transpileModule(code, {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
    }).outputText,
  )(Vue) as Vue.RenderFunction
  const script = transpileModule(descriptor.scriptSetup!.content, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText
  return { render, script }
}

function mountLabelHint(props: {
  label: string
  hint: string
  forId?: string
  descriptionId?: string
  required?: boolean
}) {
  const { render, script } = compileLabelHintComponent()
  const docListeners = new Map<string, Set<() => void>>()
  const fakeDocument = {
    addEventListener(name: string, fn: () => void) {
      const bucket = docListeners.get(name) ?? new Set<() => void>()
      bucket.add(fn)
      docListeners.set(name, bucket)
    },
    removeEventListener(name: string, fn: () => void) {
      docListeners.get(name)?.delete(fn)
    },
    emit(name: string) {
      for (const fn of [...(docListeners.get(name) ?? [])]) {
        fn()
        docListeners.get(name)?.delete(fn)
      }
    },
  }

  let latestTooltipProps: Record<string, unknown> = {}
  let emitTooltipUpdateOpen: ((value: boolean) => void) | undefined

  const UTooltipStub = Vue.defineComponent({
    name: 'UTooltip',
    props: {
      open: { type: Boolean, default: false },
      text: { type: String, default: '' },
      reference: { type: Object, default: undefined },
      disableClosingTrigger: { type: Boolean, default: false },
      content: { type: Object, default: undefined },
      ui: { type: Object, default: undefined },
    },
    emits: ['update:open'],
    setup(stubProps, { slots, emit }) {
      emitTooltipUpdateOpen = (value: boolean) => emit('update:open', value)
      return () => {
        latestTooltipProps = { ...stubProps }
        const triggerNodes = slots.default?.() ?? []
        const contentNodes = stubProps.open ? (slots.content?.() ?? []) : []
        return Vue.h('div', { 'data-tooltip-root': 'true', 'data-open': String(stubProps.open) }, [
          ...triggerNodes,
          ...(contentNodes.length
            ? [Vue.h('div', { 'data-tooltip-content': 'true' }, contentNodes)]
            : []),
        ])
      }
    },
  })

  const UIconStub = Vue.defineComponent({
    name: 'UIcon',
    props: { name: { type: String, required: true } },
    setup: (iconProps) => () =>
      Vue.h('span', { 'data-icon': iconProps.name, 'aria-hidden': 'true' }),
  })

  const container = createTestNode('element', 'root')
  const app = testRenderer.createApp(
    Vue.defineComponent({
      components: { UTooltip: UTooltipStub, UIcon: UIconStub },
      props: {
        label: { type: String, required: true },
        hint: { type: String, required: true },
        forId: { type: String, default: undefined },
        descriptionId: { type: String, default: undefined },
        required: { type: Boolean, default: false },
      },
      setup(componentProps) {
        const wrapperRef = Vue.shallowRef<TestNode | null>(null)
        const bindings = runInNewContext(
          script +
            '\n;({ wrapperRef, hovered, focused, pinned, open, handlePointerDown, handleEnter, handleLeave, handleFocus, handleBlur, dismiss, handlePointerDownOutside, handleToggle, handleOpenChange })',
          {
            ...Vue,
            defineProps: () => componentProps,
            useTemplateRef: () => wrapperRef,
            document: fakeDocument,
            setTimeout,
            clearTimeout,
          },
        ) as Record<string, unknown>
        return bindings
      },
      render,
    }),
    props,
  )
  app.mount(container)

  const getButton = () => findNode(container, (node) => node.tag === 'button')!
  const getLabel = () => findNode(container, (node) => node.tag === 'label')
  const getHoverZone = () =>
    findNode(
      container,
      (node) => node.tag === 'span' && typeof node.props.onPointerenter === 'function',
    )!
  const getContentSpan = () => {
    const contentRoot = findNode(container, (node) => node.props['data-tooltip-content'] === 'true')
    return contentRoot ? findNode(contentRoot, (node) => node.tag === 'span') : null
  }
  const getSrOnlyDesc = () =>
    findNode(container, (node) => node.tag === 'span' && node.props.class === 'sr-only')

  async function dispatch(node: TestNode, eventName: string, event = createFakeEvent()) {
    const handler = readEventHandler(node, eventName)
    handler?.(event)
    await Vue.nextTick()
    return event
  }

  /** 模拟 Reka UI TooltipTrigger / TooltipContent 点击顺序：打开态下先触发 pointerDownOutside。 */
  async function activateButton(withPointer = false) {
    const button = getButton()
    if (withPointer) {
      await dispatch(button, 'pointerdown')
      if (latestTooltipProps.open) {
        const outsideEvent = createFakeEvent(button)
        if (latestTooltipProps.disableClosingTrigger) {
          outsideEvent.preventDefault()
        }
        await triggerContentCallback('onPointerDownOutside', outsideEvent)
      }
      fakeDocument.emit('pointerup')
      await dispatch(button, 'focus')
    }
    if (!latestTooltipProps.disableClosingTrigger) {
      emitTooltipUpdateOpen?.(false)
      await Vue.nextTick()
    }
    return dispatch(button, 'click')
  }

  async function triggerContentCallback(
    name: 'onEscapeKeyDown' | 'onPointerDownOutside',
    event = createFakeEvent(),
  ) {
    const contentConfig = latestTooltipProps.content as Record<
      string,
      ((payload?: ReturnType<typeof createFakeEvent>) => void) | undefined
    >
    contentConfig?.[name]?.(event)
    await Vue.nextTick()
    return event
  }

  async function emitGraceExit() {
    emitTooltipUpdateOpen?.(false)
    await Vue.nextTick()
  }

  return {
    container,
    getButton,
    getLabel,
    getHoverZone,
    getContentSpan,
    getSrOnlyDesc,
    getTooltipProps: () => latestTooltipProps,
    dispatch,
    activateButton,
    triggerContentCallback,
    emitGraceExit,
    unmount: () => app.unmount(),
  }
}

describe('AdminFieldLabelHint 真实渲染交互与无障碍行为', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('悬停标签打开，移入浮层保持打开，移出浮层后延迟关闭', async () => {
    vi.useFakeTimers()
    const mounted = mountLabelHint({
      label: '供应商标识',
      hint: '同一计费平台使用相同标识。',
      forId: 'provider-code',
      descriptionId: 'provider-code-desc',
      required: true,
    })

    expect(mounted.getLabel()?.props.for).toBe('provider-code')
    expect(findNode(mounted.getLabel()!, (node) => node.tag === 'button')).toBeNull()
    expect(mounted.getSrOnlyDesc()?.props.id).toBe('provider-code-desc')
    expect(readNodeText(mounted.getSrOnlyDesc()!)).toBe('同一计费平台使用相同标识。')
    expect(mounted.getButton().props['aria-expanded']).toBe(false)

    await mounted.dispatch(mounted.getHoverZone(), 'pointerenter')
    expect(mounted.getButton().props['aria-expanded']).toBe(true)
    expect(readNodeText(mounted.getContentSpan()!)).toBe('同一计费平台使用相同标识。')

    // 纯悬停下指针仍在标签容器内时，Reka 提前发出的 update:open(false) 不得误关浮层
    await mounted.emitGraceExit()
    expect(mounted.getButton().props['aria-expanded']).toBe(true)
    expect(mounted.getContentSpan()).not.toBeNull()

    await mounted.dispatch(mounted.getHoverZone(), 'pointerleave')
    vi.advanceTimersByTime(160)
    await Vue.nextTick()
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    await mounted.dispatch(mounted.getContentSpan()!, 'pointerenter')
    vi.advanceTimersByTime(300)
    await Vue.nextTick()
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    // 指针位于浮层内容内收到 Reka update:open(false) 也应保持打开
    await mounted.emitGraceExit()
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    await mounted.dispatch(mounted.getContentSpan()!, 'pointerleave')
    vi.advanceTimersByTime(240)
    await Vue.nextTick()
    expect(mounted.getButton().props['aria-expanded']).toBe(false)
    expect(mounted.getContentSpan()).toBeNull()
    mounted.unmount()
  })

  it('聚焦打开后再次激活可关闭与重开，且点击帮助按钮不触发表单提交', async () => {
    vi.useFakeTimers()
    const mounted = mountLabelHint({
      label: 'API 地址',
      hint: '填写基础接口地址。',
      forId: 'api-base-url',
    })

    expect(mounted.getButton().props.type).toBe('button')
    expect(mounted.getTooltipProps().disableClosingTrigger).toBe(true)

    await mounted.dispatch(mounted.getButton(), 'focus')
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    const closeEvent = await mounted.activateButton(false)
    expect(closeEvent.defaultPrevented).toBe(true)
    expect(mounted.getButton().props['aria-expanded']).toBe(false)

    const reopenEvent = await mounted.activateButton(false)
    expect(reopenEvent.defaultPrevented).toBe(true)
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    // 模拟启用 disableClosingTrigger 时点击已打开按钮：先触发 defaultPrevented=true 的 pointerDownOutside，再 click 稳定关闭
    const touchCloseEvent = await mounted.activateButton(true)
    expect(touchCloseEvent.defaultPrevented).toBe(true)
    expect(mounted.getButton().props['aria-expanded']).toBe(false)

    const touchOpenEvent = await mounted.activateButton(true)
    expect(touchOpenEvent.defaultPrevented).toBe(true)
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    // 点击同一标签容器内的 label 文本（目标位于 wrapperRef 内）同样不得误清打开态
    await mounted.triggerContentCallback(
      'onPointerDownOutside',
      createFakeEvent(mounted.getLabel()!),
    )
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    // 点击组件外部（defaultPrevented: false）应立即关闭
    const outsideNode = createTestNode('element', 'div')
    await mounted.triggerContentCallback('onPointerDownOutside', createFakeEvent(outsideNode))
    expect(mounted.getButton().props['aria-expanded']).toBe(false)
    mounted.unmount()
  })

  it('指针移出及 Reka 宽限区退出不会误关焦点打开态，Escape/点击外部/失焦可正常关闭', async () => {
    vi.useFakeTimers()
    const mounted = mountLabelHint({ label: '钱包别名', hint: '共用计费账户填相同别名。' })

    await mounted.dispatch(mounted.getButton(), 'focus')
    await mounted.dispatch(mounted.getHoverZone(), 'pointerenter')
    await mounted.dispatch(mounted.getHoverZone(), 'pointerleave')
    vi.advanceTimersByTime(500)
    await mounted.emitGraceExit()
    expect(mounted.getButton().props['aria-expanded']).toBe(true)

    await mounted.triggerContentCallback('onEscapeKeyDown')
    expect(mounted.getButton().props['aria-expanded']).toBe(false)

    await mounted.activateButton(true)
    expect(mounted.getButton().props['aria-expanded']).toBe(true)
    const outsideEvent = createFakeEvent(createTestNode('element', 'div'))
    expect(outsideEvent.defaultPrevented).toBe(false)
    await mounted.triggerContentCallback('onPointerDownOutside', outsideEvent)
    expect(mounted.getButton().props['aria-expanded']).toBe(false)

    await mounted.dispatch(mounted.getButton(), 'focus')
    expect(mounted.getButton().props['aria-expanded']).toBe(true)
    await mounted.dispatch(mounted.getButton(), 'blur')
    expect(mounted.getButton().props['aria-expanded']).toBe(false)
    mounted.unmount()
  })
})

describe('Master-Detail 筛选、执行链辅助与受保护删除纯规则', () => {
  it('按关键词与能力类型筛选供应商和模型，并格式化模型摘要', () => {
    const catalog = sampleCatalog()
    expect(filterProviders(catalog.providers, 'deepseek').map((p) => p.id)).toEqual([2])
    expect(filterProviders(catalog.providers, 'bailian-main').map((p) => p.id)).toEqual([1])

    expect(filterProviderModels(catalog.models, 1, '', '2').map((m) => m.id)).toEqual([102])
    expect(filterProviderModels(catalog.models, 1, 'turbo', '1').map((m) => m.id)).toEqual([103])

    expect(formatModelConfigSummary(catalog.models[0]!)).toBe('最大输出 2048 · 思考关闭')
    expect(formatModelConfigSummary(catalog.models[1]!)).toBe('1024 维向量')
  })

  it('准确识别执行链引用、计算顺位变更与调整主备顺序', () => {
    const catalog = sampleCatalog({
      routes: [
        { type: 1, modelIds: [101, 103] },
        { type: 2, modelIds: [102] },
      ],
    })

    expect(getModelRouteReferences(catalog.routes, 101)).toEqual([
      expect.objectContaining({ type: 1, rank: 1, label: 'Chat 主用' }),
    ])
    expect(getModelRouteReferences(catalog.routes, 103)).toEqual([
      expect.objectContaining({ type: 1, rank: 2, label: 'Chat 备用 #1' }),
    ])
    expect(checkModelDeletionGuard(catalog, 101).blocked).toBe(true)
    expect(checkProviderDeletionGuard(catalog, 1)).toEqual(
      expect.objectContaining({ blocked: true, modelCount: 3 }),
    )
    expect(checkProviderDeletionGuard(catalog, 2)).toEqual({ blocked: false, modelCount: 0 })

    expect(reorderRouteIds([101, 103, 104], 1, -1)).toEqual([103, 101, 104])
    expect(promoteRoutePrimary([101, 103, 104], 2)).toEqual([104, 101, 103])
    expect(countRouteChanges([101, 103], [103, 101])).toBe(1)
    expect(countRouteChanges([101], [101, 103])).toBe(1)

    // 钱包稳定 key 区分具名 walletKey 与匿名（null）钱包，避免 walletKey='0' 与 null+index=0 碰撞
    const nullWalletKey = getAgentWalletKey(
      { providerCode: 'bailian', walletKey: null, providerIds: [] },
      0,
    )
    const zeroWalletKey = getAgentWalletKey(
      { providerCode: 'bailian', walletKey: '0', providerIds: [1] },
      1,
    )
    const namedAnonLikeKey = getAgentWalletKey(
      { providerCode: 'bailian', walletKey: 'anon:1', providerIds: [2] },
      2,
    )
    const anonWithProviderIds = getAgentWalletKey(
      { providerCode: 'bailian', walletKey: null, providerIds: [3, 1] },
      0,
    )
    const anonSameProvidersReordered = getAgentWalletKey(
      { providerCode: 'bailian', walletKey: null, providerIds: [1, 3] },
      4,
    )
    expect(nullWalletKey).not.toBe(zeroWalletKey)
    expect(namedAnonLikeKey).not.toBe(anonWithProviderIds)
    expect(anonWithProviderIds).toBe(anonSameProvidersReordered)
  })

  it('审查修复契约：执行链部分保存刷目录、Prompt 载入确认与防漂移、窄栏容器查询与 320px 换行保护', () => {
    const routeSource = readFrontendSource('app/components/admin/AgentExecutionChain.vue')
    // High #1: 精确限定在 saveChanges 函数体内，验证在循环早期失败 return false 后仍通过 finally 刷新目录
    const saveChangesBody = extractFunctionBlock(
      routeSource,
      'async function saveChanges(): Promise<boolean>',
    )
    expect(saveChangesBody).toContain('let shouldRefresh = false')
    expect(saveChangesBody).toContain(
      'if (result.shouldRefresh) {\n        shouldRefresh = true\n      }',
    )
    expect(saveChangesBody).toContain(
      "finally {\n    pending.value = false\n    if (shouldRefresh) {\n      emit('saved')\n    }\n  }",
    )
    expect(saveChangesBody.indexOf('if (!result.ok)')).toBeGreaterThan(
      saveChangesBody.indexOf('if (result.shouldRefresh)'),
    )

    // Medium #2: 精确限定在 saveActive 函数体内，验证 await 前快照 targetMeta 并在 finally 刷新目录
    const saveActiveBody = extractFunctionBlock(
      routeSource,
      'async function saveActive(): Promise<boolean>',
    )
    expect(saveActiveBody).toContain('const targetMeta = getRouteSceneMeta(targetType)')
    expect(saveActiveBody.indexOf('getRouteSceneMeta(targetType)')).toBeLessThan(
      saveActiveBody.indexOf('await saveScene(targetType)'),
    )
    expect(saveActiveBody).toContain('feedback.success(`${targetMeta.sceneName}执行链已保存。`)')
    expect(saveActiveBody).toContain(
      "finally {\n    pending.value = false\n    if (shouldRefresh) {\n      emit('saved')\n    }\n  }",
    )

    // Medium #3: 场景切换按钮组在 320px 下可换行且不裁切
    const sceneSwitcherMatch = routeSource.match(/<div[\s\S]*?aria-label="执行链场景切换"[\s\S]*?>/)
    expect(sceneSwitcherMatch?.[0]).toContain('flex w-full max-w-full flex-wrap items-center gap-1')

    const promptSource = readFrontendSource('app/components/admin/AgentPromptEditor.vue')
    // High #2: 精确限定在 copyPreviewToEditor 函数体内，确认复用 confirmSwitch 守卫后才覆盖编辑器正文
    const copyPreviewBody = extractFunctionBlock(promptSource, 'function copyPreviewToEditor()')
    expect(copyPreviewBody).toContain('confirmSwitch(() => {')
    expect(copyPreviewBody).toContain('content.value = snapshot.content')
    expect(copyPreviewBody).toContain("viewMode.value = 'edit'")

    // Medium #2: 精确限定在 activateVersion / publishVersion 函数体内验证防漂移逻辑
    const activateVersionBody = extractFunctionBlock(
      promptSource,
      'async function activateVersion(prompt: AgentPrompt, targetVersion: AgentPromptVersion)',
    )
    expect(activateVersionBody).toContain('`已切换到 v${targetVersion.versionNo}。`')
    expect(activateVersionBody).not.toContain('preview.value')

    const publishVersionBody = extractFunctionBlock(
      promptSource,
      'async function publishVersion(prompt: AgentPrompt)',
    )
    expect(publishVersionBody.indexOf('const initialVersionId = versionId.value')).toBeLessThan(
      publishVersionBody.indexOf('await api.publish('),
    )
    expect(publishVersionBody).toContain(
      "viewMode.value === 'edit' && versionId.value === initialVersionId",
    )

    const workspaceSource = readFrontendSource('app/components/admin/AgentProvidersWorkspace.vue')
    // Medium #3: 模型列表按右栏容器查询 @container/models + @3xl/models: 自适应，长 providerCode 允许截断/换行
    const modelSectionMatch = workspaceSource.match(
      /<section[\s\S]*?v-if="selectedProvider"[\s\S]*?>/,
    )
    expect(modelSectionMatch?.[0]).toContain('@container/models')
    expect(workspaceSource).toContain('@3xl/models:grid')
    expect(workspaceSource).not.toContain('md:grid-cols-[minmax(220px')
    expect(workspaceSource).toContain('min-w-0 flex-1 truncate font-mono')
    expect(workspaceSource).toContain('min-w-0 break-all text-xs text-muted')

    const deleteModalSource = readFrontendSource('app/components/admin/AgentCatalogDeleteModal.vue')
    // Medium #1: 409 冲突锁定态禁止重复点击确认删除，pending 期间禁止误关弹窗
    expect(deleteModalSource).toContain(
      '<UModal v-model:open="open" :title="title" :dismissible="!pending">',
    )
    expect(deleteModalSource).toContain('isConflictLocked')
    expect(deleteModalSource).toMatch(
      /<UButton[\s\S]*?v-if="!isConflictLocked"[\s\S]*?确认删除[\s\S]*?<\/UButton>/,
    )

    const walletSource = readFrontendSource('app/components/admin/AgentWallets.vue')
    // Low: 钱包列表使用无碰撞稳定 key 辅助函数
    expect(walletSource).toContain(':key="getAgentWalletKey(wallet, index)"')
  })
})

describe('配置中心状态协调：Master-Detail 切换、受保护删除与未保存切 Tab 守卫', () => {
  it('加载目录后默认选中首家供应商，切换供应商时自动重置模型筛选条件', async () => {
    const catalog = sampleCatalog()
    authRequest.mockResolvedValueOnce(catalog)

    const center = useAgentConfigCenter()
    expect(await center.readCatalog()).toBe(true)
    expect(center.selectedProvider.value?.id).toBe(1)
    expect(center.selectedProviderModels.value).toHaveLength(3)

    center.modelQuery.value = 'turbo'
    center.modelTypeFilter.value = '1'
    expect(center.selectedProviderModels.value.map((m) => m.id)).toEqual([103])

    center.selectProvider(2)
    expect(center.selectedProvider.value?.id).toBe(2)
    expect(center.modelQuery.value).toBe('')
    expect(center.modelTypeFilter.value).toBe('all')
    expect(center.selectedProviderModels.value).toEqual([])
  })

  it('删除执行链占用模型或非空供应商时在本地直接拦截，并支持一键跳转执行链定位', async () => {
    const catalog = sampleCatalog()
    authRequest.mockResolvedValueOnce(catalog)

    const center = useAgentConfigCenter()
    await center.readCatalog()

    // 1. 占用中的模型在本地拦截，不触发 DELETE 请求
    const usedModel = catalog.models[0]!
    center.requestDeleteModel(usedModel)
    expect(center.deleteModal.value?.kind).toBe('blocked-model')
    if (center.deleteModal.value?.kind === 'blocked-model') {
      expect(center.deleteModal.value.references[0]?.detail).toContain('对话回答（CHAT）')
    }
    expect(authRequest).toHaveBeenCalledTimes(1)

    // 点击「前往执行链」切换至 routes Tab 并记录高亮定位目标
    const cleanHandler: TabDirtyHandler = { isDirty: () => false, isPending: () => false }
    center.jumpToRouteForModel(usedModel, 1, cleanHandler)
    expect(center.deleteModal.value).toBeNull()
    expect(center.activeTab.value).toBe('routes')
    expect(center.routeFocus.value).toEqual({ type: 1, modelId: 101 })

    // 2. 仍有模型的供应商在本地拦截，不触发 DELETE 请求
    center.requestDeleteProvider(catalog.providers[0]!)
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({ kind: 'blocked-provider', modelCount: 3 }),
    )
    expect(authRequest).toHaveBeenCalledTimes(1)
  })

  it('未占用模型与空供应商经二次确认后调用 DELETE 并刷新目录；服务端 409/404 自动回源同步', async () => {
    const initial = sampleCatalog()
    const afterDeleteModel = sampleCatalog({
      models: initial.models.filter((m) => m.id !== 103),
    })
    const afterDeleteProvider = sampleCatalog({
      providers: [initial.providers[0]!],
      models: afterDeleteModel.models,
    })

    authRequest
      .mockResolvedValueOnce(initial) // 初始 read
      .mockResolvedValueOnce({ id: 103, deleted: true }) // DELETE model 103
      .mockResolvedValueOnce(afterDeleteModel) // 删后自动刷新
      .mockResolvedValueOnce({ id: 2, deleted: true }) // DELETE provider 2
      .mockResolvedValueOnce(afterDeleteProvider) // 删后自动刷新

    const center = useAgentConfigCenter()
    await center.readCatalog()

    // 删除未占用的模型 103
    center.requestDeleteModel(initial.models[2]!)
    expect(center.deleteModal.value?.kind).toBe('confirm-model')
    expect((await center.confirmDelete()).ok).toBe(true)
    expect(center.deleteModal.value).toBeNull()
    expect(center.catalog.value?.models.map((m) => m.id)).toEqual([101, 102])
    expect(feedback.success).toHaveBeenCalledWith('已删除模型「Qwen Turbo」。')

    // 删除空供应商 2
    center.selectProvider(2)
    center.requestDeleteProvider(initial.providers[1]!)
    expect(center.deleteModal.value?.kind).toBe('confirm-provider')
    expect((await center.confirmDelete()).ok).toBe(true)
    expect(center.selectedProvider.value?.id).toBe(1)
    expect(feedback.success).toHaveBeenCalledWith('已删除供应商「DeepSeek 官方」。')

    // 服务端返回 409 AI_SETTINGS_MODEL_IN_ROUTE（并发竞态）：自动回源刷新并将弹窗升级为 blocked-model，禁止盲目重提
    const freeCatalog = sampleCatalog({ routes: [] })
    const syncedCatalog = sampleCatalog({ routes: [{ type: 1, modelIds: [101] }] })
    authRequest
      .mockResolvedValueOnce(freeCatalog)
      .mockRejectedValueOnce(
        new ApiRequestError(
          '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
          AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
          AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE,
        ),
      )
      .mockResolvedValueOnce(syncedCatalog)

    await center.readCatalog()
    center.requestDeleteModel(freeCatalog.models[0]!)
    const conflictOutcome = await center.confirmDelete()
    expect(conflictOutcome).toEqual({
      ok: false,
      message: '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
      errorKind: 'model_in_route',
      refreshed: true,
    })
    expect(center.deleteErrorKind.value).toBe('model_in_route')
    expect(center.catalog.value?.routes[0]?.modelIds).toEqual([101])
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({
        kind: 'blocked-model',
        reason: '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
      }),
    )
    // 冲突后再次调用 confirmDelete 不得重复发起 DELETE 请求
    const callsAfterInRoute = authRequest.mock.calls.length
    expect(await center.confirmDelete()).toEqual({ ok: false })
    expect(authRequest).toHaveBeenCalledTimes(callsAfterInRoute)
    center.closeDeleteModal()

    // 服务端返回 409 AI_SETTINGS_PROVIDER_HAS_MODELS：刷新后升级为 blocked-provider 并禁止重提
    const providerNowHasModelCatalog = sampleCatalog({
      models: [
        ...syncedCatalog.models,
        sampleModel({
          id: 201,
          modelProviderId: 2,
          modelKey: 'deepseek-chat',
          modelNickname: 'DS',
        }),
      ],
    })
    authRequest
      .mockRejectedValueOnce(
        new ApiRequestError(
          '该供应商下已有新增模型，请先清理后再删除。',
          AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
          AGENT_SETTINGS_ERROR_CODE.PROVIDER_HAS_MODELS,
        ),
      )
      .mockResolvedValueOnce(providerNowHasModelCatalog)

    center.requestDeleteProvider(syncedCatalog.providers[1]!)
    expect(center.deleteModal.value?.kind).toBe('confirm-provider')
    const providerConflictOutcome = await center.confirmDelete()
    expect(providerConflictOutcome).toEqual({
      ok: false,
      message: '该供应商下已有新增模型，请先清理后再删除。',
      errorKind: 'provider_has_models',
      refreshed: true,
    })
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({ kind: 'blocked-provider', modelCount: 1 }),
    )
    const callsAfterProviderConflict = authRequest.mock.calls.length
    expect(await center.confirmDelete()).toEqual({ ok: false })
    expect(authRequest).toHaveBeenCalledTimes(callsAfterProviderConflict)
    center.closeDeleteModal()

    // 服务端返回通用 409 conflict 且目录未显示本地拦截：保留冲突锁定态并拒绝盲目重提，关闭重开后可恢复正常确认
    authRequest
      .mockRejectedValueOnce(
        new ApiRequestError(
          '目录发生并发更新，请核对后再操作。',
          AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
          AGENT_SETTINGS_ERROR_CODE.CONFLICT,
        ),
      )
      .mockResolvedValueOnce(syncedCatalog)

    center.requestDeleteModel(syncedCatalog.models[2]!)
    const genericConflictOutcome = await center.confirmDelete()
    expect(genericConflictOutcome).toEqual({
      ok: false,
      message: '目录发生并发更新，请核对后再操作。',
      errorKind: 'conflict',
      refreshed: true,
    })
    expect(center.deleteModal.value?.kind).toBe('confirm-model')
    expect(center.deleteErrorKind.value).toBe('conflict')
    const callsAfterGenericConflict = authRequest.mock.calls.length
    expect(await center.confirmDelete()).toEqual({ ok: false })
    expect(authRequest).toHaveBeenCalledTimes(callsAfterGenericConflict)
    center.closeDeleteModal()

    // 服务端返回 404 AI_SETTINGS_NOT_FOUND：自动刷新目录并关闭失效确认弹窗
    authRequest
      .mockRejectedValueOnce(
        new ApiRequestError(
          '目标模型不存在或已被删除。',
          AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND,
          AGENT_SETTINGS_ERROR_CODE.NOT_FOUND,
        ),
      )
      .mockResolvedValueOnce(afterDeleteModel)

    center.requestDeleteModel(syncedCatalog.models[2]!)
    const notFoundOutcome = await center.confirmDelete()
    expect(notFoundOutcome.ok).toBe(false)
    expect(notFoundOutcome.errorKind).toBe('not_found')
    expect(notFoundOutcome.refreshed).toBe(true)
    expect(center.deleteModal.value).toBeNull()
  })

  it('409/404 回源在途期间保持 deletePending 锁定，拒绝关闭或重开弹窗；目标漂移时旧请求不得覆盖或误关新弹窗', async () => {
    const freeCatalog = sampleCatalog({ routes: [] })
    const syncedBlockedCatalog = sampleCatalog({ routes: [{ type: 1, modelIds: [101] }] })
    const syncedMissingModelCatalog = sampleCatalog({
      models: freeCatalog.models.filter((m) => m.id !== 101),
      routes: [],
    })

    let resolveConflictSync!: (value: AgentModelCatalog) => void
    authRequest
      .mockResolvedValueOnce(freeCatalog)
      .mockRejectedValueOnce(
        new ApiRequestError(
          '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
          AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
          AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE,
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AgentModelCatalog>((resolve) => {
            resolveConflictSync = resolve
          }),
      )

    const center = useAgentConfigCenter()
    await center.readCatalog()

    // 1. 发起删除并触发 409，挂起回源 readCatalog，验证期间 deletePending 保持为 true
    center.requestDeleteModel(freeCatalog.models[0]!)
    const conflictPromise = center.confirmDelete()
    await Promise.resolve()
    await Promise.resolve()

    expect(center.deletePending.value).toBe(true)
    expect(center.deleteErrorKind.value).toBe('model_in_route')
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({
        kind: 'confirm-model',
        model: expect.objectContaining({ id: 101 }),
      }),
    )

    // 回源在途期间：尝试关闭、重开其他模型/供应商弹窗、跳转执行链或再次 confirmDelete 均须被拦截
    const cleanHandler: TabDirtyHandler = { isDirty: () => false, isPending: () => false }
    const callsWhileSyncing = authRequest.mock.calls.length
    center.closeDeleteModal()
    center.requestDeleteModel(freeCatalog.models[2]!)
    center.requestDeleteProvider(freeCatalog.providers[1]!)
    center.jumpToRouteForModel(freeCatalog.models[0]!, 1, cleanHandler)
    expect(await center.confirmDelete()).toEqual({ ok: false })

    expect(authRequest).toHaveBeenCalledTimes(callsWhileSyncing)
    expect(center.activeTab.value).toBe('providers')
    expect(center.deletePending.value).toBe(true)
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({
        kind: 'confirm-model',
        model: expect.objectContaining({ id: 101 }),
      }),
    )

    // 回源落定后解除锁定并升级为 blocked-model，此时允许正常关闭弹窗
    resolveConflictSync(syncedBlockedCatalog)
    await expect(conflictPromise).resolves.toEqual({
      ok: false,
      message: '该模型刚刚被加入对话回答执行链，请先移出后再删除。',
      errorKind: 'model_in_route',
      refreshed: true,
    })
    expect(center.deletePending.value).toBe(false)
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({
        kind: 'blocked-model',
        model: expect.objectContaining({ id: 101 }),
      }),
    )
    center.closeDeleteModal()
    expect(center.deleteModal.value).toBeNull()

    // 2. 目标一致性防御：409 回源尚未落定时若弹窗目标已切换为无关对象，旧请求落定不得覆盖或误关新弹窗
    let resolveStaleSync!: (value: AgentModelCatalog) => void
    authRequest
      .mockResolvedValueOnce(freeCatalog)
      .mockRejectedValueOnce(
        new ApiRequestError(
          '旧目标已被其他操作占用',
          AGENT_SETTINGS_HTTP_STATUS.CONFLICT,
          AGENT_SETTINGS_ERROR_CODE.MODEL_IN_ROUTE,
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AgentModelCatalog>((resolve) => {
            resolveStaleSync = resolve
          }),
      )

    await center.readCatalog()
    center.requestDeleteModel(freeCatalog.models[0]!)
    const staleConflictPromise = center.confirmDelete()
    await Promise.resolve()
    await Promise.resolve()

    // 模拟极端情况下弹窗状态指向另一目标（模型 103）
    const unrelatedModal = {
      kind: 'confirm-model' as const,
      model: freeCatalog.models[2]!,
      providerTitle: '阿里云百炼',
    }
    center.deleteModal.value = unrelatedModal

    // 旧目标 101 在最新目录中已消失，若无目标一致性校验会误调 clearDeleteModal 关闭 103 的弹窗
    resolveStaleSync(syncedMissingModelCatalog)
    await expect(staleConflictPromise).resolves.toEqual({
      ok: false,
      message: '旧目标已被其他操作占用',
      errorKind: 'model_in_route',
      refreshed: true,
    })
    expect(center.deletePending.value).toBe(false)
    expect(center.deleteModal.value).toEqual(unrelatedModal)
    center.closeDeleteModal()

    // 3. 404 回源在途期间同样保持 deletePending 锁定，落定后才关闭匹配弹窗并释放锁
    let resolveNotFoundSync!: (value: AgentModelCatalog) => void
    authRequest
      .mockResolvedValueOnce(freeCatalog)
      .mockRejectedValueOnce(
        new ApiRequestError(
          '目标模型不存在或已被删除。',
          AGENT_SETTINGS_HTTP_STATUS.NOT_FOUND,
          AGENT_SETTINGS_ERROR_CODE.NOT_FOUND,
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AgentModelCatalog>((resolve) => {
            resolveNotFoundSync = resolve
          }),
      )

    await center.readCatalog()
    center.requestDeleteModel(freeCatalog.models[0]!)
    const notFoundPromise = center.confirmDelete()
    await Promise.resolve()
    await Promise.resolve()
    expect(center.deletePending.value).toBe(true)
    center.requestDeleteProvider(freeCatalog.providers[1]!)
    expect(center.deleteModal.value).toEqual(
      expect.objectContaining({
        kind: 'confirm-model',
        model: expect.objectContaining({ id: 101 }),
      }),
    )

    resolveNotFoundSync(syncedMissingModelCatalog)
    await expect(notFoundPromise).resolves.toEqual({
      ok: false,
      message: '目标模型不存在或已被删除。',
      errorKind: 'not_found',
      refreshed: true,
    })
    expect(center.deletePending.value).toBe(false)
    expect(center.deleteModal.value).toBeNull()

    // 4. DELETE 未返回约定的 { id, deleted: true } 确认载荷时，不得误报成功
    authRequest.mockResolvedValueOnce(null)
    center.requestDeleteModel(syncedMissingModelCatalog.models[1]!)
    const unconfirmedOutcome = await center.confirmDelete()
    expect(unconfirmedOutcome).toEqual({
      ok: false,
      message: '删除模型结果未确认，请刷新目录后重试。',
      errorKind: 'unknown',
      refreshed: false,
    })
    expect(center.deletePending.value).toBe(false)
    expect(center.deleteModal.value?.kind).toBe('confirm-model')
  })

  it('readCatalog 并发重入时等待真实跟进刷新完成、丢弃陈旧快照，并如实回传 refreshed 结果', async () => {
    const staleCatalog = sampleCatalog({
      routes: [{ type: 1, modelIds: [101] }],
    })
    const freshCatalog = sampleCatalog({
      models: sampleCatalog().models.filter((m) => m.id !== 103),
      routes: [{ type: 1, modelIds: [101] }],
    })

    let resolveFirstRead!: (value: AgentModelCatalog) => void
    let resolveSecondRead!: (value: AgentModelCatalog) => void

    authRequest
      .mockImplementationOnce(
        () =>
          new Promise<AgentModelCatalog>((resolve) => {
            resolveFirstRead = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AgentModelCatalog>((resolve) => {
            resolveSecondRead = resolve
          }),
      )

    const center = useAgentConfigCenter()
    const firstReadPromise = center.readCatalog()
    expect(center.loading.value).toBe(true)

    // 首次读取在途时再次调用 readCatalog，不得立刻返回 false，须等待跟进刷新落定
    let secondSettled = false
    const secondReadPromise = center.readCatalog().then((ok) => {
      secondSettled = true
      return ok
    })

    // 首次陈旧快照返回后，不应覆盖目录，且 secondReadPromise 仍在等待第二轮刷新
    resolveFirstRead(staleCatalog)
    await Promise.resolve()
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    expect(center.catalog.value).toBeNull()
    expect(authRequest).toHaveBeenCalledTimes(2)

    // 第二轮最新快照返回后，双方均拿到 true 且目录为最新快照
    resolveSecondRead(freshCatalog)
    await expect(secondReadPromise).resolves.toBe(true)
    await expect(firstReadPromise).resolves.toBe(true)
    expect(center.catalog.value?.models.map((m) => m.id)).toEqual([101, 102])
    expect(center.loading.value).toBe(false)

    // 删除成功后若跟进刷新失败（含并发在途场景），confirmDelete 必须如实返回 refreshed: false
    const freeModel = sampleModel({ id: 105, modelProviderId: 1, modelNickname: 'Temp Model' })
    const catalogWithTemp = sampleCatalog({ models: [...freshCatalog.models, freeModel] })
    authRequest.mockResolvedValueOnce(catalogWithTemp)
    await center.readCatalog()

    let resolveInFlightRead!: (value: AgentModelCatalog) => void
    authRequest
      .mockImplementationOnce(
        () =>
          new Promise<AgentModelCatalog>((resolve) => {
            resolveInFlightRead = resolve
          }),
      )
      .mockResolvedValueOnce({ id: 105, deleted: true }) // DELETE model 105
      .mockRejectedValueOnce(new Error('刷新目录超时')) // 跟进 readCatalog 失败

    const backgroundRead = center.readCatalog()
    center.requestDeleteModel(freeModel)
    const deletePromise = center.confirmDelete()
    await Promise.resolve()
    await Promise.resolve()
    resolveInFlightRead(catalogWithTemp)

    await expect(deletePromise).resolves.toEqual({ ok: true, refreshed: false })
    await expect(backgroundRead).resolves.toBe(false)
    expect(center.loadError.value).toBe('刷新目录超时')
  })

  it('未保存修改切换内部 Tab 时弹出确认守卫，支持留在当前页、放弃更改与保存并继续（含站点与保护 Tab）', async () => {
    const center = useAgentConfigCenter()
    const clean: TabDirtyHandler = { isDirty: () => false, isPending: () => false }

    // 1. 干净状态直接切换至执行链
    expect(center.requestTabSwitch('routes', clean)).toBe(true)
    expect(center.activeTab.value).toBe('routes')

    // 2. 执行链有未保存修改时切向钱包：挂起切换
    let routeDirty = true
    const discardRoute = vi.fn(() => {
      routeDirty = false
    })
    const saveRoute = vi.fn(async () => {
      routeDirty = false
      return true
    })
    const routeHandler: TabDirtyHandler = {
      isDirty: () => routeDirty,
      isPending: () => false,
      discard: discardRoute,
      save: saveRoute,
    }

    expect(center.requestTabSwitch('wallets', routeHandler)).toBe(false)
    expect(center.activeTab.value).toBe('routes')
    expect(center.pendingTab.value).toBe('wallets')

    // 选择「留在当前页」
    expect(await center.decideTabSwitch('stay', routeHandler)).toBe(false)
    expect(center.activeTab.value).toBe('routes')
    expect(center.pendingTab.value).toBeNull()
    expect(discardRoute).not.toHaveBeenCalled()

    // 再次尝试切换并选择「放弃未保存更改」
    expect(center.requestTabSwitch('site-protection', routeHandler)).toBe(false)
    expect(await center.decideTabSwitch('discard', routeHandler)).toBe(true)
    expect(discardRoute).toHaveBeenCalledTimes(1)
    expect(center.activeTab.value).toBe('site-protection')
    expect(center.visitedTabs.value['site-protection']).toBe(true)

    // 3. 在「站点与保护」合并 Tab 有未保存修改时，测试「保存并继续」失败留页与成功切页
    let siteDirty = true
    const saveSite = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        siteDirty = false
        return true
      })
    const siteHandler: TabDirtyHandler = {
      isDirty: () => siteDirty,
      isPending: () => false,
      discard: () => {
        siteDirty = false
      },
      save: saveSite,
    }

    expect(center.requestTabSwitch('prompts', siteHandler)).toBe(false)
    expect(await center.decideTabSwitch('save', siteHandler)).toBe(false)
    expect(center.activeTab.value).toBe('site-protection')
    expect(center.pendingTab.value).toBeNull()

    expect(center.requestTabSwitch('prompts', siteHandler)).toBe(false)
    expect(await center.decideTabSwitch('save', siteHandler)).toBe(true)
    expect(saveSite).toHaveBeenCalledTimes(2)
    expect(center.activeTab.value).toBe('prompts')

    // 4. 正在保存期间阻止切换 Tab
    const savingHandler: TabDirtyHandler = { isDirty: () => true, isPending: () => true }
    expect(center.requestTabSwitch('providers', savingHandler)).toBe(false)
    expect(center.pendingTab.value).toBeNull()
    expect(center.activeTab.value).toBe('prompts')
  })
})
