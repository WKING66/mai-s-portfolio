import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMathLayoutObserver } from '../../../app/utils/editor/math/mathLayout'

afterEach(() => vi.unstubAllGlobals())

function nativeObserver() {
  let deliver: ResizeObserverCallback
  const observe = vi.fn()
  const unobserve = vi.fn()
  const disconnect = vi.fn()
  const constructor = vi.fn(function (callback: ResizeObserverCallback) {
    deliver = callback
    return { observe, unobserve, disconnect }
  })
  vi.stubGlobal('ResizeObserver', constructor)
  return {
    constructor,
    observe,
    unobserve,
    disconnect,
    resize(target: HTMLElement, width: number, height: number) {
      const box = { inlineSize: width, blockSize: height }
      deliver(
        [
          {
            target,
            contentRect: {
              x: 0,
              y: 0,
              top: 0,
              left: 0,
              right: width,
              bottom: height,
              width,
              height,
              toJSON: () => ({ width, height }),
            },
            borderBoxSize: [box],
            contentBoxSize: [box],
            devicePixelContentBoxSize: [box],
          },
        ],
        { observe, unobserve, disconnect },
      )
    },
  }
}
function formula() {
  const style = {
    contentVisibility: '',
    containIntrinsicSize: '',
    removeProperty(name: string) {
      if (name === 'content-visibility') {
        this.contentVisibility = ''
      }
      if (name === 'contain-intrinsic-size') {
        this.containIntrinsicSize = ''
      }
      return ''
    },
  }
  return { style } as unknown as HTMLElement
}

describe('公式屏外布局生命周期', () => {
  it('整张画布共享观察器；有真实非零尺寸后才启用屏外跳过，折叠的零尺寸不覆盖占位', () => {
    const native = nativeObserver()
    const layout = createMathLayoutObserver()
    const first = formula(),
      second = formula()
    layout.observe(first)
    layout.observe(second)
    expect(native.constructor).toHaveBeenCalledTimes(1)
    expect(first.style.contentVisibility).toBe('')
    native.resize(first, 120.5, 30.25)
    expect(first.style.contentVisibility).toBe('auto')
    expect(first.style.containIntrinsicSize).toBe('auto 120.5px auto 30.25px')
    native.resize(first, 0, 0)
    expect(first.style.containIntrinsicSize).toBe('auto 120.5px auto 30.25px')
    expect(second.style.contentVisibility).toBe('')
    layout.dispose()
  })

  it('编辑或卸载解除观察后，排队的旧回调不能重新启用跳过；画布销毁释放全部节点', () => {
    const native = nativeObserver()
    const layout = createMathLayoutObserver()
    const first = formula(),
      second = formula()
    const release = layout.observe(first)
    layout.observe(second)
    native.resize(first, 80, 25)
    release()
    native.resize(first, 90, 40)
    expect(first.style.contentVisibility).toBe('')
    expect(first.style.containIntrinsicSize).toBe('')
    expect(native.unobserve).toHaveBeenCalledWith(first)
    native.resize(second, 160, 70)
    layout.dispose()
    native.resize(second, 200, 90)
    expect(second.style.contentVisibility).toBe('')
    expect(native.disconnect).toHaveBeenCalledOnce()
  })

  it('缺少原生观察器时保持原来的完整渲染', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const layout = createMathLayoutObserver()
    const target = formula()
    layout.observe(target)()
    expect(target.style.contentVisibility).toBe('')
    layout.dispose()
  })

  it('ImmersiveMath 异步 BlogMath 冷加载挂载后触发尺寸观察器绑定并正常清理', async () => {
    const descriptor = parse(
      readFileSync(
        new URL('../../../app/components/editor/ImmersiveMath.vue', import.meta.url),
        'utf8',
      ),
    ).descriptor
    const script = transpileModule(
      descriptor.scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, ''),
      { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
    ).outputText

    let mathElement: HTMLElement | null = null
    const release = vi.fn()
    const observe = vi.fn(() => release)
    const anchorEl = { querySelector: () => mathElement }

    const vm = runInNewContext(script + '\n;({ html, onMathMounted })', {
      ref,
      shallowRef,
      computed,
      watch,
      nextTick,
      defineAsyncComponent: vi.fn(),
      defineProps: () => ({
        node: { type: { name: 'preservedMathInline' }, attrs: { source: '$x$' } },
        selected: false,
        editor: { isEditable: true, state: { selection: {} } },
        getPos: () => 0,
        updateAttributes: vi.fn(),
      }),
      inject: (key: string) => (key === 'layout' ? { observe } : undefined),
      IMMERSIVE_MATH_LAYOUT: 'layout',
      IMMERSIVE_MATH_PREVIEWS: 'previews',
      useTemplateRef: (name: string) => ref(name === 'anchor' ? anchorEl : null),
      onMounted: vi.fn(),
      onBeforeUnmount: vi.fn(),
      AbortController,
      NodeSelection: function NodeSelection() {},
      renderBlogMath: vi.fn(),
      compactBlogMath: vi.fn(),
      immersiveMathSource: vi.fn(),
      mathExitDirection: vi.fn(),
      exitImmersiveMath: vi.fn(),
    }) as { html: { value: string }; onMathMounted: () => void }

    // 1. html 更新时异步 BlogMath 尚未挂载，暂不注册观察器。
    vm.html.value = '<span class="katex">x</span>'
    await nextTick()
    expect(observe).not.toHaveBeenCalled()

    // 2. 异步 BlogMath 挂载完成后通过 onMathMounted 触发重绑定。
    mathElement = formula()
    vm.onMathMounted()
    await nextTick()
    expect(observe).toHaveBeenCalledTimes(1)
    expect(observe).toHaveBeenCalledWith(mathElement)

    // 3. 再次重挂载前先释放旧观察器，避免泄漏。
    vm.onMathMounted()
    await nextTick()
    expect(release).toHaveBeenCalledTimes(1)
  })
})
