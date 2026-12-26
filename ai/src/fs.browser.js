// Over OPFS, the origin's private storage, in a secure context: absence is a NotFoundError,
// nothing is above the root, and `FileSystemHandle.move()` is not in every engine (see writeAtomic
// and move).

const segments = (path) => String(path).split('/').filter((part) => part && part !== '.')

export function join(...parts) {
  const path = parts.flatMap(segments).join('/')
  return path || '.'
}

const isMissing = (err) => err?.name === 'NotFoundError'

async function dirAt(parts, create) {
  let dir = await navigator.storage.getDirectory()
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create })
  return dir
}

async function placeOf(path, create) {
  const parts = segments(path)
  const name = parts.pop()
  if (!name) throw new TypeError(`Not a file path: ${path}`)
  return { dir: await dirAt(parts, create), name }
}

export async function readText(path) {
  const { dir, name } = await placeOf(path, false)
  return await (await (await dir.getFileHandle(name, { create: false })).getFile()).text()
}

export async function readTextOrNull(path) {
  try {
    return await readText(path) || null
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

export async function readDirOrEmpty(path) {
  try {
    const dir = await dirAt(segments(path), false)
    const out = []
    // As much of node:fs's Dirent as cache-scan.js reads.
    for await (const [name, handle] of dir.entries()) {
      out.push({ name, isFile: () => handle.kind === 'file', isDirectory: () => handle.kind === 'directory' })
    }
    return out
  } catch {
    return []
  }
}

export async function ensureDir(dir) {
  await dirAt(segments(dir), true)
}

async function writeInto(handle, data) {
  const stream = await handle.createWritable()
  await stream.write(data)
  await stream.close()
}

let canMove

// With `move()`, the Node half's temp-then-rename. Without it, `createWritable()` stands in: it stages
// into a swap file and commits at close(), so an abandoned write leaves the previous contents rather
// than a truncated file -- an engine's promise rather than a filesystem's, hence the fallback.
let tmpSeq = 0

export async function writeAtomic(path, data) {
  const { dir, name } = await placeOf(path, true)
  if (canMove === false) {
    await writeInto(await dir.getFileHandle(name, { create: true }), data)
    return
  }
  const unique = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)
  const tmpName = `${name}.${++tmpSeq}-${unique}.tmp`
  const tmp = await dir.getFileHandle(tmpName, { create: true })
  // Best effort, as the Node half does it: out of quota, a leftover would help keep it so.
  const dropTmp = () => dir.removeEntry(tmpName).catch(() => {})
  try {
    await writeInto(tmp, data)
  } catch (err) {
    await dropTmp()
    throw err
  }
  try {
    // A move onto a file another move is replacing is refused, not queued as a rename is, so two
    // writers on one key, in this tab or another, take turns.
    await navigator.locks.request(`@preventive/ai:${join(path)}`, () => tmp.move(name))
    canMove = true
  } catch (err) {
    await dropTmp()
    if (canMove) throw err
    // No move() in this engine.
    canMove = false
    await writeAtomic(path, data)
  }
}

// Without `move()` a file is copied and the original dropped, which is not atomic. A directory has no
// fallback: its one caller is cache.js's migration of a type renamed before any browser cache
// existed, so it cannot fire here.
const canRetitle = (handle) => typeof handle.move === 'function'

export async function move(from, to) {
  const source = segments(from)
  const target = segments(to)
  const name = target.at(-1)
  const dir = await dirAt(target.slice(0, -1), true)
  const sourceDir = await dirAt(source.slice(0, -1), false)

  const handle = await sourceDir.getFileHandle(source.at(-1))
    .catch(async (err) => {
      if (!isMissing(err)) throw err
      const asDir = await dirAt(source, false)
      if (!canRetitle(asDir)) {
        throw new Error(`Cannot move the directory ${from}: this browser has no FileSystemHandle.move()`)
      }
      return asDir
    })

  if (canRetitle(handle)) {
    await handle.move(dir, name)
    return
  }
  await writeInto(await dir.getFileHandle(name, { create: true }), await (await handle.getFile()).text())
  await sourceDir.removeEntry(source.at(-1))
}

export async function moveIfExists(from, to) {
  try {
    await move(from, to)
    return true
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}

export async function removeIfExists(path) {
  try {
    const { dir, name } = await placeOf(path, false)
    await dir.removeEntry(name)
  } catch (err) {
    if (!isMissing(err)) throw err
  }
}

export async function removeBestEffort(path) {
  await removeIfExists(path).catch(() => {})
}
