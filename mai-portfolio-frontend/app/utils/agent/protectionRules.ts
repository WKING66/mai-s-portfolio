import {
  PROTECTION_BLOCK_MODE,
  PROTECTION_LIMITS,
  PROTECTION_TEMPLATE_KIND,
  type ProtectionAlias,
  type ProtectionBlockMode,
  type ProtectionBlockView,
  type ProtectionTemplateView,
} from '../../api/agentProtection'

export type ProtectionStatusFilter = 'ALL' | 'ENABLED' | 'DISABLED'
export type ProtectionBlockModeFilter = 'ALL' | ProtectionBlockMode

export interface SystemTemplateMeta {
  label: string
  icon: string
  tone: 'primary' | 'warning' | 'neutral'
}

export const SYSTEM_TEMPLATE_KEYS = {
  REFUSAL: 'system_refusal',
  OFFLINE: 'system_offline',
} as const

const SYSTEM_TEMPLATE_META_MAP: Readonly<Record<string, SystemTemplateMeta>> = {
  [SYSTEM_TEMPLATE_KEYS.REFUSAL]: {
    label: '拒答文案',
    icon: 'i-lucide-shield-ban',
    tone: 'primary',
  },
  [SYSTEM_TEMPLATE_KEYS.OFFLINE]: {
    label: '离线导览',
    icon: 'i-lucide-wifi-off',
    tone: 'warning',
  },
}

export const PROTECTION_BLOCK_MODE_META: Readonly<
  Record<ProtectionBlockMode, { label: string; icon: string; badgeColor: 'neutral' | 'info' }>
> = {
  [PROTECTION_BLOCK_MODE.CONTAINS]: {
    label: '文本子串',
    icon: 'i-lucide-type',
    badgeColor: 'neutral',
  },
  [PROTECTION_BLOCK_MODE.WORD]: {
    label: '英文整词',
    icon: 'i-lucide-whole-word',
    badgeColor: 'info',
  },
}

export const PROTECTION_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  label: string
  value: ProtectionStatusFilter
}> = [
  { label: '全部状态', value: 'ALL' },
  { label: '已启用', value: 'ENABLED' },
  { label: '已停用', value: 'DISABLED' },
]

export const PROTECTION_BLOCK_MODE_FILTER_OPTIONS: ReadonlyArray<{
  label: string
  value: ProtectionBlockModeFilter
}> = [
  { label: '全部模式', value: 'ALL' },
  {
    label: PROTECTION_BLOCK_MODE_META[PROTECTION_BLOCK_MODE.CONTAINS].label,
    value: PROTECTION_BLOCK_MODE.CONTAINS,
  },
  {
    label: PROTECTION_BLOCK_MODE_META[PROTECTION_BLOCK_MODE.WORD].label,
    value: PROTECTION_BLOCK_MODE.WORD,
  },
]

const ZERO_WIDTH_PATTERN = /(?:\u200B|\u200C|\u200D|\u2060|\uFEFF)/g
const UNICODE_WHITESPACE_PATTERN = /\p{White_Space}+/gu
const ONLY_UNICODE_WHITESPACE_PATTERN = /^\p{White_Space}*$/u
const EDGE_SPACE_PATTERN = /^ +| +$/g
const CONTROL_CHAR_PATTERN = /\p{Cc}/u
const ASCII_WORD_PATTERN = /^[a-z0-9_]+$/
const TEMPLATE_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/

export function getSystemTemplateMeta(templateKey: string): SystemTemplateMeta {
  return (
    SYSTEM_TEMPLATE_META_MAP[templateKey] ?? {
      label: templateKey,
      icon: 'i-lucide-shield-alert',
      tone: 'neutral',
    }
  )
}

/** 按 Unicode 码点计长度，与后端 `String.codePointCount` 保持一致。 */
export function countCodePoints(value: string): number {
  let count = 0
  for (const _char of value) {
    count += 1
  }
  return count
}

/**
 * 与后端 `AgentProtectionSnapshot.normalize` 对齐：
 * NFKC -> 小写 -> 去零宽字符 -> Unicode 空白折叠为单空格 -> 仅去首尾空格（保留控制字符待入口校验拒绝）。
 * 仅用于前端预览、校验与检索，写接口须提交原始输入以防二次归一化改变字符组合。
 */
export function normalizeProtectionPhrase(raw: string): string {
  const folded = raw.normalize('NFKC').toLowerCase()
  const withoutZeroWidth = folded.replace(ZERO_WIDTH_PATTERN, '')
  const collapsed = withoutZeroWidth.replace(UNICODE_WHITESPACE_PATTERN, ' ')
  return collapsed.replace(EDGE_SPACE_PATTERN, '')
}

function validateAnswer(answer: string, maxCodePoints: number): string {
  // 对齐后端 Java `Pattern.UNICODE_CHARACTER_CLASS` 的 Unicode White_Space 判定（如拒绝单独 U+0085、允许 U+FEFF）。
  if (ONLY_UNICODE_WHITESPACE_PATTERN.test(answer)) {
    return '回复正文不能为空'
  }
  if (answer.includes('\0')) {
    return '回复正文不能包含空字符'
  }
  if (countCodePoints(answer) > maxCodePoints) {
    return `回复正文不能超过 ${maxCodePoints} 个字符`
  }
  return ''
}

