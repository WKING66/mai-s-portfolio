import { createRequire } from 'node:module'
import projectConfig from '../../mai-portfolio-frontend/eslint.config.mjs'

const require = createRequire(new URL('../../mai-portfolio-frontend/package.json', import.meta.url))
const { builtinRules } = require('eslint/use-at-your-own-risk')
const complexity = builtinRules.get('complexity')
const waiver = /^\s*pr-gate: allow-complexity(?:\s|$)/

// ESLint's public diagnostic spans only the declaration. Reuse the same rule to
// collect body spans and all same-name occurrences, including scores below 9.
const bodyLocations = {
  meta: { schema: [] },
  create(context) {
    const waivers = new Set(context.sourceCode.getAllComments()
      .filter(comment => comment.type === 'Line' && waiver.test(comment.value))
      .map(comment => comment.loc.start.line))

    return complexity.create(Object.create(context, {
      options: { value: [0] },
      report: {
        value({ node, loc, data }) {
          const body = node.body?.loc ?? node.loc
          context.report({
            node,
            loc,
            message: JSON.stringify({
              first: body.start.line,
              last: body.end.line,
              name: data.name,
              score: data.complexity,
              waived: waivers.has(node.loc.start.line) || waivers.has(loc.start.line),
            }),
          })
        },
      },
    }))
  },
}

export default [
  ...await projectConfig,
  {
    plugins: { 'pre-pr': { rules: { 'body-locations': bodyLocations } } },
    rules: { 'pre-pr/body-locations': 'warn' },
  },
]
