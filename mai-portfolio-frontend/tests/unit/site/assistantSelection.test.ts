import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import {
  computed,
  createRenderer,
  createSSRApp,
  h,
  nextTick,
  ref,
  watch,
  type Component,
} from 'vue'
import * as vueRuntime from 'vue'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import * as assistantHistoryModule from '../../../app/utils/site/assistantHistory'
import * as assistantQuestionModule from '../../../app/utils/site/assistantQuestion'
import * as assistantSelectionModule from '../../../app/utils/site/assistantSelection'
import {
  ASSISTANT_SELECTION_EXCLUDED,
  ASSISTANT_SELECTION_SCOPE,
  ASSISTANT_SOURCE_SELECTOR,
  computeSelectionToolsPosition,
  isEligibleSelectionElement,
  isEligibleSelectionRange,
  resolveSelectionSource,
  resolveSelectionViewport,
} from '../../../app/utils/site/assistantSelection'
import {
  ASSISTANT_QUESTION_LIMIT,
  ASSISTANT_QUOTE_LIMIT,
  ASSISTANT_SOURCE_FIELD_LIMIT,
  formatAssistantQuestion,
  formatAssistantQuoteSource,
  normalizeAssistantQuoteSource,
  parseAssistantQuestion,
  prepareAssistantQuote,
  shouldCollapseAssistantQuote,
} from '../../../app/utils/site/assistantQuestion'

function fakeElement(
  matchedSelectors: readonly string[],
  attrs: Readonly<Record<string, string>> = {},
) {
  const self = {
    closest(selector: string) {
      const candidates = selector.split(',').map((item) => item.trim())
      if (candidates.includes(ASSISTANT_SOURCE_SELECTOR) && attrs['data-assistant-source-type']) {
        return self
      }
      return candidates.some((candidate) => matchedSelectors.includes(candidate)) ? self : null
    },
    getAttribute(name: string) {
      return attrs[name] ?? null
    },
  }
  return self
}

class TestDomNode {
  readonly tag: string
  readonly classes: Set<string>
  readonly attrs: Record<string, string>
  readonly style: { display: string; visibility: string }
  hidden: boolean
  parentElement: TestDomNode | null = null
  readonly children: TestDomNode[] = []

  constructor(
    tag: string,
    options: {
      classes?: readonly string[]
      attrs?: Readonly<Record<string, string>>
      style?: { display?: string; visibility?: string }
      hidden?: boolean
      children?: TestDomNode[]
    } = {},
  ) {
    this.tag = tag.toLowerCase()
    this.classes = new Set(options.classes ?? [])
    this.attrs = { ...(options.attrs ?? {}) }
    this.hidden = Boolean(options.hidden || 'hidden' in this.attrs)
    if (this.hidden && !('hidden' in this.attrs)) {
      this.attrs.hidden = ''
    }
    this.style = {
      display: options.style?.display ?? 'block',
      visibility: options.style?.visibility ?? 'visible',
    }
    for (const child of options.children ?? []) {
      child.parentElement = this
      this.children.push(child)
    }
  }

  closest(selector: string): TestDomNode | null {
    if (matchesSelectorList(this, selector)) {
      return this
    }
    let current: TestDomNode | null = this.parentElement
    while (current) {
      if (matchesSelectorList(current, selector)) {
        return current
      }
      current = current.parentElement
    }
    return null
  }

  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name]! : null
  }

  querySelectorAll(selector: string): TestDomNode[] {
    const results: TestDomNode[] = []
    const walk = (parent: TestDomNode) => {
      for (const child of parent.children) {
        if (matchesSelectorList(child, selector)) {
          results.push(child)
        }
        walk(child)
      }
    }
    walk(this)
    return results
  }
}

function matchesSimpleSelector(node: TestDomNode, rawSelector: string): boolean {
  const selector = rawSelector.trim()
  if (!selector) {
    return false
  }
  const tagMatch = /^[a-z][a-z0-9-]*/i.exec(selector)
  if (tagMatch && node.tag !== tagMatch[0].toLowerCase()) {
    return false
  }
  for (const classMatch of selector.matchAll(/\.([a-z0-9_-]+)/gi)) {
    if (!node.classes.has(classMatch[1]!)) {
      return false
    }
  }
  for (const attrMatch of selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
    const attrName = attrMatch[1]!.trim()
    const attrValue = attrMatch[2]
    if (!(attrName in node.attrs)) {
      return false
    }
    if (attrValue !== undefined && node.attrs[attrName] !== attrValue) {
      return false
    }
  }
  return true
}

function matchesSelectorList(node: TestDomNode, selectorList: string): boolean {
  return selectorList.split(',').some((item) => matchesSimpleSelector(node, item))
}

function createDomElement(
  tag: string,
  options: {
    classes?: readonly string[]
    attrs?: Readonly<Record<string, string>>
    style?: { display?: string; visibility?: string }
    hidden?: boolean
    children?: TestDomNode[]
  } = {},
): TestDomNode {
  return new TestDomNode(tag, options)
}

