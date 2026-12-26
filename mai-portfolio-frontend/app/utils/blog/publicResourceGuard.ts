import { Marked, type Token, type Tokens } from 'marked'
import { matchMathSource } from '../markdown/mathSyntax'

const INTERNAL_RESOURCE_MENTION = /(?:resource|asset):\/\//i
const INTERNAL_RESOURCE_TARGET = /^(?:resource|asset):\/\//i
const TARGET_TOKEN_TYPES = new Set(['link', 'image', 'def'])

function createPublicResourceLexer(): Marked {
  return new Marked({
    gfm: true,
    breaks: false,
    extensions: [
      {
        name: 'mathBlock',
        level: 'block',
        start(src: string) {
          const index = src.search(/\$\$|\\\[/)
          return index < 0 ? undefined : index
        },
        tokenizer(src: string) {
          const matched = matchMathSource(src, true)
          return matched ? { type: 'mathBlock', raw: matched.raw } : undefined
        },
      },
      {
        name: 'mathInline',
        level: 'inline',
        start(src: string) {
          const index = src.search(/\$|\\\(/)
          return index < 0 ? undefined : index
        },
        tokenizer(src: string) {
          const matched = matchMathSource(src, false)
          return matched ? { type: 'mathInline', raw: matched.raw } : undefined
        },
      },
    ],
  })
}

let cachedLexer: Marked | undefined

function getPublicResourceLexer(): Marked {
  cachedLexer ??= createPublicResourceLexer()
  return cachedLexer
}

function isInternalResourceHref(href: unknown): boolean {
  return typeof href === 'string' && INTERNAL_RESOURCE_TARGET.test(href.trim())
}

function tableHasInternalResource(token: Tokens.Table): boolean {
  const cells = [...token.header, ...token.rows.flat()]
  return cells.some((cell) => tokensHaveInternalResource(cell.tokens))
}

function tokenHasInternalResource(token: Token): boolean {
  if (
    TARGET_TOKEN_TYPES.has(token.type) &&
    isInternalResourceHref((token as { href?: unknown }).href)
  ) {
    return true
  }
  if (token.type === 'table') {
    return tableHasInternalResource(token as Tokens.Table)
  }
  if (token.type === 'list') {
    return (token as Tokens.List).items.some((item) => tokensHaveInternalResource(item.tokens))
  }
  const nested = (token as { tokens?: Token[] }).tokens
  return Array.isArray(nested) && tokensHaveInternalResource(nested)
}

function tokensHaveInternalResource(tokens: readonly Token[]): boolean {
  return tokens.some(tokenHasInternalResource)
}

/**
 * 兜底检查公开文章 Markdown 是否泄漏未解析的内部资源协议目标（resource:// / asset://）。
 * 仅检查 Markdown AST 中的真实链接、图片与引用定义目标，避免误杀正文、代码块、行内代码或公式里的字面示例。
 */
export function hasUnresolvedPublicResource(content: string): boolean {
  if (!INTERNAL_RESOURCE_MENTION.test(content)) {
    return false
  }
  const tokens = getPublicResourceLexer().lexer(content)
  if (Object.values(tokens.links).some((link) => isInternalResourceHref(link.href))) {
    return true
  }
  return tokensHaveInternalResource(tokens)
}
