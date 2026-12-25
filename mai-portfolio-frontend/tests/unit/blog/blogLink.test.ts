import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import * as resources from '../../../app/utils/blog/resources'
import * as seo from '../../../shared/utils/seo'

const source = readFileSync(new URL('../../../app/components/blog/BlogLink.vue', import.meta.url), 'utf8')
const script = compileScript(parse(source).descriptor, { id: 'blog-link' })
const js = transpileModule(script.content, {
  compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
}).outputText

function link(href: string) {
  const exports = { default: { setup: vi.fn() } }
  const modules: Record<string, unknown> = {
    vue: Vue,
    '../../utils/blog/resources': resources,
    '#shared/utils/seo': seo,
  }
  runInNewContext(js, {
    ...Vue,
    exports,
    require: (name: string) => modules[name],
    inject: () => null,
    useRuntimeConfig: () => ({ public: { siteUrl: 'https://site.example' } }),
  })
  const props = Vue.reactive({ href })
  const state = exports.default.setup(props, { expose: vi.fn() })
  const showModal = vi.fn()
  state.dialog.value = { showModal }
  return { state, props, showModal }
}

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
  state.closed()
  expect(focus).toHaveBeenCalledOnce()
  expect(state.selected.value).toBeUndefined()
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