function createDomRange(root: TestDomNode, start: TestDomNode, end: TestDomNode) {
  const ordered: TestDomNode[] = []
  const walk = (node: TestDomNode) => {
    ordered.push(node)
    for (const child of node.children) {
      walk(child)
    }
  }
  walk(root)
  const startIdx = ordered.indexOf(start)
  const endIdx = ordered.indexOf(end)
  const [low, high] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx]

  const ancestors = new Set<TestDomNode>()
  for (let current: TestDomNode | null = start; current; current = current.parentElement) {
    ancestors.add(current)
  }
  let common: TestDomNode = root
  for (let current: TestDomNode | null = end; current; current = current.parentElement) {
    if (ancestors.has(current)) {
      common = current
      break
    }
  }

  return {
    commonAncestorContainer: common,
    startContainer: { parentElement: start },
    endContainer: { parentElement: end },
    intersectsNode(target: TestDomNode) {
      const targetIdx = ordered.indexOf(target)
      if (targetIdx === -1) {
        return false
      }
      // 节点本身或其任一祖先/后代落在选区文档序范围内即视为相交。
      if (targetIdx >= low && targetIdx <= high) {
        return true
      }
      for (let idx = low; idx <= high; idx++) {
        let current: TestDomNode | null = ordered[idx]!
        while (current) {
          if (current === target) {
            return true
          }
          current = current.parentElement
        }
      }
      return false
    },
  }
}

/** 编译真实的 AssistantTurnQuestion.vue（脚本与模板完整编译，不在测试里重写 setup）。 */
function loadAssistantTurnQuestionComponent(): Component {
  const source = readFileSync(
    new URL('../../../app/components/site/AssistantTurnQuestion.vue', import.meta.url),
    'utf8',
  )
  const { descriptor } = parse(source, { filename: 'AssistantTurnQuestion.vue' })
  const compiledScript = compileScript(descriptor, { id: 'assistant-turn-question' })
  const compiledTemplate = compileTemplate({
    id: 'assistant-turn-question',
    filename: 'AssistantTurnQuestion.vue',
    source: descriptor.template!.content,
    compilerOptions: {
      bindingMetadata: compiledScript.bindings,
    },
  })
  const scriptJs = transpileModule(compiledScript.content, {
    compilerOptions: { module: 1 },
  }).outputText
  const templateJs = transpileModule(compiledTemplate.code, {
    compilerOptions: { module: 1 },
  }).outputText

  const loadModule = (code: string) => {
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    const fakeRequire = (specifier: string) => {
      if (specifier === 'vue') {
        return vueRuntime
      }
      if (specifier === '../../utils/site/assistantQuestion') {
        return assistantQuestionModule
      }
      throw new Error(`Unexpected import in AssistantTurnQuestion test: ${specifier}`)
    }
    const runner = new Function('require', 'module', 'exports', code)
    runner(fakeRequire, mod, mod.exports)
    return mod.exports
  }

  const component = loadModule(scriptJs).default as Component & { render?: unknown }
  const { render } = loadModule(templateJs)
  return {
    ...component,
    render: render as Component,
  } as Component
}

const AssistantTurnQuestion = loadAssistantTurnQuestionComponent()

function renderAssistantTurnQuestion(rawQuestion: string) {
  return renderToString(
    createSSRApp({
      render: () => h(AssistantTurnQuestion, { rawQuestion }),
    }),
  )
}

interface VirtualNode {
  type: 'element' | 'text' | 'comment'
  tag?: string
  text?: string
  props: Record<string, unknown>
  children: VirtualNode[]
  parent: VirtualNode | null
}

