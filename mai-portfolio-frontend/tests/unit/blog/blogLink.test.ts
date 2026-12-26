import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import * as resources from '../../../app/utils/blog/resources'
import * as seo from '../../../shared/utils/seo'

const source = readFileSync(
  new URL('../../../app/components/blog/BlogLink.vue', import.meta.url),
  'utf8',
)
const descriptor = parse(source, { filename: 'BlogLink.vue' }).descriptor
const script = compileScript(descriptor, { id: 'blog-link' })
const js = transpileModule(script.content, {
  compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
}).outputText
const templateResult = compileTemplate({
  source: descriptor.template!.content,
  filename: 'BlogLink.vue',
  id: 'blog-link',
  compilerOptions: { mode: 'function', isTS: true, bindingMetadata: script.bindings },
})
const renderTemplate = new Function(
  'Vue',
  transpileModule(templateResult.code, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText,
)(Vue) as Vue.RenderFunction

interface LinkContextOptions {
  siteUrl?: string
  requestOrigin?: string
  windowOrigin?: string
  sharedState?: Record<string, Vue.Ref<unknown>>
  clipboardWrite?: (text: string) => Promise<void>
}

function link(href: string, options: LinkContextOptions = {}) {
  const exports = { default: { setup: vi.fn() } }
  const modules: Record<string, unknown> = {
    vue: Vue,
    '../../utils/blog/resources': resources,
    '#shared/utils/seo': seo,
  }
  const useRequestURL = options.requestOrigin
    ? vi.fn(() => new URL(options.requestOrigin!))
    : undefined
  const useState = options.sharedState
    ? vi.fn((key: string, init?: () => unknown) => {
        if (!(key in options.sharedState!)) {
          options.sharedState![key] = Vue.ref(init ? init() : undefined)
        }
        return options.sharedState![key]
      })
    : undefined
  const context: Record<string, unknown> = {
    ...Vue,
    exports,
    require: (name: string) => modules[name],
    inject: () => null,
    useId: () => 'link-id',
    useRuntimeConfig: () => ({
      public: { siteUrl: options.siteUrl ?? 'https://site.example' },
    }),
    ...(useState ? { useState } : {}),
    ...(useRequestURL ? { useRequestURL } : {}),
    ...(options.windowOrigin ? { window: { location: { origin: options.windowOrigin } } } : {}),
    ...(options.clipboardWrite
      ? { navigator: { clipboard: { writeText: options.clipboardWrite } } }
      : {}),
  }
  runInNewContext(js, context)
  const props = Vue.reactive({ href })
  const state = exports.default.setup(props, { expose: vi.fn() })
  const showModal = vi.fn()
  const close = vi.fn()
  state.dialog.value = {
    showModal,
    close,
    returnValue: 'cancel',
    getBoundingClientRect: () => ({ left: 100, right: 500, top: 100, bottom: 400 }),
  }
  return { state, props, showModal, close, useRequestURL, useState }
}

function renderLinkHtml(href: string, state: Record<string, unknown>) {
  return renderToString(
    Vue.createSSRApp(
      Vue.defineComponent({
        props: { href: String, title: String },
        setup: () => state,
        render: renderTemplate,
      }),
      { href },
    ),
  )
}

describe('BlogLink 链接分类、4A origin 回退与外链确认弹窗', () => {
  it.each([0, 1])('confirms external navigation before leaving on button %i', async (button) => {
    const href = 'https://outside.example/a?q=1'
    const { state, props, showModal } = link(href)
    const preventDefault = vi.fn()
    const focus = vi.fn()
    expect(state.selected.value).toBeUndefined()
    await state.activate({ button, ctrlKey: true, preventDefault, currentTarget: { focus } })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(showModal).toHaveBeenCalledOnce()
    props.href = 'https://changed.example/'
    expect(state.selected.value).toMatchObject({ href, hostname: 'outside.example' })
    await state.copy()
    expect(state.copyFeedback.value).toContain('复制失败')
    expect(state.copyFailed.value).toBe(true)
    expect(state.copied.value).toBe(false)
    state.closed()
    expect(state.dialog.value.returnValue).toBe('')
    expect(focus).toHaveBeenCalledOnce()
    expect(state.selected.value).toBeUndefined()
    expect(state.copyFeedback.value).toBe('')
  })

  it('复制成功时更新已复制状态，并支持无 closedBy 浏览器上的点击背景轻关闭兜底', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const { state, close } = link('https://outside.example/docs', { clipboardWrite: writeText })
    await state.activate({
      button: 0,
      preventDefault: vi.fn(),
      currentTarget: { focus: vi.fn() },
    })
    await state.copy()
    expect(writeText).toHaveBeenCalledWith('https://outside.example/docs')
    expect(state.copyFeedback.value).toBe('已复制')
    expect(state.copied.value).toBe(true)
    expect(state.copyFailed.value).toBe(false)

    // 从弹窗内部拖选到外部释放不应误关
    state.onDialogPointerDown({ clientX: 200, clientY: 200 })
    state.onDialogPointerUp({ clientX: 20, clientY: 20 })
    expect(close).not.toHaveBeenCalled()

    // 在背景区域按下并释放才触发关闭
    state.onDialogPointerDown({ clientX: 20, clientY: 20 })
    state.onDialogPointerUp({ clientX: 20, clientY: 20 })
    expect(close).toHaveBeenCalledOnce()
  })

  it('keeps site links direct and private media unavailable', () => {
    const { state, props, showModal } = link('/blog/post')
    const preventDefault = vi.fn()
    state.activate({ button: 0, preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(showModal).not.toHaveBeenCalled()
    props.href = '/api/v1/media/private/1'
    expect(state.target.value).toBeUndefined()
  })

  it('4A 策略：配置优先，未设 siteUrl 时 SSR/CSR 动态回退 origin 且缺省环境不降级锚点与外链', () => {
    // 1. 配置优先于动态请求 origin
    const configured = link('https://site.example/blog/post', {
      siteUrl: 'https://site.example',
      requestOrigin: 'http://localhost:3000',
    })
    expect(configured.state.target.value).toEqual({
      kind: 'internal',
      href: 'https://site.example/blog/post',
    })
    expect(configured.useRequestURL).not.toHaveBeenCalled()

    // 2. 未设 siteUrl 时，SSR 回退 useRequestURL().origin
    const ssrFallback = link('http://localhost:3000/blog/post', {
      siteUrl: '',
      requestOrigin: 'http://localhost:3000',
    })
    expect(ssrFallback.state.target.value).toEqual({
      kind: 'internal',
      href: 'http://localhost:3000/blog/post',
    })

    // 3. 未设 siteUrl 时，CSR 回退 window.location.origin，与 SSR 结果一致
    const csrFallback = link('http://localhost:3000/blog/post', {
      siteUrl: '',
      windowOrigin: 'http://localhost:3000',
    })
    expect(csrFallback.state.target.value).toEqual(ssrFallback.state.target.value)

    // 4. 极端环境下二者均不可用：中文锚点/相对路径保持 internal，合法外链保持 external
    const bareAnchor = link('#中文锚点', { siteUrl: '' })
    expect(bareAnchor.state.target.value).toEqual({ kind: 'internal', href: '#中文锚点' })
    const bareRelative = link('/blog/post#章节', { siteUrl: '' })
    expect(bareRelative.state.target.value).toEqual({ kind: 'internal', href: '/blog/post#章节' })
    const bareExternal = link('https://github.com/amai', { siteUrl: '' })
    expect(bareExternal.state.target.value).toMatchObject({
      kind: 'external',
      hostname: 'github.com',
      href: 'https://github.com/amai',
    })
  })

  it('SSR 阶段未激活时不输出 dialog 节点，避免长文渲染开销；激活后弹窗包含语义结构与操作按钮', async () => {
    const { state } = link('https://outside.example/article', { siteUrl: '' })
    const initialHtml = await renderToString(
      Vue.createSSRApp(
        Vue.defineComponent({
          props: { href: String, title: String },
          setup: () => state,
          render: renderTemplate,
        }),
        { href: 'https://outside.example/article' },
      ),
    )
    expect(initialHtml).toContain('href="https://outside.example/article"')
    expect(initialHtml).not.toContain('<dialog')
    expect(initialHtml).not.toContain('链接或资源不可用')

    await state.activate({
      button: 0,
      preventDefault: vi.fn(),
      currentTarget: { focus: vi.fn() },
    })
    const teleportContext: { teleports?: Record<string, string> } = {}
    await renderToString(
      Vue.createSSRApp(
        Vue.defineComponent({
          props: { href: String, title: String },
          setup: () => state,
          render: renderTemplate,
        }),
        { href: 'https://outside.example/article' },
      ),
      teleportContext,
    )
    const modalHtml = teleportContext.teleports?.body ?? ''
    expect(modalHtml).toContain('<dialog')
    expect(modalHtml).toContain('closedby="any"')
    expect(modalHtml).toContain('即将离开本站')
    expect(modalHtml).toContain('outside.example')
    expect(modalHtml).toContain('HTTPS')
    expect(modalHtml).toContain('https://outside.example/article')
    expect(modalHtml).toContain('复制链接')
    expect(modalHtml).toContain('继续访问')
    expect(modalHtml).toContain('rel="noopener noreferrer"')
    expect(modalHtml).toContain('target="_blank"')
  })

  it('反代跨协议与改写主机场景下，SSR 与水合共享固化 origin 且保守拦截受限绝对路径', async () => {
    // 1. 反代终止 TLS：SSR 见 http://site.example，浏览器见 https://site.example
    const tlsPayload: Record<string, Vue.Ref<unknown>> = {}
    const ssrCrossScheme = link('https://site.example/blog/post', {
      siteUrl: '',
      requestOrigin: 'http://site.example',
      sharedState: tlsPayload,
    })
    const hydrateCrossScheme = link('https://site.example/blog/post', {
      siteUrl: '',
      windowOrigin: 'https://site.example',
      sharedState: tlsPayload,
    })
    expect(ssrCrossScheme.state.target.value).toBeUndefined()
    expect(hydrateCrossScheme.state.target.value).toBeUndefined()
    expect(await renderLinkHtml('https://site.example/blog/post', ssrCrossScheme.state)).toBe(
      await renderLinkHtml('https://site.example/blog/post', hydrateCrossScheme.state),
    )

    // 2. 反代改写主机名：SSR 见 http://127.0.0.1:3000，浏览器见 https://site.example
    const hostRewritePayload: Record<string, Vue.Ref<unknown>> = {}
    for (const restricted of [
      'https://site.example/admin',
      'https://site.example/api/v1/blogs',
      'https://site.example/notes%2F..%2Fadmin',
      'https://site.example/%5cadmin',
    ]) {
      const ssrAdmin = link(restricted, {
        siteUrl: '',
        requestOrigin: 'http://127.0.0.1:3000',
        sharedState: hostRewritePayload,
      })
      const hydrateAdmin = link(restricted, {
        siteUrl: '',
        windowOrigin: 'https://site.example',
        sharedState: hostRewritePayload,
      })
      expect(ssrAdmin.state.target.value, restricted).toBeUndefined()
      expect(hydrateAdmin.state.target.value, restricted).toBeUndefined()
      const ssrHtml = await renderLinkHtml(restricted, ssrAdmin.state)
      const hydrateHtml = await renderLinkHtml(restricted, hydrateAdmin.state)
      expect(ssrHtml).not.toContain('<a ')
      expect(ssrHtml).toBe(hydrateHtml)
    }

    const ssrNonRestricted = link('https://site.example/blog/post', {
      siteUrl: '',
      requestOrigin: 'http://127.0.0.1:3000',
      sharedState: hostRewritePayload,
    })
    const hydrateNonRestricted = link('https://site.example/blog/post', {
      siteUrl: '',
      windowOrigin: 'https://site.example',
      sharedState: hostRewritePayload,
    })
    expect(ssrNonRestricted.state.target.value).toEqual(hydrateNonRestricted.state.target.value)

    // 3. 纯客户端跳转（无 SSR 预置 state）：读取 window.location.origin
    const pureClientState: Record<string, Vue.Ref<unknown>> = {}
    const pureClientInternal = link('https://site.example/blog/post', {
      siteUrl: '',
      windowOrigin: 'https://site.example',
      sharedState: pureClientState,
    })
    expect(pureClientInternal.state.target.value).toEqual({
      kind: 'internal',
      href: 'https://site.example/blog/post',
    })
  })

  it('关闭后重开弹窗时，旧的异步复制 resolve/reject 不会覆盖新弹窗状态', async () => {
    let resolveFirst!: () => void
    let rejectSecond!: (error: Error) => void
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSecond = reject
          }),
      )
      .mockResolvedValueOnce(undefined)

    const { state } = link('https://outside.example/race', { clipboardWrite: writeText })
    const open = () =>
      state.activate({
        button: 0,
        preventDefault: vi.fn(),
        currentTarget: { focus: vi.fn() },
      })

    // 场景 1：pending -> close -> reopen -> old resolve 不覆盖
    await open()
    const firstCopy = state.copy()
    state.closed()
    await open()
    resolveFirst()
    await firstCopy
    expect(state.copyFeedback.value).toBe('')
    expect(state.copied.value).toBe(false)
    expect(state.copyFailed.value).toBe(false)

    // 场景 2：pending -> close -> reopen -> old reject 不覆盖
    const secondCopy = state.copy()
    state.closed()
    await open()
    rejectSecond(new Error('denied'))
    await secondCopy
    expect(state.copyFeedback.value).toBe('')
    expect(state.copyFailed.value).toBe(false)

    // 场景 3：新会话复制仍可正常生效
    await state.copy()
    expect(state.copyFeedback.value).toBe('已复制')
    expect(state.copied.value).toBe(true)
  })

  it('外链弹窗样式限制视口最大高度并让主体区纵向滚动，短视口不裁切底部操作按钮', () => {
    const css = readFileSync(
      new URL('../../../app/assets/css/blog-reading.css', import.meta.url),
      'utf8',
    )
    expect(css).toMatch(
      /\.blog-external-dialog\s*\{[\s\S]*?max-height:\s*calc\(100svh - 2rem\);[\s\S]*?max-height:\s*calc\(100dvh - 2rem\);/,
    )
    expect(css).toMatch(/\.blog-external-dialog\[open\]\s*\{[\s\S]*?display:\s*flex;/)
    expect(css).toMatch(
      /\.blog-external-dialog-body\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/,
    )
    expect(css).toMatch(/\.blog-external-dialog-header\s*\{[\s\S]*?flex:\s*none;/)
    expect(css).toMatch(/\.blog-external-dialog-footer\s*\{[\s\S]*?flex:\s*none;/)
  })
})
