import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import { computed, ref } from 'vue'
import { expect, it, vi } from 'vitest'
import * as resources from '../../../app/utils/blog/resources'
import { parseBlogMarkdown } from '../../../app/utils/markdown/parser'

it('preserves telephone links through Markdown sanitization', async () => {
  const tree = await parseBlogMarkdown('[call](tel:123)')
  expect(JSON.stringify(tree.nodes)).toContain('"href":"tel:123"')
})

it('copies without navigating and opens an isolated tab only on confirmation', async () => {
  const href = 'https://other.test/article?q=1'
  const source = readFileSync(
    new URL('../../../app/components/blog/BlogLink.vue', import.meta.url),
    'utf8',
  )
  const script = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
  const writeText = vi.fn(),
    success = vi.fn(),
    navigate = vi.fn()
  const modal = runInNewContext(
    transpileModule(script, {}).outputText + '\n;({ link, open, copyLink, proceed })',
    {
      URL,
      ref,
      computed,
      exports: {},
      require: () => resources,
      defineOptions: vi.fn(),
      defineProps: () => ({ href }),
      inject: () => ref([]),
      useRuntimeConfig: () => ({ public: { siteUrl: '' } }),
      useState: (_key: string, init: () => string) => ref(init()),
      window: { location: { origin: 'https://blog.test' }, open: navigate },
      navigator: { clipboard: { writeText } },
      useFeedback: () => ({ success }),
    },
  )
  expect(modal.link.value.hostname).toBe('other.test')
  modal.open.value = true
  await modal.copyLink(href)
  expect(writeText).toHaveBeenCalledWith(href)
  expect(success).toHaveBeenCalledOnce()
  expect(navigate).not.toHaveBeenCalled()
  modal.proceed(href)
  expect(navigate).toHaveBeenCalledWith(href, '_blank', 'noopener,noreferrer')
  expect(modal.open.value).toBe(false)
})