function mountAssistantTurnQuestion(rawQuestion: string) {
  const createNode = (type: VirtualNode['type'], tag?: string, text?: string): VirtualNode => ({
    type,
    tag,
    text,
    props: {},
    children: [],
    parent: null,
  })
  const renderer = createRenderer<VirtualNode, VirtualNode>({
    createElement: (tag) => createNode('element', tag),
    createText: (text) => createNode('text', undefined, text),
    createComment: (text) => createNode('comment', undefined, text),
    setText: (node, text) => {
      node.text = text
    },
    setElementText: (el, text) => {
      el.children = [createNode('text', undefined, text)]
    },
    insert: (child, parent, anchor) => {
      child.parent = parent
      if (anchor) {
        const idx = parent.children.indexOf(anchor)
        parent.children.splice(idx >= 0 ? idx : parent.children.length, 0, child)
      } else {
        parent.children.push(child)
      }
    },
    remove: (child) => {
      if (child.parent) {
        const idx = child.parent.children.indexOf(child)
        if (idx >= 0) {
          child.parent.children.splice(idx, 1)
        }
        child.parent = null
      }
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => {
      if (!node.parent) {
        return null
      }
      const idx = node.parent.children.indexOf(node)
      return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null
    },
    patchProp: (el, key, _prev, next) => {
      if (next === null || next === undefined) {
        Reflect.deleteProperty(el.props, key)
      } else {
        el.props[key] = next
      }
    },
  })

  const root = createNode('element', 'root')
  const app = renderer.createApp({
    render: () => h(AssistantTurnQuestion, { rawQuestion }),
  })
  app.mount(root)

  function findByTag(tag: string, node: VirtualNode = root): VirtualNode | null {
    if (node.type === 'element' && node.tag === tag) {
      return node
    }
    for (const child of node.children) {
      const found = findByTag(tag, child)
      if (found) {
        return found
      }
    }
    return null
  }
  function textOf(node: VirtualNode | null): string {
    if (!node) {
      return ''
    }
    if (node.type === 'text') {
      return node.text ?? ''
    }
    return node.children.map(textOf).join('')
  }

  return { root, findByTag, textOf, unmount: () => app.unmount() }
}

describe('划词容器匹配与排除规则（ATDD #6）', () => {
  it('允许公开页 main、正文代码与超链接划词，仅排除助手自身区域、表单/交互控件、导航与 /admin', () => {
    expect(ASSISTANT_SELECTION_SCOPE).toContain('main')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-home-content]')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-assistant-content]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('button')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('input')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('textarea')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('select')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('[contenteditable]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('nav')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('[data-assistant-selection-ignore]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('.assistant-shell')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('.assistant-drawer')
    expect(ASSISTANT_SELECTION_EXCLUDED).not.toContain('a[href]')
    expect(ASSISTANT_SELECTION_EXCLUDED).not.toContain('pre')
    expect(ASSISTANT_SELECTION_EXCLUDED).not.toContain('code')

    expect(isEligibleSelectionElement(null)).toBe(false)
    // 普通公开页 <main> 即使未手写 data-assistant-content 也允许划词。
    expect(isEligibleSelectionElement(fakeElement(['main']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['[data-home-content]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]']))).toBe(true)
    // 博客正文中的行内 code、代码块 pre 与正文超链接 a[href] 均放行。
    expect(isEligibleSelectionElement(fakeElement(['main', 'a[href]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['main', 'pre']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['main', 'code']))).toBe(true)

    // 仅排除 AI 助手自身界面与交互/导航/编辑控件。
    expect(isEligibleSelectionElement(fakeElement(['main', 'button']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'input']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'textarea']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'select']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', '[contenteditable]']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'nav']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'form']))).toBe(false)
    expect(
      isEligibleSelectionElement(fakeElement(['main', '[data-assistant-selection-ignore]'])),
    ).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', '.assistant-shell']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['.assistant-drawer']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['.assistant-launch']))).toBe(false)
  })

  it('DOM 树 Range：跨 HomeAsk/button/nav 及可见 aria-hidden 控件拦截，跨祖先 hidden/display:none/visibility:hidden 与 code/pre/a 放行', () => {
    vi.stubGlobal('Element', TestDomNode)
    vi.stubGlobal('window', {
      getComputedStyle: (el: TestDomNode) => el.style,
    })
    try {
      // 1. 首页 DOM 树：Hero -> 可见 HomeAsk -> 最近在折腾，跨过 HomeAsk 必须拦截。
      const heroText = createDomElement('p')
      const homeAsk = createDomElement('div', {
        classes: ['home-ask-slot'],
        attrs: { 'data-assistant-selection-ignore': '' },
        children: [createDomElement('section', { classes: ['home-ask'] })],
      })
      const homeNow = createDomElement('aside', { classes: ['home-now'] })
      const homeMain = createDomElement('main', {
        attrs: { 'data-home-content': '' },
        children: [heroText, homeAsk, homeNow],
      })

      expect(isEligibleSelectionRange(null)).toBe(false)
      expect(
        isEligibleSelectionRange(createDomRange(homeMain, heroText, homeNow), { pathname: '/' }),
      ).toBe(false)

      // 仅设置 aria-hidden="true" 但仍视觉可见时，绝不能当成隐藏（仍需拦截）。
      homeAsk.attrs['aria-hidden'] = 'true'
      expect(
        isEligibleSelectionRange(createDomRange(homeMain, heroText, homeNow), { pathname: '/' }),
      ).toBe(false)

      // 关闭态通过 CSS visibility: hidden 收起后（HomeAsk.vue .is-collapsed），不误伤跨段划词。
      homeAsk.style.visibility = 'hidden'
      expect(
        isEligibleSelectionRange(createDomRange(homeMain, heroText, homeNow), { pathname: '/' }),
      ).toBe(true)

      // 2. 博客正文 DOM 树：跨 code/pre/a 与祖先 hidden / display:none / visibility:hidden 内的 button 均放行；
      //    跨可见 button（含带 aria-hidden="true" 的可见按钮）或 nav 均拦截。
      const paraBefore = createDomElement('p')
      const inlineCode = createDomElement('code')
      const articleLink = createDomElement('a', { attrs: { href: '/blog/other' } })
      const preCode = createDomElement('pre', { children: [createDomElement('code')] })
      const hiddenWrapperWithButton = createDomElement('div', {
        hidden: true,
        children: [createDomElement('button')],
      })
      const displayNoneWrapperWithButton = createDomElement('div', {
        style: { display: 'none' },
        children: [createDomElement('button')],
      })
      const visibilityHiddenWrapperWithButton = createDomElement('div', {
        style: { visibility: 'hidden' },
        children: [createDomElement('button')],
      })
      const paraAfter = createDomElement('p')
      const visibleAriaHiddenButton = createDomElement('button', {
        attrs: { 'aria-hidden': 'true' },
      })
      const paraAfterAriaButton = createDomElement('p')
      const visibleButton = createDomElement('button')
      const pagerNav = createDomElement('nav')
      const paraEnd = createDomElement('p')
      const blogMain = createDomElement('main', {
        children: [
          paraBefore,
          inlineCode,
          articleLink,
          preCode,
          hiddenWrapperWithButton,
          displayNoneWrapperWithButton,
          visibilityHiddenWrapperWithButton,
          paraAfter,
          visibleAriaHiddenButton,
          paraAfterAriaButton,
          visibleButton,
          pagerNav,
          paraEnd,
        ],
      })

      expect(
        isEligibleSelectionRange(createDomRange(blogMain, paraBefore, paraAfter), {
          pathname: '/blog/ts-notes',
        }),
      ).toBe(true)
      // 跨可见但带 aria-hidden="true" 的按钮必须拦截。
      expect(
        isEligibleSelectionRange(createDomRange(blogMain, paraAfter, paraAfterAriaButton), {
          pathname: '/blog/ts-notes',
        }),
      ).toBe(false)
      // 跨普通可见按钮与 nav 必须拦截。
      expect(
        isEligibleSelectionRange(createDomRange(blogMain, paraAfterAriaButton, paraEnd), {
          pathname: '/blog/ts-notes',
        }),
      ).toBe(false)
      expect(
        isEligibleSelectionRange(createDomRange(blogMain, paraAfterAriaButton, pagerNav), {
          pathname: '/blog/ts-notes',
        }),
      ).toBe(false)

      // 3. 后台管理页 /admin/** 一律禁用划词。
      expect(
        isEligibleSelectionRange(createDomRange(blogMain, paraBefore, paraAfter), {
          pathname: '/admin/blogs/1',
        }),
      ).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('划词摘录来源解析、独立额度与可逆解析', () => {
  it('优先解析最近实体或容器的 data-assistant-source-*（含项目 slug），无标注时按路由兜底', () => {
    const blogNode = fakeElement(['main'], {
      'data-assistant-source-type': 'blog',
      'data-assistant-source-title': '喜欢的食物',
      'data-assistant-source-slug': 'food-liked',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: blogNode })).toEqual({
      type: 'blog',
      title: '喜欢的食物',
      slug: 'food-liked',
    })

    const projectNode = fakeElement(['main'], {
      'data-assistant-source-type': 'project',
      'data-assistant-source-title': 'Mai Portfolio',
      'data-assistant-source-slug': 'mai-portfolio',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: projectNode })).toEqual({
      type: 'project',
      title: 'Mai Portfolio',
      slug: 'mai-portfolio',
    })

    // 确认 ProjectCard.vue 已携带 data-assistant-source-slug。
    const projectCardSource = readFileSync(
      new URL('../../../app/components/project/ProjectCard.vue', import.meta.url),
      'utf8',
    )
    expect(projectCardSource).toContain('data-assistant-source-type="project"')
    expect(projectCardSource).toContain(':data-assistant-source-slug="project.slug || undefined"')

    const plainPageNode = fakeElement(['main'])
    expect(
      resolveSelectionSource(
        { commonAncestorContainer: plainPageNode },
        { pathname: '/blog/food-liked', documentTitle: '喜欢的食物 · 阿霾' },
      ),
    ).toEqual({
      type: 'blog',
      title: '喜欢的食物',
      slug: 'food-liked',
    })
    expect(
      resolveSelectionSource(
        { commonAncestorContainer: plainPageNode },
        { pathname: '/projects', documentTitle: '项目作品 · 阿霾' },
      ),
    ).toEqual({
      type: 'page',
      title: '项目作品',
    })
    expect(
      resolveSelectionSource(
        { commonAncestorContainer: fakeElement(['[data-home-content]']) },
        { pathname: '/' },
      ),
    ).toEqual({
      type: 'page',
      title: '首页',
    })
  })

  it('来源展示标签保留含斜杠与中文括号的正常标题（上限 120 字）且绝不含 / slug: xxx，quote 独立 200 字', () => {
    expect(
      formatAssistantQuoteSource({ type: 'blog', title: 'CI/CD 实践（上）', slug: 'ci-cd-1' }),
    ).toBe('博客文章《CI/CD 实践（上）》')
    const longNormalTitle =
      '从零搭建个人作品集全栈架构、混合检索与运维实践完整记录（第一阶段与第二阶段总结）'
    expect(
      formatAssistantQuoteSource({ type: 'blog', title: longNormalTitle, slug: 'full-guide' }),
    ).toBe(`博客文章《${longNormalTitle}》`)
    expect(
      formatAssistantQuoteSource({ type: 'project', title: '个人作品集', slug: 'mai-portfolio' }),
    ).toBe('项目《个人作品集》')
    expect(formatAssistantQuoteSource({ type: 'page', title: '首页' })).toBe('网页内容 · 首页')
    expect(formatAssistantQuoteSource({ type: 'assistant', title: 'AI对话回复' })).toBe('对话记录')

    const longSlug = 'long-slug-'.repeat(16)
    const longTitle = '超长标题'.repeat(40)
    const normalized = normalizeAssistantQuoteSource({
      type: 'blog',
      title: longTitle,
      slug: longSlug,
    })
    expect(normalized?.title?.length).toBeLessThanOrEqual(ASSISTANT_SOURCE_FIELD_LIMIT)
    expect(normalized?.slug?.length).toBeLessThanOrEqual(ASSISTANT_SOURCE_FIELD_LIMIT)
    expect(
      formatAssistantQuoteSource({ type: 'blog', title: longTitle }).length,
    ).toBeLessThanOrEqual(`博客文章《》`.length + ASSISTANT_SOURCE_FIELD_LIMIT)

    // 即使 slug 很长，quote 仍拥有完整独立的 200 字额度，不再被来源标签挤占。
    const raw200 = '摘'.repeat(ASSISTANT_QUOTE_LIMIT)
    const prepared = prepareAssistantQuote(raw200 + '多出内容', {
      type: 'blog',
      title: '喜欢的食物',
      slug: longSlug,
    })
    expect(prepared.truncated).toBe(true)
    expect(prepared.text).toHaveLength(ASSISTANT_QUOTE_LIMIT)
    expect(prepared.sourceLabel).toBe('博客文章《喜欢的食物》')
    expect(prepared.sourceLabel).not.toContain('slug:')
  })

  it('新 > 引用块支持含中文括号标题与多行空行可逆解析，旧非引用块首行带 > 时不会错拆次行', () => {
    const multiLineQuote = '第一行摘录\n\n> 摘录里的引用行\n第四行摘录'
    const multiLineQuestion = '第一段提问\n\n> 提问里以大于号开头的行'
    const formatted = formatAssistantQuestion(multiLineQuestion, multiLineQuote, {
      type: 'blog',
      title: '部署指南（上）',
      slug: 'deploy-part-1',
    })

    expect(formatted).toBe(
      [
        '参考以下摘录（博客文章《部署指南（上）》）：',
        '> 第一行摘录',
        '>',
        '> > 摘录里的引用行',
        '> 第四行摘录',
        '',
        '第一段提问',
        '',
        '> 提问里以大于号开头的行',
      ].join('\n'),
    )
    expect(formatted).not.toContain('slug:')

    expect(parseAssistantQuestion(formatted)).toEqual({
      sourceLabel: '博客文章《部署指南（上）》',
      quote: multiLineQuote,
      question: multiLineQuestion,
    })

    // 兼容旧历史：标题含中文括号且带 `/ slug: xxx` 尾缀，自动完整保留括号并剔除 slug。
    const legacyParenthesesRecord =
      '参考以下摘录（博客文章《部署指南（上）》 / slug: deploy-part-1）：\n旧摘录正文\n\n解释这段'
    expect(parseAssistantQuestion(legacyParenthesesRecord)).toEqual({
      sourceLabel: '博客文章《部署指南（上）》',
      quote: '旧摘录正文',
      question: '解释这段',
    })

    // 兼容旧非引用块历史：首行恰好以 `> ` 开头但次行是普通文本，应整体按旧 `\n\n` 拆分，次行留在 quote 内。
    const legacyLeadingGtRecord =
      '参考以下摘录（博客文章《CI/CD 实践（上）》 / slug: ci-cd-1）：\n> 原文中的引用行\n紧接着的普通第二行\n\n这段怎么理解？'
    expect(parseAssistantQuestion(legacyLeadingGtRecord)).toEqual({
      sourceLabel: '博客文章《CI/CD 实践（上）》',
      quote: '> 原文中的引用行\n紧接着的普通第二行',
      question: '这段怎么理解？',
    })

    const legacyPageRecord = '参考以下摘录（网页内容·首页）：\n旧页摘录\n\n展开讲讲'
    expect(parseAssistantQuestion(legacyPageRecord)).toEqual({
      sourceLabel: '网页内容 · 首页',
      quote: '旧页摘录',
      question: '展开讲讲',
    })

    // 无摘录前缀原样作为纯文本问题返回。
    expect(parseAssistantQuestion('普通提问\n第二行')).toEqual({
      question: '普通提问\n第二行',
    })
  })

  it('真实 AssistantTurnQuestion 组件渲染与展开/收起交互：含括号标题、多行空行、旧格式首行 > 均正确展示', async () => {
    expect(shouldCollapseAssistantQuote('一行短摘录')).toBe(false)
    expect(shouldCollapseAssistantQuote('第一行\n第二行\n第三行')).toBe(false)
    expect(shouldCollapseAssistantQuote('第一行\n第二行\n第三行\n第四行')).toBe(true)
    expect(shouldCollapseAssistantQuote('摘'.repeat(80))).toBe(false)
    expect(shouldCollapseAssistantQuote('摘'.repeat(81))).toBe(true)

    const plainHtml = await renderAssistantTurnQuestion('普通问题')
    expect(plainHtml).toContain('普通问题')
    expect(plainHtml).not.toContain('question-quote')

    const shortHtml = await renderAssistantTurnQuestion(
      formatAssistantQuestion('解释这段', '短摘录', {
        type: 'project',
        title: '个人作品集',
        slug: 'mai-portfolio',
      }),
    )
    expect(shortHtml).toContain('项目《个人作品集》')
    expect(shortHtml).not.toContain('mai-portfolio')
    expect(shortHtml).not.toContain('展开摘录')

    // 真实挂载并点击展开/收起按钮，验证含括号标题与多行含空行摘录的状态切换。
    const longRaw = formatAssistantQuestion('详细解释', '第1行\n\n第3行\n第4行', {
      type: 'blog',
      title: '部署指南（上）',
      slug: 'deploy-part-1',
    })
    const mounted = mountAssistantTurnQuestion(longRaw)
    expect(mounted.textOf(mounted.root)).toContain('博客文章《部署指南（上）》')
    expect(mounted.textOf(mounted.root)).not.toContain('deploy-part-1')
    const blockquote = mounted.findByTag('blockquote')!
    const toggle = mounted.findByTag('button')!
    expect(String(blockquote.props.class)).toContain('is-collapsed')
    expect(toggle.props['aria-expanded']).toBe(false)
    expect(mounted.textOf(toggle).trim()).toBe('展开摘录')

    ;(toggle.props.onClick as () => void)()
    await nextTick()
    expect(String(blockquote.props.class)).not.toContain('is-collapsed')
    expect(toggle.props['aria-expanded']).toBe(true)
    expect(mounted.textOf(toggle).trim()).toBe('收起摘录')

    ;(toggle.props.onClick as () => void)()
    await nextTick()
    expect(String(blockquote.props.class)).toContain('is-collapsed')
    expect(toggle.props['aria-expanded']).toBe(false)
    mounted.unmount()

    // 旧格式首行带 `>` 且标题含括号与 `/ slug:`，真实组件渲染时次行不落入问题区且剔除 slug。
    const legacyMounted = mountAssistantTurnQuestion(
      '参考以下摘录（博客文章《部署指南（上）》 / slug: deploy-part-1）：\n> 第一行引用\n第二行仍在摘录里\n\n历史提问',
    )
    expect(legacyMounted.textOf(legacyMounted.root)).toContain('博客文章《部署指南（上）》')
    expect(legacyMounted.textOf(legacyMounted.root)).not.toContain('deploy-part-1')
    expect(legacyMounted.textOf(legacyMounted.findByTag('blockquote'))).toBe(
      '> 第一行引用\n第二行仍在摘录里',
    )
    expect(legacyMounted.textOf(legacyMounted.findByTag('p'))).toBe('历史提问')
    legacyMounted.unmount()
  })
})

describe('划词工具栏视口自适应定位与 visualViewport 适配', () => {
  const viewport = { width: 1280, height: 800 }
  const toolbar = { width: 240, height: 44 }

  it('resolveSelectionViewport 优先读取 visualViewport 偏移与宽高，缺省回退布局视口', () => {
    expect(
      resolveSelectionViewport(
        {
          innerWidth: 1000,
          innerHeight: 800,
          visualViewport: { width: 420, height: 320, offsetLeft: 180, offsetTop: 140 },
        },
        { width: 980, height: 780 },
      ),
    ).toEqual({
      width: 420,
      height: 320,
      offsetLeft: 180,
      offsetTop: 140,
    })

    expect(
      resolveSelectionViewport(
        { innerWidth: 1000, innerHeight: 800, visualViewport: null },
        { width: 980, height: 780 },
      ),
    ).toEqual({
      width: 980,
      height: 780,
      offsetLeft: 0,
      offsetTop: 0,
    })
  })

  it('视口中部选区默认落在选区下方并与左缘对齐', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 200, right: 360, top: 300, bottom: 324, width: 160, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 200,
      y: 332,
      maxWidth: 1264,
      placement: 'bottom',
    })
  })

  it('靠近视口底部时自动翻转到选区上方，避免遮挡所选正文', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 200, right: 360, top: 740, bottom: 764, width: 160, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 200,
      y: 688,
      maxWidth: 1264,
      placement: 'top',
    })
  })

  it('靠近视口右缘或右下角时同时翻转横向与纵向并钳制在边距内', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 1120, right: 1260, top: 750, bottom: 774, width: 140, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 1020,
      y: 698,
      maxWidth: 1264,
      placement: 'top',
    })
  })

  it('双指缩放下按 visualViewport 偏移与可见宽度计算翻转、钳制与 maxWidth', () => {
    const zoomedViewport = { width: 320, height: 260, offsetLeft: 200, offsetTop: 150 }
    expect(
      computeSelectionToolsPosition(
        { left: 380, right: 500, top: 360, bottom: 384, width: 120, height: 24 },
        zoomedViewport,
        toolbar,
      ),
    ).toEqual({
      x: 260,
      y: 308,
      maxWidth: 304,
      placement: 'top',
    })

    expect(
      computeSelectionToolsPosition(
        { left: 50, right: 180, top: 200, bottom: 224, width: 130, height: 24 },
        zoomedViewport,
        toolbar,
      ),
    ).toBeNull()
  })

  it('左缘越界与超长跨屏选区都会安全钳制在视口内', () => {
    expect(
      computeSelectionToolsPosition(
        { left: -40, right: 120, top: 200, bottom: 220, width: 160, height: 20 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 8,
      y: 228,
      maxWidth: 1264,
      placement: 'bottom',
    })

    const tallResult = computeSelectionToolsPosition(
      { left: 100, right: 400, top: 10, bottom: 790, width: 300, height: 780 },
      viewport,
      toolbar,
    )
    expect(tallResult).not.toBeNull()
    expect(tallResult!.y).toBeGreaterThanOrEqual(8)
    expect(tallResult!.y + toolbar.height).toBeLessThanOrEqual(viewport.height - 8)
  })

  it('空选区或完全滚出视口时返回 null 以隐藏工具栏', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 100, top: 100, bottom: 100, width: 0, height: 0 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 200, top: -50, bottom: -10, width: 100, height: 40 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 200, top: 820, bottom: 860, width: 100, height: 40 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
  })
})

