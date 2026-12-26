// What a script may write otherwise and mean alike, as its syntax tree is compared.

// `!0` and `!1`, as a minifier writes `true` and `false`: the literal each reads as, which nothing binds
// otherwise, so that either reads alike wherever it is; in a script without types alone, as TypeScript
// types `!0` as `boolean` and `true` as `true`, and refuses `!0 as const`.
export const BOOLEANS = new Map([['0', true], ['1', false]])
const BOOLEAN_LITERALS = new Map([...BOOLEANS].map(([raw, value]) => [raw, { type: 'Literal', value }]))
export const booleanRaw = (node) => (node?.type === 'UnaryExpression' && node.operator === '!' && node.argument?.type === 'Literal'
  && typeof node.argument.value === 'number' && BOOLEANS.has(node.argument.raw) ? node.argument.raw : null)
// As a minifier may write a string (`\`div\``). A double-quoted string needs no escape of a backtick, a `$` or a
// `'`; one over more lines stays a template, as a string would escape its line breaks.
const plainTemplate = (node) => node?.type === 'TemplateLiteral' && node.expressions.length === 0 && typeof node.quasis[0]?.value.cooked === 'string'
  && !/[\n\r\u{2028}\u{2029}]/u.test(node.quasis[0].value.raw)
export function templateString(node) {
  if (!plainTemplate(node)) return null
  const { raw } = node.quasis[0].value
  return `"${raw.replaceAll(/\\([^])|"/gu, (match, escaped) => (escaped === undefined ? '\\"' : '`$\''.includes(escaped) ? escaped : match))}"`
}
// What a tagged template's text, which its tag reads as written, or a statement, which as a string may be a
// directive (`"use strict"`), is held as: no template there is read as a string.
export const heldIn = (node) => (node.type === 'TaggedTemplateExpression' ? node.quasi : node.type === 'ExpressionStatement' ? node.expression : null)
export function literal(node, reads, held) {
  const raw = reads.booleans ? booleanRaw(node) : null
  if (raw !== null) return BOOLEAN_LITERALS.get(raw)
  return reads.templates && !held && plainTemplate(node) ? { type: 'Literal', value: node.quasis[0].value.cooked } : node
}

// A union or intersection of one type, led by its `|` or `&`, is that type.
export function aloneType(node) {
  let type = node
  while ((type?.type === 'TSUnionType' || type?.type === 'TSIntersectionType') && type.types.length === 1) [type] = type.types
  return type
}
