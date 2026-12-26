import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { useTimeoutFn } from '@vueuse/core'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, effectScope, nextTick, reactive, ref, watch, type Ref } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeReadingProgress } from '../../../app/utils/blog/readingProgress'

const source = readFileSync(
  new URL('../../../app/components/blog/BlogMobileToc.vue', import.meta.url),
  'utf8',
)
const script = parse(source).descriptor.scriptSetup!.content.replace(
  /^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm,
  '',
)
const code = transpileModule(script, {
  compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
}).outputText

// 执行组件本身的监听和 VueUse 计时器，仅替代浏览器输入。
function mountDirectory() {
  vi.useFakeTimers()
  const scope = effectScope()
  const emit = vi.fn()
  const props = reactive({
    links: [
      { id: 'a', text: '前言' },
      { id: 'b', text: '方法' },
      { id: 'c', text: '总结' },
    ],
    selected: 'a',
    searchOpen: false,
    petSrc: '/cat.svg',
  })
  const motion = ref('no-preference')
  const y = ref(600)
  const vm = scope.run(() =>
    runInNewContext(
      code +
        '\n;({ open, choose, activeId, chapters, perch, showPet, petFailed, percent, current, pet })',
      {
        ref,
        computed,
        watch,
        useTimeoutFn,
        computeReadingProgress,
        defineProps: () => props,
        defineEmits: () => emit,
        useRuntimeConfig: () => ({ public: { tocPetUrl: '/default.svg' } }),
        useWindowScroll: () => ({ y }),
        useWindowSize: () => ({ height: ref(800) }),
        usePreferredReducedMotion: () => motion,
        useResizeObserver: (_element: unknown, measure: () => void) => measure(),
        document: { body: {}, documentElement: { scrollHeight: 2000 } },
      },
    ),
  ) as {
    open: Ref<boolean>
    choose: (id: string) => void
    activeId: Ref<string>
    chapters: Ref<unknown>
    perch: Ref<string | undefined>
    showPet: Ref<boolean>
    petFailed: Ref<boolean>
    percent: Ref<number>
    current: Ref<{ text: string }>
    pet: Ref<string>
  }
  return { ...vm, emit, props, motion, y, scope }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('移动阅读目录', () => {
  it('跟随正文标题和阅读进度，触底完成', () => {
    const toc = mountDirectory()
    expect(toc.percent.value).toBe(50)
    toc.props.selected = 'c'
    toc.y.value = 1200
    expect(toc.current.value.text).toBe('总结')
    expect(toc.activeId.value).toBe('c')
    expect(toc.percent.value).toBe(100)
    toc.scope.stop()
  })

  it('先移动桌宠，连续选择仅跳转最后一项', async () => {
    const toc = mountDirectory()
    toc.open.value = true
    await nextTick()
    toc.choose('b')
    expect(toc.activeId.value).toBe('b')
    vi.advanceTimersByTime(200)
    toc.choose('c')
    expect(toc.activeId.value).toBe('c')
    vi.advanceTimersByTime(349)
    expect(toc.open.value).toBe(true)
    expect(toc.emit).not.toHaveBeenCalledWith('navigate', 'b')
    vi.advanceTimersByTime(1)
    expect(toc.open.value).toBe(false)
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'c')
    toc.scope.stop()
  })

  it('目录和查找互斥，打开查找时撤销待跳转项', async () => {
    const toc = mountDirectory()
    toc.open.value = true
    await nextTick()
    expect(toc.emit).toHaveBeenCalledWith('closeSearch')
    toc.choose('c')
    toc.props.searchOpen = true
    await nextTick()
    expect(toc.open.value).toBe(false)
    expect(toc.activeId.value).toBe('a')
    vi.runAllTimers()
    expect(toc.emit).not.toHaveBeenCalledWith('navigate', 'c')
    toc.scope.stop()
  })

  it('切回桌面卸载时取消等待', () => {
    const toc = mountDirectory()
    toc.choose('c')
    toc.scope.stop()
    vi.runAllTimers()
    expect(toc.emit).not.toHaveBeenCalled()
  })

  it('按截断后的标题宽度定位，空资源不占位也不延迟跳转', async () => {
    const toc = mountDirectory()
    toc.chapters.value = {
      querySelector: () => ({ offsetLeft: 16, offsetWidth: 100, offsetTop: 18, offsetHeight: 17 }),
    }
    await nextTick()
    expect(toc.perch.value).toBe('translate(121px, 15px)')
    toc.props.petSrc = ''
    expect(toc.showPet.value).toBe(false)
    toc.choose('c')
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'c')
    toc.scope.stop()
  })

  it('减少动态效果时立即跳转', () => {
    const toc = mountDirectory()
    toc.motion.value = 'reduce'
    toc.choose('b')
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'b')
    toc.scope.stop()
  })

  it('图片加载失败后立即跳转，替换图片时恢复', async () => {
    const toc = mountDirectory()
    toc.petFailed.value = true
    toc.choose('b')
    expect(toc.emit).toHaveBeenCalledWith('navigate', 'b')
    toc.props.petSrc = '/next.svg'
    await nextTick()
    expect(toc.pet.value).toBe('/next.svg')
    expect(toc.petFailed.value).toBe(false)
    toc.scope.stop()
  })
})