describe('HomeAssistant 选区手柄刷新与独立 quote/source 提交', () => {
  it('selectionchange 调度 rAF 刷新定位，且 200 字摘录 + 300 字提问可作为独立字段正常提交', async () => {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    let queuedFrame: (() => void) | undefined
    const send = vi.fn().mockResolvedValue({ status: 'completed' })
    const prose = fakeElement(['main'])
    let liveText = '初始选区文本'
    let liveRect = { left: 220, right: 340, top: 200, bottom: 224, width: 120, height: 24 }
    const removeAllRanges = vi.fn()
    const selectionState = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => liveText,
      getRangeAt: () => ({
        commonAncestorContainer: prose,
        startContainer: { parentElement: prose },
        endContainer: { parentElement: prose },
        getBoundingClientRect: () => liveRect,
      }),
      removeAllRanges,
    }
    const dialogStub = {
      open: false,
      showModal() {
        this.open = true
      },
      close() {
        this.open = false
      },
    }
    const selectionToolsRef = {
      getBoundingClientRect: () => ({ width: 210, height: 40 }),
    }
    const winStub = {
      innerWidth: 800,
      innerHeight: 600,
      location: { pathname: '/blog/food-liked' },
      visualViewport: {
        width: 320,
        height: 260,
        offsetLeft: 200,
        offsetTop: 150,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      getSelection: () => selectionState,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }

    function resolveTemplateRef(name: string) {
      if (name === 'drawer') {
        return dialogStub
      }
      if (name === 'selectionTools') {
        return selectionToolsRef
      }
      return {
        focus: vi.fn(),
        scrollTo: vi.fn(),
        close: vi.fn(),
        hasAttribute: () => false,
        getAttribute: () => null,
        closest: () => null,
        contains: () => false,
        querySelectorAll: () => [],
      }
    }
    const FakeElement = function FakeElement() {}

    const vm = runInNewContext(
      compiled +
        ';({ onSelectionChange, selectAction, submit, selectedText, tools, quote, draft, actionError });',
      {
        computed,
        ref,
        shallowRef: (value: unknown) => ({ value }),
        watch,
        nextTick,
        defineAsyncComponent: vi.fn(),
        defineProps: () => ({ name: '站长' }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        useNuxtApp: () => ({ payload: {}, static: {} }),
        useFeedback: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
        useTemplateRef: (name: string) => ({ value: resolveTemplateRef(name) }),
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        requestAnimationFrame: (cb: () => void) => {
          queuedFrame = cb
          return 1
        },
        cancelAnimationFrame: () => {
          queuedFrame = undefined
        },
        matchMedia: () => ({ matches: false }),
        window: winStub,
        document: {
          title: '喜欢的食物 · 阿霾',
          activeElement: null,
          body: { style: { overflow: '' } },
          documentElement: { clientWidth: 800, clientHeight: 600 },
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        HTMLElement: FakeElement,
        Element: FakeElement,
        Node: FakeElement,
        useAssistantCitations: () => ({
          titles: ref({}),
          ensureTitles: vi.fn(),
        }),
        useSiteAssistant: () => ({
          enabled: ref(true),
          welcomePlayed: ref(false),
          turns: ref([]),
          generating: ref(false),
          progress: ref(undefined),
          finishedProgress: new WeakMap(),
          restoring: ref(false),
          latest: ref(undefined),
          error: ref(''),
          canStop: ref(false),
          canCancelWait: ref(false),
          histories: ref([]),
          conversationId: ref(undefined),
          nextCursor: ref(null),
          loggedIn: ref(false),
          accountKey: ref('anonymous'),
          bootstrap: vi.fn().mockResolvedValue(undefined),
          loadStatus: vi.fn().mockResolvedValue(undefined),
          closeHistory: vi.fn(),
          loadOlderTurns: vi.fn(),
          conversationTitle: ref(undefined),
          olderCursor: ref(null),
          loadingOlder: ref(false),
          sendWhenReady: send,
          stop: vi.fn(),
          clearing: ref(false),
          canClearContent: ref(false),
          clearContent: vi.fn(),
          newConversation: vi.fn(),
          open: vi.fn(),
          loadHistory: vi.fn(),
          registerDrawerHost: () => () => undefined,
        }),
        ASSISTANT_NETWORK_ERROR_MESSAGE: '网络异常，请稍后再试',
        ASSISTANT_TIMEOUT_ERROR_MESSAGE: '等待回答超时，请稍后重试。',
        isActiveTurnStatus: (status: string) =>
          status === 'pending' || status === 'accepted' || status === 'running',
        BLOG_PUBLIC_CACHE_PREFIX: 'blog:PUBLIC:',
        createCitationTitleMap: assistantCitationsModule.createCitationTitleMap,
        hasVisibleBody: assistantCitationsModule.hasVisibleBody,
        ...assistantHistoryModule,
        ASSISTANT_QUESTION_LIMIT: assistantQuestionModule.ASSISTANT_QUESTION_LIMIT,
        ASSISTANT_QUOTE_LIMIT: assistantQuestionModule.ASSISTANT_QUOTE_LIMIT,
        prepareAssistantQuote: assistantQuestionModule.prepareAssistantQuote,
        computeSelectionToolsPosition: assistantSelectionModule.computeSelectionToolsPosition,
        DEFAULT_SELECTION_TOOLS_SIZE: assistantSelectionModule.DEFAULT_SELECTION_TOOLS_SIZE,
        isEligibleSelectionRange: assistantSelectionModule.isEligibleSelectionRange,
        resolveSelectionSource: assistantSelectionModule.resolveSelectionSource,
        resolveSelectionViewport: assistantSelectionModule.resolveSelectionViewport,
      },
    )

    // 1. 移动端拖拽手柄触发 selectionchange -> 调度 rAF 并按 visualViewport 定位。
    vm.onSelectionChange()
    expect(queuedFrame).toBeTypeOf('function')
    queuedFrame?.()
    await nextTick()
    expect(vm.selectedText.value).toBe('初始选区文本')
    expect(vm.tools.value).toEqual({
      x: 220,
      y: 232,
      maxWidth: 304,
      placement: 'bottom',
    })

    // 2. 手柄继续移动，点击快捷动作时优先读取最新有效选区，并作为独立 quote/source 传给 send。
    liveText = '拖动手柄后的完整段落'
    liveRect = { left: 360, right: 500, top: 360, bottom: 384, width: 140, height: 24 }
    vm.onSelectionChange()
    vm.selectAction('解释这段')
    expect(vm.selectedText.value).toBe('拖动手柄后的完整段落')
    expect(vm.quote.value).toBeUndefined()
    expect(send).toHaveBeenCalledWith('解释这段', {
      quote: '拖动手柄后的完整段落',
      source: { type: 'blog', title: '喜欢的食物', slug: 'food-liked' },
    })
    expect(removeAllRanges).toHaveBeenCalledOnce()

    // 3. 选区位于博客正文容器：待发送预览条去 slug，且 200 字摘录 + 300 字提问可正常发送，301 字提问拦截。
    const blogProse = fakeElement(['main'], {
      'data-assistant-source-type': 'blog',
      'data-assistant-source-title': '喜欢的食物',
      'data-assistant-source-slug': 'food-liked',
    })
    selectionState.getRangeAt = () => ({
      commonAncestorContainer: blogProse,
      startContainer: { parentElement: blogProse },
      endContainer: { parentElement: blogProse },
      getBoundingClientRect: () => liveRect,
    })
    liveText = '摘'.repeat(ASSISTANT_QUOTE_LIMIT)
    vm.selectAction('就这段提问')
    expect(vm.quote.value?.sourceLabel).toBe('博客文章《喜欢的食物》')
    expect(vm.quote.value?.sourceLabel).not.toContain('slug:')
    expect(vm.quote.value?.text).toHaveLength(ASSISTANT_QUOTE_LIMIT)

    const exact300Question = '问'.repeat(ASSISTANT_QUESTION_LIMIT)
    send.mockClear()
    await vm.submit(exact300Question + '超', 'draft')
    expect(send).not.toHaveBeenCalled()
    expect(vm.actionError.value).toContain('301')

    await vm.submit(exact300Question, 'draft')
    expect(send).toHaveBeenCalledWith(exact300Question, {
      quote: '摘'.repeat(ASSISTANT_QUOTE_LIMIT),
      source: { type: 'blog', title: '喜欢的食物', slug: 'food-liked' },
    })
    expect(vm.draft.value).toBe('')
    expect(vm.quote.value).toBeUndefined()
    expect(vm.actionError.value).toBe('')
  })
})
