import { at, quote } from '../error.js'
import { checkerOf, primitives, text } from '../shape.js'

function kind(node) {
  if (node === undefined) return 'nothing'
  if (node.kind === 'seq') return 'a sequence'
  if (node.kind === 'map') return 'a mapping'
  return node.type === 'string' ? `the string ${quote(node.value)}` : `the ${node.type} ${String(node.value)}`
}

export const { refuse } = primitives(kind)

export function scalarOf(node, type, where) {
  if (node?.kind !== 'scalar' || node.type !== type) throw refuse(`a ${type}`, node, where)
  return node.value
}

export const textOf = (node, where) => text(scalarOf(node, 'string', where), where)

export const checker = checkerOf(textOf)

export function itemsOf(node, where) {
  if (node === undefined) return []
  if (node.kind !== 'seq') throw refuse('a sequence', node, where)
  return node.items.map((item, index) => [item, `${where}[${index}]`])
}

export function entriesOf(node, where) {
  if (node === undefined) return []
  if (node.kind !== 'map') throw refuse('a mapping', node, where)
  return node.entries.map(({ key, value }) => [key, value, at(where, key.type === 'symbol' ? `:${key.value}` : String(key.value))])
}
