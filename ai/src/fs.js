import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export { join }
export { rename as move } from 'node:fs/promises'

const isMissing = (err) => err.code === 'ENOENT'

// Pressure, not absence: parallel lookups can exhaust fds or hit a busy volume, where the same read
// would have succeeded a moment later.
const TRANSIENT_READ_ERRORS = new Set(['EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'ETIMEDOUT'])

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

export async function readText(path) {
  return await readFile(path, 'utf8')
}

// Null only for missing or empty; everything else throws, so a caller degrading an unreadable file to
// "absent" still gets to say so.
export async function readTextOrNull(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      // An empty file is a failed write or a failed response.
      return await readText(path) || null
    } catch (err) {
      if (isMissing(err)) return null
      if (TRANSIENT_READ_ERRORS.has(err.code) && attempt < 4) {
        await sleep(10 * 2 ** attempt)
        continue
      }
      throw err
    }
  }
}

export async function readDirOrEmpty(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch {
    return []
  }
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

// Plain writeFile truncates then streams, so a killed process -- or two writers on one key -- can leave
// a torn file that a later run happily LOADS (a truncated `.md` still reads as text). The name is
// random, as worker threads share a pid, and containers sharing the directory can.
export async function writeAtomic(path, data) {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmp, data)
    await rename(tmp, path)
  } catch (err) {
    // On a full disk, a part-written file nothing reads or removes would help keep it full.
    await removeBestEffort(tmp)
    throw err
  }
}

export async function moveIfExists(from, to) {
  try {
    await rename(from, to)
    return true
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}

export async function removeIfExists(path) {
  try {
    await unlink(path)
  } catch (err) {
    if (!isMissing(err)) throw err
  }
}

export async function removeBestEffort(path) {
  await unlink(path).catch(() => {})
}
