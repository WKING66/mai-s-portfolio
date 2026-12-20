import type { parseBlogMarkdown } from './parser'

type MarkdownDocument = Awaited<ReturnType<typeof parseBlogMarkdown>>
type ParseResult = Promise<MarkdownDocument>

export const BLOG_PARSE_CACHE_LIMITS = { entries: 4, characters: 200000 } as const
const publicDocuments = new Map<string, ParseResult>()
let cachedCharacters = 0

function rememberPublicDocument(source: string, result: ParseResult) {
  publicDocuments.set(source, result)
  cachedCharacters += source.length
  while (
    publicDocuments.size > BLOG_PARSE_CACHE_LIMITS.entries ||
    cachedCharacters > BLOG_PARSE_CACHE_LIMITS.characters
  ) {
    const first = publicDocuments.keys().next().value!
    publicDocuments.delete(first)
    cachedCharacters -= first.length
  }

  // 解析失败可以重试；已淘汰的旧 Promise 无权清掉后来写入的同文结果。
  void result.catch(() => {
    if (publicDocuments.get(source) === result) {
      publicDocuments.delete(source)
      cachedCharacters -= source.length
    }
  })
}

/** 仅供已通过公开详情接口校验的正文；SSR 和浏览器各自维护有界 AST，资源投影由调用方另行注入。 */
export function reusePublicMarkdown(source: string, parse: () => ParseResult): ParseResult {
  if (source.length > BLOG_PARSE_CACHE_LIMITS.characters) {
    return parse()
  }
  const cached = publicDocuments.get(source)
  if (cached) {
    publicDocuments.delete(source)
    publicDocuments.set(source, cached)
    return cached
  }
  const result = parse()
  rememberPublicDocument(source, result)
  return result
}
