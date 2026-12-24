import { afterEach, describe, expect, it, vi } from 'vitest'
import katex from 'katex'
import { parseBlogMarkdown } from '../../../app/utils/markdown/parser'
import {
  BLOG_PARSE_CACHE_LIMITS,
  reusePublicMarkdown,
} from '../../../app/utils/markdown/publicParseCache'
import { buildBlogChapters } from '../../../app/utils/blog/chapters'

afterEach(() => vi.restoreAllMocks())

const parsePublic = (source: string) => reusePublicMarkdown(source, () => parseBlogMarkdown(source))

describe('bounded immutable reading result reuse', () => {
  it('reuses parsing/highlighting/math for identical content, but refreshes changed source', async () => {
    const render = vi.spyOn(katex, 'renderToString')
    const source = '# 缓存验证\n\n公式 $a^2$\n\n```java\nclass CachedArticle {}\n```'
    const first = await parsePublic(source),
      snapshot = JSON.stringify(first)
    buildBlogChapters(first.nodes)
    const second = await parsePublic(source)
    expect(second).toBe(first)
    expect(JSON.stringify(second)).toBe(snapshot)
    expect(render).toHaveBeenCalledOnce()
    // 首次解析与缓存命中均不等待高亮，着色由代码组件在后台单独补充。
    expect(snapshot).toContain('pending')
    const changed = await parsePublic(source + '\n\n## 新章节')
    expect(changed).not.toBe(first)
    expect(buildBlogChapters(changed.nodes).byId.has('新章节')).toBe(true)
  })
  it('uses hydrated AST on a public revisit while private previews parse independently', async () => {
    const source = '# Hydrated public article'
    const hydrated = await parseBlogMarkdown(source)
    await reusePublicMarkdown(source, () => Promise.resolve(hydrated))

    const worker = vi.fn(() => parseBlogMarkdown(source))
    expect(await reusePublicMarkdown(source, worker)).toBe(hydrated)
    expect(worker).not.toHaveBeenCalled()
    expect(await parseBlogMarkdown(source)).not.toBe(hydrated)
  })
  it('allows retry after a public parse fails', async () => {
    const source = '# Retry a failed parse'
    await expect(
      reusePublicMarkdown(source, () => Promise.reject(new Error('failed'))),
    ).rejects.toThrow('failed')
    await expect(parsePublic(source)).resolves.toHaveProperty('nodes')
  })
  it('evicts old article results instead of growing without bounds', async () => {
    const source = '# 有界缓存基点'
    const first = await parsePublic(source)
    for (let i = 0; i < BLOG_PARSE_CACHE_LIMITS.entries; i++) {
      await parsePublic('# 有界缓存文章 ' + i)
    }
    expect(await parsePublic(source)).not.toBe(first)
  })
  it('retains 20 rotating hot public articles with 100% cache hit while enforcing character cap', async () => {
    expect(BLOG_PARSE_CACHE_LIMITS).toEqual({ entries: 64, characters: 600000 })
    const articles = Array.from({ length: 20 }, (_, i) => `# 热文轮询样本 ${i}\n\n正文内容 ${i}`)
    const parser = vi.fn((source: string) => parseBlogMarkdown(source))
    const firstRound = await Promise.all(
      articles.map((source) => reusePublicMarkdown(source, () => parser(source))),
    )
    const secondRound = await Promise.all(
      articles.map((source) => reusePublicMarkdown(source, () => parser(source))),
    )
    expect(parser).toHaveBeenCalledTimes(20)
    secondRound.forEach((doc, idx) => expect(doc).toBe(firstRound[idx]))

    // 超过字符预算的单篇超大正文不进入缓存，避免挤占其他热文。
    const oversized = '# ' + 'x'.repeat(BLOG_PARSE_CACHE_LIMITS.characters)
    const oversizedParser = vi.fn(() => Promise.resolve(firstRound[0]!))
    await reusePublicMarkdown(oversized, oversizedParser)
    await reusePublicMarkdown(oversized, oversizedParser)
    expect(oversizedParser).toHaveBeenCalledTimes(2)
  })
})
