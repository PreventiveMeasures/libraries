import { unpadded } from './form.js'

// A comment but for its lines' indentation, which formatting changes.
export const indentless = (text) => text.replaceAll(/\r?\n[ \t]*/gu, '\n').replaceAll(/(?<![ \t])[ \t]+(?=\n)/gu, '')

const FOLDED = new Set(['Declaration.property', 'Atrule.name', 'Dimension.unit', 'PseudoClassSelector.name', 'PseudoElementSelector.name'])
const NUMBERS = new Set(['Number', 'Dimension', 'Percentage'])

// A number as written but for the zeros formatting adds before its point and drops after its last
// digit (`.50` as `0.5`), one digit kept after the point (`1.00` as `1.0`), as `1` is an integer.
const numberForm = (number) => unpadded(number.replace(/^(?<sign>[+-]?)\./u, '$<sign>0.'))
const lower = (text) => text.replaceAll(/[A-Z]+/gu, (upper) => upper.toLowerCase())

const trimmed = (text) => text.replaceAll(/^[\t\n\f\r ]+|(?<![\t\n\f\r ])[\t\n\f\r ]+$/gu, '')

function raw(csstree, value) {
  const { Dimension: dimension, Number: number, Percentage: percentage } = csstree.tokenTypes
  let at = 0, form = ''
  csstree.tokenize(value, (type, start, end) => {
    if (type !== number && type !== percentage && type !== dimension) return
    form += value.slice(at, start) + numberForm(value.slice(start, end))
    at = end
  })
  return trimmed(form + value.slice(at))
}

// A `var()`'s fallback, which css-tree leaves as written, as the value it is, where it can read one: trimmed, as it
// keeps a blank before a sign (`var(--a, - 1px)`).
function readFallbacks(csstree, tree) {
  csstree.walk(tree, { visit: 'Function', enter({ name, children }) {
    if (lower(name) !== 'var' || children.last?.type !== 'Raw') return
    try {
      children.tail.data = csstree.parse(trimmed(children.last.value), { context: 'value', positions: false, parseCustomProperty: false })
    } catch {}
  } })
}

const HEX_COLOR = /^(?:[\dA-F]{3,4}|[\dA-F]{6}|[\dA-F]{8})$/iu

// Matched only where a hash holds a capital, the one case folding changes, as matching is slow.
function colorsOf(csstree, tree) {
  const colors = new Set()
  csstree.walk(tree, { visit: 'Declaration', enter(declaration) {
    if (!csstree.lexer.getProperty(declaration.property)) return
    const hashes = []
    csstree.walk(declaration.value, { visit: 'Hash', enter: (hash) => /[A-Z]/u.test(hash.value) && hashes.push(hash) })
    if (hashes.length === 0) return
    const match = csstree.lexer.matchProperty(declaration.property, declaration.value)
    const calls = (called) => csstree.find(declaration.value, ({ type, name }) => type === 'Function' && called.test(name)) !== null
    // css-tree matches no value holding a var(): a hash there that may be a color is one, but beside an element(), an id.
    const assumed = !match.matched && calls(/^var$/iu) && !calls(/element$/iu)
    for (const hash of hashes) if (assumed ? HEX_COLOR.test(hash.value) : match.matched && match.isType(hash, 'hex-color')) colors.add(hash)
  } })
  return colors
}

function read(csstree, text) {
  const comments = []
  let failed = false
  const tree = csstree.parse(text, { positions: false, parseCustomProperty: false, onComment: (value) => comments.push(indentless(value)), onParseError: () => { failed = true } })
  if (failed) return null
  readFallbacks(csstree, tree)
  const colors = colorsOf(csstree, tree)
  return JSON.stringify([tree, comments], function form(key, value) {
    if (key === 'loc') return undefined
    // A `;` that ends no declaration, which CSS passes over and css-tree keeps.
    if (key === 'children' && this.type === 'Block') return value.filter((child) => child.type !== 'Raw' || child.value !== ';')
    // An attribute's unquoted value is the string it spells, unless it holds an escape: css-tree
    // decodes those in strings alone.
    if (key === 'value' && this.type === 'AttributeSelector' && value?.type === 'Identifier' && !value.name.includes('\\')) return { type: 'String', value: value.name }
    if (typeof value !== 'string') return value
    if (this.type === 'Declaration' && key === 'important') return lower(value) === 'important' || value
    if (FOLDED.has(`${this.type}.${key}`) && !value.startsWith('--')) return lower(value)
    if (key !== 'value') return value
    if (this.type === 'Hash' && colors.has(this)) return lower(value)
    if (NUMBERS.has(this.type)) return numberForm(value)
    return this.type === 'Raw' ? raw(csstree, value) : value
  })
}

// What css-tree throws on is format's to refuse.
export function sameCss(csstree, text, formatted) {
  const before = read(csstree, text)
  return before !== null && before === read(csstree, formatted)
}
