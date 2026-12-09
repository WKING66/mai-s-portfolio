/** 回答正文中的文本或有效来源脚注片段。 */
export type AnswerSegment =
  { kind: 'text'; text: string } | { kind: 'citation'; index: number; slug: string; label: string }

const CITATION_AT_POS_PATTERN = /\[([1-9][0-9]*)\]/y
const FENCE_OPEN_PATTERN = /[ \t]{0,3}(`{3,}|~{3,})([^\n]*)/y
const LINE_REF_DEF_PATTERN = /[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*(?:\S[^\n]*)?/y
const INLINE_REF_DEF_PATTERN = /\[[1-9][0-9]*\]:/y
const AUTOLINK_PATTERN = /<https?:\/\/[^>]+>/iy
const BARE_URL_PATTERN = /https?:\/\/[^\s<>'"\u3000-\u303f\uff00-\uffef]+/iy
const INLINE_LINK_OR_IMAGE_PATTERN =
  /!?\[(?:\\.|[^\\[\]\r\n]|\[(?:\\.|[^\\[\]\r\n])*\])*\]\([^)\s\r\n]*(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/y
const IMAGE_REF_LINK_PATTERN = /!\[[^[\]\r\n]*\]\[[^[\]\r\n]*\]/y
const TEXT_REF_LINK_PATTERN = /\[(?![1-9][0-9]*\])[^[\]\r\n]+\]\[[1-9][0-9]*\]/y

function matchSticky(pattern: RegExp, text: string, pos: number): RegExpExecArray | null {
  pattern.lastIndex = pos
  return pattern.exec(text)
}

/** 从行首扫描围栏代码块（``` 或 ~~~）；未闭合时延展至文本末尾以避免流式误判。 */
function skipFencedCodeBlock(text: string, pos: number): number | null {
  const open = matchSticky(FENCE_OPEN_PATTERN, text, pos)
  if (!open) {
    return null
  }
  const fence = open[1]!
  const info = open[2]!
  const fenceChar = fence[0]!
  // CommonMark 约定反引号围栏的 info string 不能包含反引号。
  if (fenceChar === '`' && info.includes('`')) {
    return null
  }
  const closePattern = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fence.length},}[ \\t]*\\r?$`)
  const lineEnd = text.indexOf('\n', pos)
  return lineEnd === -1 ? text.length : findFenceEnd(text, lineEnd + 1, closePattern)
}

/** 从正文首行寻找满足旧版围栏关闭规则的整行定界符。 */
function findFenceEnd(text: string, cursor: number, closePattern: RegExp): number {
  while (cursor < text.length) {
    const nextNewline = text.indexOf('\n', cursor)
    const endOfLine = nextNewline === -1 ? text.length : nextNewline
    const line = text.slice(cursor, endOfLine)
    if (closePattern.test(line)) {
      return nextNewline === -1 ? text.length : nextNewline + 1
    }
    if (nextNewline === -1) {
      return text.length
    }
    cursor = nextNewline + 1
  }
  return text.length
}

/** 扫描等长反引号包裹的行内代码 span；未找到闭合反引号时仅跳过起始反引号序列。 */
function skipInlineCodeSpan(text: string, pos: number): number {
  let tickEnd = pos
  while (tickEnd < text.length && text[tickEnd] === '`') {
    tickEnd++
  }
  const tickLength = tickEnd - pos
  let cursor = tickEnd
  while (cursor < text.length) {
    if (text[cursor] !== '`') {
      cursor++
      continue
    }
    let closeEnd = cursor
    while (closeEnd < text.length && text[closeEnd] === '`') {
      closeEnd++
    }
    if (closeEnd - cursor === tickLength) {
      return closeEnd
    }
    cursor = closeEnd
  }
  return tickEnd
}

const SENTINEL = '\uE000'
const V2_HEADER = `${SENTINEL}v2${SENTINEL}`
const V2_TOKEN = /\uE000(?:\uE000|([^\uE000]*)\uE000|r[0-9]*$)?/g
const REF_NUMBER = /^r([1-9][0-9]*)$/

/** 跳过旧版中占用数字方括号的行首代码围栏和引用定义。 */
function skipLegacyLineSyntax(text: string, pos: number): number | null {
  if (pos > 0 && text[pos - 1] !== '\n') {
    return null
  }
  const fenceEnd = skipFencedCodeBlock(text, pos)
  const definition = matchSticky(LINE_REF_DEF_PATTERN, text, pos)
  return fenceEnd ?? (definition ? pos + definition[0].length : null)
}

/** 跳过旧版中应原样显示的转义、代码和 URL。 */
function skipLegacyLiteral(text: string, pos: number): number | null {
  const char = text.charAt(pos)
  if (char === '\\') {
    return Math.min(pos + 2, text.length)
  }
  if (char === '`') {
    return skipInlineCodeSpan(text, pos)
  }
  return skipLegacyUrl(text, pos, char)
}