export function validateSystemTemplateAnswer(answer: string): string {
  return validateAnswer(answer, PROTECTION_LIMITS.MAX_SYSTEM_ANSWER_LENGTH)
}

export function validateFaqAnswer(answer: string): string {
  return validateAnswer(answer, PROTECTION_LIMITS.MAX_FAQ_ANSWER_LENGTH)
}

function validateBlockPhraseByMode(
  mode: ProtectionBlockMode,
  normalized: string,
  length: number,
): string {
  const isAsciiWord = ASCII_WORD_PATTERN.test(normalized)
  if (mode === PROTECTION_BLOCK_MODE.WORD) {
    return isAsciiWord ? '' : '英文整词仅允许小写字母、数字与下划线'
  }
  if (isAsciiWord) {
    return '单个英文词请切换为「英文整词」模式'
  }
  if (length < PROTECTION_LIMITS.MIN_CONTAINS_PHRASE_LENGTH) {
    return `文本子串至少需要 ${PROTECTION_LIMITS.MIN_CONTAINS_PHRASE_LENGTH} 个字符`
  }
  return ''
}

export function validateBlockPhrase(
  mode: ProtectionBlockMode,
  rawPhrase: string,
): { normalized: string; error: string } {
  const normalized = normalizeProtectionPhrase(rawPhrase)
  const length = countCodePoints(normalized)
  if (length === 0) {
    return { normalized, error: '请输入拦截短语' }
  }
  if (CONTROL_CHAR_PATTERN.test(normalized)) {
    return { normalized, error: '短语不能包含控制字符' }
  }
  if (length > PROTECTION_LIMITS.MAX_BLOCK_PHRASE_LENGTH) {
    return {
      normalized,
      error: `短语长度不能超过 ${PROTECTION_LIMITS.MAX_BLOCK_PHRASE_LENGTH} 个字符`,
    }
  }
  return { normalized, error: validateBlockPhraseByMode(mode, normalized, length) }
}

export function validateBlockPriority(priority: unknown): string {
  if (
    typeof priority !== 'number' ||
    !Number.isInteger(priority) ||
    priority < PROTECTION_LIMITS.MIN_PRIORITY ||
    priority > PROTECTION_LIMITS.MAX_PRIORITY
  ) {
    return `优先级须为 ${PROTECTION_LIMITS.MIN_PRIORITY}–${PROTECTION_LIMITS.MAX_PRIORITY} 的整数`
  }
  return ''
}

export function validateBlockForm(input: {
  mode: ProtectionBlockMode
  phrase: string
  priority: unknown
}): {
  normalizedPhrase: string
  phraseError: string
  priorityError: string
  valid: boolean
} {
  const { normalized, error: phraseError } = validateBlockPhrase(input.mode, input.phrase)
  const priorityError = validateBlockPriority(input.priority)
  return {
    normalizedPhrase: normalized,
    phraseError,
    priorityError,
    valid: !phraseError && !priorityError,
  }
}

export function validateFaqTemplateKey(rawKey: string): { key: string; error: string } {
  const key = rawKey.trim()
  if (!key) {
    return { key, error: '请输入模板标识' }
  }
  if (key.startsWith('system_')) {
    return { key, error: '模板标识不能以 system_ 开头' }
  }
  if (!TEMPLATE_KEY_PATTERN.test(key)) {
    return {
      key,
      error: '须以小写字母开头，仅含小写字母、数字、_ 或 -（不超过 64 字符）',
    }
  }
  return { key, error: '' }
}

/** 单条 FAQ 触发词基础校验（添加芯片、表单提交与 composable 写入口共用）。 */
export function validateAliasPhrase(rawPhrase: string): { normalized: string; error: string } {
  const normalized = normalizeProtectionPhrase(rawPhrase)
  const length = countCodePoints(normalized)
  if (length === 0) {
    return { normalized, error: '请输入触发词' }
  }
  if (CONTROL_CHAR_PATTERN.test(normalized)) {
    return { normalized, error: '触发词不能包含控制字符' }
  }
  if (length > PROTECTION_LIMITS.MAX_ALIAS_PHRASE_LENGTH) {
    return {
      normalized,
      error: `触发词不能超过 ${PROTECTION_LIMITS.MAX_ALIAS_PHRASE_LENGTH} 个字符`,
    }
  }
  return { normalized, error: '' }
}

export function validateSingleAlias(
  rawPhrase: string,
  existingAliases: readonly ProtectionAlias[],
): { normalized: string; error: string } {
  const base = validateAliasPhrase(rawPhrase)
  if (base.error) {
    return base
  }
  if (
    existingAliases.some((alias) => normalizeProtectionPhrase(alias.phrase) === base.normalized)
  ) {
    return { normalized: base.normalized, error: '该触发词已存在' }
  }
  if (existingAliases.length >= PROTECTION_LIMITS.MAX_ALIASES) {
    return {
      normalized: base.normalized,
      error: `每个 FAQ 最多 ${PROTECTION_LIMITS.MAX_ALIASES} 条触发词`,
    }
  }
  return base
}

