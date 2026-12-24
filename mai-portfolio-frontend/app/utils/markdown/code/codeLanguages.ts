import { SHIKI_LANGUAGE_METADATA } from './shikiLanguageMetadata'

// 使用纯元数据清单构建语言目录，避免主线程打包第二份 Shiki 动态导入闭包（由高亮 Worker 独占）。
export const CODE_LANGUAGES = [
  { label: '纯文本', value: 'text', aliases: 'plain plaintext txt' },
  ...SHIKI_LANGUAGE_METADATA.filter((language) => language.id !== 'mermaid')
    .map((language) => ({
      label: language.name,
      value: language.id,
      aliases: (language.aliases ?? []).join(' '),
    }))
    .sort((left, right) => left.label.localeCompare(right.label)),
]
const aliases = new Map(
  CODE_LANGUAGES.flatMap((language) =>
    [language.value, ...language.aliases.split(' ')]
      .filter(Boolean)
      .map((name) => [name.toLowerCase(), language.value]),
  ),
)
export function resolveCodeLanguage(language: string) {
  return aliases.get(language.trim().toLowerCase()) ?? 'text'
}

export function codeLanguageOptions(language: string) {
  const value = language.trim().toLowerCase()
  return !value || aliases.has(value)
    ? CODE_LANGUAGES
    : [...CODE_LANGUAGES, { label: language + '（未识别）', value: language, aliases: '' }]
}
