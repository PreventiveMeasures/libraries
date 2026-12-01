import { settled } from './concurrent.js'
import { quote } from './error.js'
import { mount } from './mount.js'

// `unpackOne` writes the package at a path, as `installed` lists it. One refused is refused again, as
// nothing of it was written.
export function unpacker(byPath, unpackOne) {
  const unpacking = new Map()
  return async function unpack(paths) {
    if (typeof paths === 'string' || typeof paths?.[Symbol.iterator] !== 'function') throw new TypeError('paths must be an iterable of the paths of packages the tree installs')
    const asked = [...paths]
    for (const path of asked) {
      if (typeof path !== 'string' || !byPath.has(path)) throw new TypeError(`${quote(String(path))} is not the path of a package the tree installs`)
    }
    for (const path of asked) if (!unpacking.has(path)) unpacking.set(path, unpackOne(byPath.get(path)))
    return await settled(asked.map((path) => unpacking.get(path)))
  }
}

// `tree` holds one package's files at its place alone, whose directory in `vfs` is there and empty; a
// refusal, two names that are one on macOS among them, writes none of it.
export const writeInto = (vfs, tree, folded) => mount(tree, vfs, folded, () => {})
