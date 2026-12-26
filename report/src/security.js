import { isSecurityFinding } from './finding.js'

function securityGraph() {
  const nodes = new Map()
  const nodeFor = (key) => {
    const known = nodes.get(key)
    if (known) return known
    const node = { security: false }
    node.parent = node
    nodes.set(key, node)
    return node
  }
  const root = (node) => {
    let current = node
    while (current.parent !== current) current = current.parent
    while (node.parent !== node) { const next = node.parent; node.parent = current; node = next }
    return current
  }
  const join = (a, b) => {
    a = root(a); b = root(b)
    if (a !== b) { b.parent = a; a.security ||= b.security }
  }
  return { nodeFor, root, join, nodes }
}

// Across each row/link component, before any lens hides tabs. The callbacks look up known links and rows, loading
// nothing; recomputed each call, so a removed link latches nothing.
export function stampSecurityGroups(groups, { source, linkedIds = () => [], knownRows = () => [] } = {}) {
  const { nodeFor, root, join, nodes } = securityGraph()
  const findings = []
  const addRow = (group, known = false) => {
    let first
    for (const f of group) {
      if (!f || typeof f !== 'object') continue
      const node = nodeFor(f.id || f)
      root(node).security ||= known ? f.isSecurity === true : isSecurityFinding(f, f._source ?? f.source ?? source)
      if (first) join(first, node)
      else first = node
      if (!known) findings.push([f, node])
    }
  }
  for (const group of groups) addRow(group)
  const seenRows = new Set()
  // Nodes added on the way are walked too: a known linked row can have siblings with links of their own.
  for (const [id, node] of nodes) {
    if (typeof id !== 'string') continue
    for (const other of linkedIds(id)) join(node, nodeFor(other))
    for (const row of knownRows([id])) {
      if (seenRows.has(row)) continue
      seenRows.add(row)
      addRow(row.members, true)
    }
  }
  let changed = false
  for (const [f, node] of findings) {
    const security = root(node).security
    if (f.isSecurity !== security) { f.isSecurity = security; changed = true }
  }
  return changed
}
