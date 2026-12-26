import type { ComarkPlugin, MarkdownExitPlugin } from 'comark'

/** 不支持脚注；此类定义显示为普通正文，不能被 CommonMark 链接定义静默消耗。 */
export const blogLiteralDefinitionPlugin: ComarkPlugin = {
  name: 'blog-literal-unsupported-definitions',
  markdownItPlugins: [
    (md: Parameters<MarkdownExitPlugin>[0]) => {
      md.block.ruler.before(
        'reference',
        'literal-caret-definition',
        (state, startLine, _endLine, silent) => {
          if (state.sCount[startLine]! - state.blkIndent >= 4) {
            return false
          }
          const line = state.src.slice(
            state.bMarks[startLine]! + state.tShift[startLine]!,
            state.eMarks[startLine],
          )
          if (!/^\[\^[^\]\n]+\]:/.test(line)) {
            return false
          }
          if (silent) {
            return true
          }
          const opening = state.push('paragraph_open', 'p', 1)
          opening.map = [startLine, startLine + 1]
          const inline = state.push('inline', '', 0)
          inline.content = '\\' + line
          inline.map = opening.map
          inline.children = []
          state.push('paragraph_close', 'p', -1)
          state.line = startLine + 1
          return true
        },
        { alt: ['paragraph', 'reference', 'blockquote'] },
      )
    },
  ],
}
