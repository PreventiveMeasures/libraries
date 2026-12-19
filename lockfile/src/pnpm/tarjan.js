// Tarjan's strongly connected components of `0..count`, as pnpm's
// next_format/tarjan.rs: each after every component it has an edge to.

export function components(count, neighbors) {
  const index = new Int32Array(count).fill(-1)
  const low = new Int32Array(count)
  const stack = []
  const found = { components: [], componentOf: new Int32Array(count).fill(-1) }
  let next = 0
  const frames = []
  const enter = (node) => {
    index[node] = low[node] = next++
    stack.push(node)
    frames.push({ node, edges: neighbors(node), position: 0 })
  }
  const leave = () => {
    const { node } = frames.pop()
    if (frames.length > 0) {
      const parent = frames.at(-1).node
      low[parent] = Math.min(low[parent], low[node])
    }
    if (low[node] !== index[node]) return
    const component = []
    for (;;) {
      const member = stack.pop()
      found.componentOf[member] = found.components.length
      component.push(member)
      if (member === node) break
    }
    found.components.push(component)
  }
  for (let root = 0; root < count; root++) {
    if (index[root] !== -1) continue
    enter(root)
    while (frames.length > 0) {
      const frame = frames.at(-1)
      if (frame.position === frame.edges.length) {
        leave()
        continue
      }
      const to = frame.edges[frame.position++]
      if (index[to] === -1) enter(to)
      else if (found.componentOf[to] === -1) low[frame.node] = Math.min(low[frame.node], index[to])
    }
  }
  return found
}
