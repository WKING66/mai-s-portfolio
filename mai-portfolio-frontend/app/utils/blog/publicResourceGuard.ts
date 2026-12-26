import { createMarkdownParser, type MarkdownExitPlugin } from 'comark'
import math from 'comark/plugins/math'
import { blogLiteralDefinitionPlugin } from '../markdown/literalDefinitions'
import { blogMathSyntax } from '../markdown/mathTokens'

type MarkdownParserInstance = Parameters<MarkdownExitPlugin>[0]
type MarkdownToken = ReturnType<MarkdownParserInstance['parse']>[number]

interface MarkdownParseEnv {
  references?: Record<string, { title: string; href: string }>
}

const INTERNAL_RESOURCE_TARGET = /^(?:resource|asset):\/\//i
const DIRECT_PROTOCOL_HINT = /(?:resource|asset)\\?:/i
const LINK_OR_DEF_HINT = /(?:\]\(|\]:)/
const HTML_ENTITY_HINT = /&(?:#\d+|#x[\da-f]+|[a-z][a-z0-9]+);/i

let cachedParser: MarkdownParserInstance | undefined

function getPublicResourceParser(): MarkdownParserInstance {
  if (cachedParser) {
    return cachedParser
  }
  let captured: MarkdownParserInstance | undefined
  createMarkdownParser({
    registerDefaultPlugins: false,
    autoClose: false,
    linkify: false,
    plugins: [
      blogLiteralDefinitionPlugin,
      math(),
      blogMathSyntax,
      {
        name: 'public-resource-guard-capture',
        markdownItPlugins: [
          (md: MarkdownParserInstance) => {
            captured = md
          },
        ],
      },
    ],
  })
  if (!captured) {
    throw new Error('Failed to initialize public resource markdown parser')
  }
  cachedParser = captured
  return cachedParser
}

function mightContainInternalResource(content: string): boolean {
  if (DIRECT_PROTOCOL_HINT.test(content)) {
    return true
  }
  return LINK_OR_DEF_HINT.test(content) && HTML_ENTITY_HINT.test(content)
}

function isInternalResourceHref(href: unknown): boolean {
  return typeof href === 'string' && INTERNAL_RESOURCE_TARGET.test(href.trim())
}

function tokenTargetHref(token: MarkdownToken): string | null {
  if (token.type === 'link_open') {
    return token.attrGet('href')
  }
  if (token.type === 'image') {
    return token.attrGet('src')
  }
  return null
}

function tokensHaveInternalResource(tokens: readonly MarkdownToken[]): boolean {
  for (const token of tokens) {
    if (isInternalResourceHref(tokenTargetHref(token))) {
      return true
    }
    if (Array.isArray(token.children) && tokensHaveInternalResource(token.children)) {
      return true
    }
  }
  return false
}

/**
 * 兜底检查公开文章 Markdown 是否泄漏未解析的内部资源协议目标（resource:// / asset://）。
 * 复用与公开阅读器一致的 Comark/MarkdownExit 词法与数学块规则，覆盖 HTML 实体与转义编码、
 * 链接、图片及引用定义目标，避免误杀正文、代码块、行内代码或公式里的字面示例。
 */
export function hasUnresolvedPublicResource(content: string): boolean {
  if (!mightContainInternalResource(content)) {
    return false
  }
  const env: MarkdownParseEnv = {}
  const tokens = getPublicResourceParser().parse(content, env)
  const references = env.references ? Object.values(env.references) : []
  if (references.some((reference) => isInternalResourceHref(reference.href))) {
    return true
  }
  return tokensHaveInternalResource(tokens)
}
