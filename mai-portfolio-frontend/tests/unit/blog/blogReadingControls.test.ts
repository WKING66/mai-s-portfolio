import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import { computed, ref, shallowRef } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import {
  claimMermaidFullscreen,
  releaseMermaidFullscreen,
} from '../../../app/utils/markdown/mermaidFullscreen'

// 直接执行组件脚本，验证真实交互函数；不在测试中复制拖动和适配算法。
function componentScript(name: string) {
  const source = readFileSync(
    new URL('../../../app/components/blog/' + name + '.vue', import.meta.url),
    'utf8',
  )
  return transpileModule(source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!, {})
    .outputText
}

function resizeHandle() {
  let mounted = () => {},
    disposed = () => {},
    resized = (_entries: unknown[]) => {}
  let queued: (() => void) | undefined
  const layout = {
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    getBoundingClientRect: () => ({ left: 100, width: 1200 }),
  }
  let captured = false
  const handle = {
    closest: () => layout,
    setPointerCapture: vi.fn(() => {
      captured = true
    }),
    releasePointerCapture: vi.fn(() => {
      captured = false
    }),
    hasPointerCapture: () => captured,
  }
  const disconnect = vi.fn()
  const api = runInNewContext(
    componentScript('BlogTocResizeHandle') + ';({start, move, finish, keyboard, percentage});',
    {
      ref,
      shallowRef,
      // VM 直接执行 script setup，因此这里提供 Vue 编译期宏的默认参数行为。
      defineProps: () => ({}),
      withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
      useTemplateRef: () => ({ value: handle }),
      onMounted: (callback: () => void) => {
        mounted = callback
      },
      onBeforeUnmount: (callback: () => void) => {
        disposed = callback
      },
      requestAnimationFrame: (callback: () => void) => {
        queued = callback
        return 1
      },
      cancelAnimationFrame: () => {
        queued = undefined
      },
      ResizeObserver: class {
        constructor(callback: typeof resized) {
          resized = callback
        }
        observe() {}
        disconnect = disconnect
      },
      document: { documentElement: {} },
      getComputedStyle: () => ({ fontSize: '16px' }),
    },
  )
  function measure(width: number) {
    resized([{ contentRect: { width } }])
  }
  function flush() {
    const callback = queued
    queued = undefined
    callback?.()
  }
  function key(key: string) {
    api.keyboard({ key, preventDefault() {}, stopPropagation() {} })
  }
  mounted()
  measure(1200)
  flush()
  return { api, layout, handle, measure, flush, key, disposed, disconnect }
}

describe('reading TOC width controls', () => {
  it('starts at 18rem, coalesces pointer updates and keeps the width within bounds', () => {
    const view = resizeHandle()
    expect(view.api.percentage.value).toBe(24)
    view.api.start({ button: 0, pointerId: 1, clientX: 388, preventDefault() {} })
    view.api.move({ pointerId: 2, clientX: 700 })
    expect(view.api.percentage.value).toBe(24)
    view.api.move({ pointerId: 1, clientX: 550 })
    view.api.move({ pointerId: 1, clientX: 580 })
    view.flush()
    expect(view.layout.style.setProperty).toHaveBeenLastCalledWith('--blog-toc-width', '40%')
    view.api.move({ pointerId: 1, clientX: 2000 })
    view.flush()
    expect(view.api.percentage.value).toBe(50)
    view.api.finish()
    expect(view.handle.releasePointerCapture).toHaveBeenCalledWith(1)
    view.api.move({ pointerId: 1, clientX: 400 })
    expect(view.api.percentage.value).toBe(50)
  })
  it('supports keyboard adjustment/reset, container resize and teardown', () => {
    const view = resizeHandle()
    view.key('ArrowRight')
    expect(view.api.percentage.value).toBe(26)
    view.key('ArrowLeft')
    expect(view.api.percentage.value).toBe(24)
    view.key('End')
    expect(view.api.percentage.value).toBe(50)
    view.key('Home')
    expect(view.api.percentage.value).toBeCloseTo((256 / 1200) * 100)
    view.key('Enter')
    expect(view.api.percentage.value).toBe(24)
    view.key('End')
    view.measure(1000)
    expect(view.api.percentage.value).toBe(50)
    view.disposed()
    expect(view.disconnect).toHaveBeenCalledOnce()
    expect(view.layout.style.removeProperty).toHaveBeenCalledWith('--blog-toc-width')
  })
})

it.each([false, true])(
  'Mermaid reset restores the fitted camera and resize following (fullscreen=%s)',
  (fullscreen) => {
    let mounted = () => {},
      resized = (_entries: unknown[]) => {}
    const viewport = { observe() {} }
    const plane = { querySelector: () => ({ viewBox: { baseVal: { width: 1000, height: 600 } } }) }
    const api = runInNewContext(
      componentScript('BlogMermaidCanvas') + ';({fit, zoomBy, camera, isAutoFitEnabled});',
      {
        ref,
        shallowRef,
        computed,
        defineProps: () => ({ fullscreen }),
        withDefaults: (props: unknown) => props,
        defineEmits: () => vi.fn(),
        defineExpose() {},
        useTemplateRef: (name: string) => ({ value: name === 'plane' ? plane : viewport }),
        onMounted: (callback: () => void) => {
          mounted = callback
        },
        onBeforeUnmount() {},
        nextTick: (cb?: () => void) => Promise.resolve().then(cb),
        watch() {},
        ResizeObserver: class {
          constructor(callback: typeof resized) {
            resized = callback
          }
          observe() {}
        },
      },
    )
    mounted()
    resized([{ contentRect: { width: 800, height: 400 } }])
    const fitted = { ...api.camera.value }
    api.zoomBy(2)
    expect(api.isAutoFitEnabled.value).toBe(false)
    expect(api.camera.value.scale).toBeGreaterThan(fitted.scale)
    api.fit()
    expect(api.camera.value).toEqual(fitted)
    expect(api.isAutoFitEnabled.value).toBe(true)
    resized([{ contentRect: { width: 600, height: 300 } }])
    expect(api.camera.value.scale).toBeCloseTo(268 / 600)
  },
)

