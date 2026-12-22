import type { parseBlogMarkdown } from './parser'

type MarkdownDocument = Awaited<ReturnType<typeof parseBlogMarkdown>>
type ParseResult = Promise<MarkdownDocument>

// 面向单机公开文章规模（<100 篇，热文集中于 20-60 篇），扩大有界 LRU 容量以避免轮询访问命中率归零；
// 安全边界不变：仅缓存已通过公开接口校验的纯正文 AST，不缓存私有内容或签名资源地址。
export const BLOG_PARSE_CACHE_LIMITS = { entries: 64, characters: 600000 } as const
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
