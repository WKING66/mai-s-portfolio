/**
 * 从 shiki/langs 的 bundledLanguagesInfo 提取纯语言元数据（id、name、aliases），
 * 生成 app/utils/markdown/code/shikiLanguageMetadata.ts 供主线程语言目录复用。
 * 这样可避免编辑器主线程打包第二份 Shiki 动态语言导入闭包，由高亮 Worker 独占动态加载。
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bundledLanguagesInfo } from 'shiki/langs'

const targetPath = fileURLToPath(
  new URL('../app/utils/markdown/code/shikiLanguageMetadata.ts', import.meta.url),
)

const entries = bundledLanguagesInfo.map((language) => ({
  id: language.id,
  name: language.name,
  ...(language.aliases?.length ? { aliases: [...language.aliases] } : {}),
}))

const lines = [
  '/**',
  ' * Shiki 语言目录纯元数据清单（由 scripts/generate-shiki-languages.mjs 生成）。',
  ' * 仅保留 id / name / aliases，不包含动态 import() 闭包，避免主线程与高亮 Worker 重复打包 Shiki 语法。',
  ' */',
  'export interface ShikiLanguageMetadata {',
  '  readonly id: string',
  '  readonly name: string',
  '  readonly aliases?: readonly string[]',
  '}',
  '',
  'export const SHIKI_LANGUAGE_METADATA: readonly ShikiLanguageMetadata[] = [',
  ...entries.map((entry) => {
    const aliasesPart = entry.aliases
      ? `, aliases: [${entry.aliases.map((alias) => JSON.stringify(alias).replaceAll('"', "'")).join(', ')}]`
      : ''
    const idPart = JSON.stringify(entry.id).replaceAll('"', "'")
    const namePart = JSON.stringify(entry.name).replaceAll('"', "'")
    return `  { id: ${idPart}, name: ${namePart}${aliasesPart} },`
  }),
  ']',
  '',
]

writeFileSync(targetPath, lines.join('\n'), 'utf8')
console.log(`Generated ${entries.length} Shiki language metadata entries at ${targetPath}`)