describe('Mermaid fullscreen respects AI sidebar viewport and keyboard focus', () => {
  it('使用非模态 Teleport 放大层并绑定 --site-assistant-offset，不抢占 AI 侧边栏空间', () => {
    const mermaidSource = readFileSync(
      new URL('../../../app/components/blog/BlogMermaid.vue', import.meta.url),
      'utf8',
    )
    const cssSource = readFileSync(
      new URL('../../../app/assets/css/blog-reading.css', import.meta.url),
      'utf8',
    )
    expect(mermaidSource).not.toContain('<UModal')
    expect(mermaidSource).toContain('<Teleport to="body">')
    expect(mermaidSource).toContain('aria-modal="false"')
    expect(mermaidSource).toContain('aria-label="关闭全屏图表"')
    expect(cssSource).toContain('inset-inline-end: var(--site-assistant-offset, 0px);')
    expect(cssSource).toContain(":root[data-assistant-resizing='true'] .blog-mermaid-modal")
    expect(cssSource).toMatch(/\.blog-mermaid-modal[\s\S]*?z-index:\s*34;/)
  })

  it('打开放大层聚焦全屏画布，Esc 退出并恢复正文画布焦点，且不拦截 AI 侧边栏内 Esc', async () => {
    const source = readFileSync(
      new URL('../../../app/components/blog/BlogMermaid.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    const inlineFocus = vi.fn()
    const fullscreenFocus = vi.fn()
    const listeners = new Map<string, Set<(event: unknown) => void>>()
    const FakeElement = function FakeElement() {}
    const api = runInNewContext(
      compiled + ';({ fullscreen, openFullscreen, closeFullscreen });',
      {
        ref,
        shallowRef,
        computed,
        watch: (sourceRef: { value: unknown }, cb: (value: unknown) => void) => {
          if (sourceRef && typeof sourceRef === 'object' && 'value' in sourceRef) {
            let current = sourceRef.value
            Object.defineProperty(sourceRef, 'value', {
              get: () => current,
              set: (next: unknown) => {
                current = next
                cb(next)
              },
              configurable: true,
            })
          }
        },
        nextTick: (cb?: () => void) => Promise.resolve().then(cb),
        defineOptions() {},
        defineProps: () => ({ content: 'flowchart TD; A-->B' }),
        useId: () => 'mermaid-1',
        useSiteTheme: () => ({ theme: ref('light') }),
        useClipboard: () => ({ copy: vi.fn(), copied: ref(false) }),
        useTemplateRef: (name: string) => {
          if (name === 'inlineCanvas') {
            return { value: { focus: inlineFocus } }
          }
          if (name === 'fullscreenCanvas') {
            return { value: { focus: fullscreenFocus } }
          }
          return { value: null }
        },
        onMounted() {},
        onBeforeUnmount() {},
        renderBlogMermaid: vi.fn(),
        cloneMermaidSvg: vi.fn((s: string) => s),
        claimMermaidFullscreen,
        releaseMermaidFullscreen,
        document: { activeElement: null },
        HTMLElement: FakeElement,
        Element: FakeElement,
        window: {
          addEventListener: (type: string, handler: (event: unknown) => void) => {
            let set = listeners.get(type)
            if (!set) {
              set = new Set()
              listeners.set(type, set)
            }
            set.add(handler)
          },
          removeEventListener: (type: string, handler: (event: unknown) => void) => {
            listeners.get(type)?.delete(handler)
          },
        },
      },
    )

    api.openFullscreen()
    await Promise.resolve()
    expect(api.fullscreen.value).toBe(true)
    expect(fullscreenFocus).toHaveBeenCalledOnce()

    // 焦点位于 AI 侧边栏内部时按 Esc，不关闭 Mermaid 放大层。
    const sidebarTarget = Object.assign(Object.create(FakeElement.prototype), {
      closest: (selector: string) => (selector.includes('.assistant-panel') ? {} : null),
    })
    const preventSidebar = vi.fn()
    for (const handler of listeners.get('keydown') ?? []) {
      handler({
        key: 'Escape',
        defaultPrevented: false,
        target: sidebarTarget,
        preventDefault: preventSidebar,
      })
    }
    expect(api.fullscreen.value).toBe(true)
    expect(preventSidebar).not.toHaveBeenCalled()

    // 焦点在放大层内按 Esc，关闭并把焦点恢复至正文画布。
    const modalTarget = Object.assign(Object.create(FakeElement.prototype), {
      closest: () => null,
    })
    const preventModal = vi.fn()
    for (const handler of listeners.get('keydown') ?? []) {
      handler({
        key: 'Escape',
        defaultPrevented: false,
        target: modalTarget,
        preventDefault: preventModal,
      })
    }
    await Promise.resolve()
    expect(api.fullscreen.value).toBe(false)
    expect(preventModal).toHaveBeenCalledOnce()
    expect(inlineFocus).toHaveBeenCalledOnce()
  })
})