/** 自动链接与独立 URL 内的数字方括号在历史正文中保持字面含义。 */
function skipLegacyUrl(text: string, pos: number, char: string): number | null {
  const pattern = char === '<' ? AUTOLINK_PATTERN : BARE_URL_PATTERN
  const bareStart = char.toLowerCase() === 'h' && !/[A-Za-z0-9_]/.test(text.charAt(pos - 1))
  const matched = char === '<' || bareStart ? matchSticky(pattern, text, pos) : null
  return matched ? pos + matched[0].length : null
}

/** 跳过旧版中作为 Markdown 链接、图片或定义出现的数字标签。 */
function skipLegacyLinkSyntax(text: string, pos: number): number | null {
  const char = text[pos]
  if (char !== '!' && char !== '[') {
    return null
  }
  const inline = matchSticky(INLINE_LINK_OR_IMAGE_PATTERN, text, pos)
  if (inline) {
    return pos + inline[0].length
  }
  if (char === '!') {
    const image = matchSticky(IMAGE_REF_LINK_PATTERN, text, pos)
    return image ? pos + image[0].length : pos + 1
  }
  const definition = matchSticky(INLINE_REF_DEF_PATTERN, text, pos)
  const link = definition ?? matchSticky(TEXT_REF_LINK_PATTERN, text, pos)
  return link ? pos + link[0].length : null
}

/** 旧版数字标记紧跟 ASCII 标识符时属于普通下标。 */
function legacyCitationAt(text: string, pos: number): RegExpExecArray | null {
  if (text[pos] !== '[' || /[A-Za-z0-9_]/.test(text[pos - 1] ?? '')) {
    return null
  }
  return matchSticky(CITATION_AT_POS_PATTERN, text, pos)
}

/** 按旧扫描优先级跳过应整段保留的 Markdown。 */
function skipLegacySyntax(text: string, pos: number): number | null {
  return (
    skipLegacyLineSyntax(text, pos) ??
    skipLegacyLiteral(text, pos) ??
    skipLegacyLinkSyntax(text, pos)
  )
}

/** 按回答在偏移零声明的版本解码正文，并绑定同一快照中的来源。 */
export class AnswerCitationProtocol {
  /** 版本头属于传输协议，首字到达只看正文是否含非空白字符。 */
  static hasVisibleBody(text: string): boolean {
    const body = text.startsWith(V2_HEADER) ? text.slice(V2_HEADER.length) : text
    return body.trim().length > 0
  }

  /** 来源按持久化快照的顺序与正文编号对应。 */
  constructor(private readonly sources: readonly string[]) {}

  /** 只将已签发且有来源的标记交给上层渲染。 */
  decode(text: string): AnswerSegment[] {
    if (text.startsWith(V2_HEADER)) {
      return this.decodeV2(text.slice(V2_HEADER.length))
    }
    return this.decodeV1(text)
  }

  /** 从左到右消费完整 token，双哨兵始终优先作为字面字符。 */
  private decodeV2(body: string): AnswerSegment[] {
    const segments: AnswerSegment[] = []
    let cursor = 0
    let pendingText = ''
    for (const match of body.matchAll(V2_TOKEN)) {
      pendingText += body.slice(cursor, match.index)
      cursor = match.index + match[0].length
      if (match[0] === SENTINEL + SENTINEL) {
        pendingText += SENTINEL
        continue
      }
      const number = REF_NUMBER.exec(match[1] ?? '')?.[1]
      const index = Number(number)
      const slug = this.sources[index - 1]
      if (slug) {
        this.pushText(segments, pendingText)
        pendingText = ''
        segments.push({ kind: 'citation', index, slug, label: `[${index}]` })
      }
    }
    this.pushText(segments, pendingText + body.slice(cursor))
    return segments
  }

  /** 旧历史没有协议头，保留原有数字脚注和 Markdown 字面规则。 */
  private decodeV1(text: string): AnswerSegment[] {
    const segments: AnswerSegment[] = []
    if (!this.sources.length) {
      this.pushText(segments, text)
      return segments
    }
    let start = 0
    let pos = 0
    while (pos < text.length) {
      const end = skipLegacySyntax(text, pos)
      if (end !== null) {
        pos = end
        continue
      }
      const match = legacyCitationAt(text, pos)
      if (!match) {
        pos++
        continue
      }
      const index = Number(match[1])
      const slug = this.sources[index - 1]
      if (slug) {
        this.pushText(segments, text.slice(start, pos))
        segments.push({ kind: 'citation', index, slug, label: match[0] })
        start = pos + match[0].length
      }
      pos += match[0].length
    }
    this.pushText(segments, text.slice(start))
    return segments
  }

  /** 空正文不产生文本片段，保持渲染入口的空数组契约。 */
  private pushText(segments: AnswerSegment[], text: string): void {
    if (text) {
      segments.push({ kind: 'text', text })
    }
  }
}
