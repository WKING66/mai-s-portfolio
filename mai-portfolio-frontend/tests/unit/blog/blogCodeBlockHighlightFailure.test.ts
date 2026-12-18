import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { computed, h, markRaw, nextTick, ref, shallowRef } from 'vue'
import { describe, expect, it } from 'vitest'
import { transpileModule } from 'typescript'
import { textContent } from 'comark/utils'

// 执行真实组件脚本，验证高亮客户端分块失败时完整源码保留在纯文本节点中。
function setupCodeBlock(source: string, language = 'java') {
  const componentSource = readFileSync(
    new URL('../../../app/components/blog/BlogCodeBlock.vue', import.meta.url),
    'utf8',
  )
    .split('<script setup lang="ts">')[1]!
    .split('</script>')[0]!
  const script = transpileModule(componentSource, {}).outputText
  const frames: (() => void)[] = []
  const props = { code: source, language }
  const api = runInNewContext(
    script +
      ';({prepareHighlight, source, coloredNodes, highlighted, remainingSource, isLongCodeBlock});',
    {
      exports: {},
      defineOptions: () => {},
      defineProps: () => props,
      ref,
      shallowRef,
      computed,
      h,
      markRaw,
      nextTick,
      useTemplateRef: () => ({ value: null }),
      watch: () => {},
      onMounted: () => {},
      onBeforeUnmount: () => {},
      document: { addEventListener: () => {}, removeEventListener: () => {} },
      window: { getSelection: () => null },
      AbortController,
      requestAnimationFrame: (callback: () => void) => {
        frames.push(callback)
        return frames.length
      },
      cancelAnimationFrame: () => {},
      textContent,
      useClipboard: () => ({ copy: () => {}, copied: ref(false) }),
      require: (id: string) => {
        if (id === 'vue') {
          return { h, markRaw }
        }
        if (id === 'comark/utils') {
          return { textContent }
        }
        if (id === '@vueuse/core') {
          return { useClipboard: () => ({ copy: () => {}, copied: ref(false) }) }
        }
        if (id.includes('codeThemes')) {
          return {
            CODE_THEMES: [],
            CODE_FOLD: { threshold: 20, previewLines: 14 },
            codeLabel: String,
          }
        }
        if (id.includes('codeHighlightClient')) {
          throw new Error('chunk 404')
        }
        throw new Error('unexpected require ' + id)
      },
    },
  ) as {
    prepareHighlight: () => Promise<void>
    source: { value: string }
    coloredNodes: { value: unknown[] }
    highlighted: { value: unknown }
    remainingSource: { value: string }
  }
  return {
    api,
    flushFrame: () => frames.shift()?.(),
  }
}

describe('代码块高亮客户端分块失败降级', () => {
  it('动态导入高亮客户端失败时保留完整纯文本源码且不抛出未处理异常', async () => {
    const source = 'public record Article(String title, String markdown) {}'
    const block = setupCodeBlock(source)
    const pending = block.api.prepareHighlight()
    block.flushFrame()
    block.flushFrame()
    await expect(pending).resolves.toBeUndefined()
    expect(block.api.source.value).toBe(source)
    expect(block.api.remainingSource.value).toBe(source)
    expect(block.api.coloredNodes.value).toEqual([])
    expect(block.api.highlighted.value).toBeUndefined()
  })
})