export function hasEnabledAlias(template: Pick<ProtectionTemplateView, 'aliases'>): boolean {
  return template.aliases.some((alias) => alias.enabled)
}

function findAliasListItemError(aliases: readonly ProtectionAlias[]): string {
  const seen = new Set<string>()
  for (const alias of aliases) {
    const check = validateAliasPhrase(alias.phrase)
    if (check.error) {
      return check.error
    }
    if (seen.has(check.normalized)) {
      return '存在重复的触发词'
    }
    seen.add(check.normalized)
  }
  return ''
}

export function validateFaqAliases(aliases: readonly ProtectionAlias[], enabled: boolean): string {
  if (aliases.length > PROTECTION_LIMITS.MAX_ALIASES) {
    return `每个 FAQ 最多 ${PROTECTION_LIMITS.MAX_ALIASES} 条触发词`
  }
  const itemError = findAliasListItemError(aliases)
  if (itemError) {
    return itemError
  }
  if (enabled && !aliases.some((alias) => alias.enabled)) {
    return '启用 FAQ 至少需要 1 条启用的触发词'
  }
  return ''
}

export function validateFaqForm(input: {
  templateKey: string
  answer: string
  enabled: boolean
  aliases: readonly ProtectionAlias[]
}): {
  key: string
  keyError: string
  answerError: string
  aliasError: string
  valid: boolean
} {
  const { key, error: keyError } = validateFaqTemplateKey(input.templateKey)
  const answerError = validateFaqAnswer(input.answer)
  const aliasError = validateFaqAliases(input.aliases, input.enabled)
  return {
    key,
    keyError,
    answerError,
    aliasError,
    valid: !keyError && !answerError && !aliasError,
  }
}

export function splitProtectionTemplates(templates: readonly ProtectionTemplateView[]): {
  systemTemplates: ProtectionTemplateView[]
  faqs: ProtectionTemplateView[]
} {
  const systemTemplates: ProtectionTemplateView[] = []
  const faqs: ProtectionTemplateView[] = []
  for (const template of templates) {
    if (template.kind === PROTECTION_TEMPLATE_KIND.SYSTEM_TEMPLATE) {
      systemTemplates.push(template)
    } else {
      faqs.push(template)
    }
  }
  return { systemTemplates, faqs }
}

function blockModeSortRank(mode: ProtectionBlockMode): number {
  return mode === PROTECTION_BLOCK_MODE.WORD ? 0 : 1
}

/** 拦截词列表按 priority 升序、同优先级 WORD 先于 CONTAINS、再按 id 升序，与后端快照匹配顺序对齐。 */
export function sortProtectionBlocks(
  blocks: readonly ProtectionBlockView[],
): ProtectionBlockView[] {
  return [...blocks].sort(
    (left, right) =>
      left.priority - right.priority ||
      blockModeSortRank(left.mode) - blockModeSortRank(right.mode) ||
      left.id - right.id,
  )
}

function matchesStatus(enabled: boolean, status: ProtectionStatusFilter): boolean {
  if (status === 'ENABLED') {
    return enabled
  }
  if (status === 'DISABLED') {
    return !enabled
  }
  return true
}

export function filterProtectionBlocks(
  blocks: readonly ProtectionBlockView[],
  filter: {
    keyword: string
    status: ProtectionStatusFilter
    mode: ProtectionBlockModeFilter
  },
): ProtectionBlockView[] {
  const query = normalizeProtectionPhrase(filter.keyword)
  const sorted = sortProtectionBlocks(blocks)
  return sorted.filter((block) => {
    if (filter.mode !== 'ALL' && block.mode !== filter.mode) {
      return false
    }
    if (!matchesStatus(block.enabled, filter.status)) {
      return false
    }
    if (!query) {
      return true
    }
    return block.phrase.includes(query)
  })
}

export function filterProtectionFaqs(
  faqs: readonly ProtectionTemplateView[],
  filter: {
    keyword: string
    status: ProtectionStatusFilter
  },
): ProtectionTemplateView[] {
  const rawQuery = filter.keyword.trim().toLowerCase()
  const normalizedQuery = normalizeProtectionPhrase(filter.keyword)
  return faqs.filter((faq) => {
    if (!matchesStatus(faq.enabled, filter.status)) {
      return false
    }
    if (!rawQuery && !normalizedQuery) {
      return true
    }
    if (faq.templateKey.toLowerCase().includes(rawQuery)) {
      return true
    }
    if (faq.answer.toLowerCase().includes(rawQuery)) {
      return true
    }
    return faq.aliases.some(
      (alias) =>
        alias.phrase.includes(normalizedQuery) || alias.phrase.toLowerCase().includes(rawQuery),
    )
  })
}
