import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { CompressionError, decompress } from '@preventive/archive/compression.js'
import { ArchiveError, unpackStream } from '@preventive/archive/tar.js'

import { isSha1, matches } from './args.js'
import { withAttributes, writtenWithCrlf } from './attributes.js'

const MAX_UNPACKED_BYTES = 2 ** 31
// Past @preventive/archive's checks, only what git writes: anything else (a pax `size`, a mode 0000) would be
// extracted as it is not hashed. POSIX ustar, as under GNU's magic a reader that knows none takes its bytes for a
// name's prefix; octal numbers; no extended header but an entry's pax one; modes as a 002 or 022 umask leaves.
const PAX_KEYS = new Set(['path', 'linkpath'])
const MODES = { 0: [0o664, 0o644, 0o775, 0o755], 2: [0o777], 5: [0o775, 0o755] }
// The extended headers git does not write, by the type a tar names them by.
const FLAGS = { global: 'g', longname: 'L', longlink: 'K' }
// The top directory is not hashed, so it is held to GitHub's name for it,
// owner-repo-id: another, `..\..`, `C:` or a Windows device such as
// `con.txt`, could take an extractor elsewhere.
const isTop = matches(/^(?!(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))[\da-z][\w.-]*$/iu)

export const objectId = (type, content) => createHash('sha1').update(`${type} ${content.length}\0`).update(content).digest()

// Git keeps no empty directory: in a tarball, one is a submodule.
function emptyDirs(dir, prefix = '') {
  return [...dir].flatMap(([name, entry]) => {
    if (!(entry instanceof Map)) return []
    const path = `${prefix}${name}`
    return entry.size === 0 ? [[dir, name, path]] : emptyDirs(entry, `${path}/`)
  })
}

// Git sorts a subtree as if its name ended in `/`.
function entriesOf(dir) {
  return [...dir].map(([name, entry]) => {
    const own = entry instanceof Map ? { mode: '40000', name, id: treeId(entry) } : { ...entry, name }
    return [own.mode === '40000' ? `${name}/` : name, own]
  }).sort(([a], [b]) => (a < b ? -1 : Number(a > b))).map(([, own]) => own)
}

const idOf = (entries) => objectId('tree', Buffer.concat(entries.flatMap(({ mode, name, id }) => [Buffer.from(`${mode} ${name}\0`, 'latin1'), id])))
const treeId = (dir) => idOf(entriesOf(dir))

// Past it, the subtrees times the entries of a tree, one subtree spelled unlike the others is not looked for: each is
// tried with a hash of the whole tree.
const MAX_TRIED = 2 ** 16

// Git writes a subtree's mode `40000`, and reads `040000` too. A file edited on GitHub from 2008 to 2010 left its tree
// with `040000` for every subtree, or for every one but the one the file is in. No other mix is looked for.
function isTree(dir, id) {
  const entries = entriesOf(dir)
  const isIts = (spelled) => idOf(spelled).toString('hex') === id
  if (isIts(entries)) return true
  const padded = entries.map((entry) => (entry.mode === '40000' ? { ...entry, mode: '040000' } : entry))
  if (isIts(padded)) return true
  const subtrees = [...entries.keys()].filter((i) => entries[i].mode === '40000')
  return subtrees.length * entries.length <= MAX_TRIED && subtrees.some((i) => isIts(padded.with(i, entries[i])))
}

const EMPTY_TREE = objectId('tree', Buffer.alloc(0)).toString('hex')
const isName = matches(/^[^\0/]+$/u)
const isEntry = (entry) => isName(entry?.path) && isSha1(entry.sha)
// Names are kept as latin1 strings of their UTF-8, a char per byte, so they
// sort and hash as the bytes git has.
const nameOf = (path) => Buffer.from(path).toString('latin1')
const subtree = (sha) => ({ mode: '40000', id: Buffer.from(sha, 'hex') })

// A subtree with nothing in it but subtrees like it, down to the empty
// tree: its listing, read as subtrees alone, hashes to its id.
async function holdsNothing(sha, listed) {
  if (sha === EMPTY_TREE) return true
  const entries = await listed(sha)
  if (!isTree(new Map(entries.map((entry) => [entry.name, subtree(entry.sha)])), sha)) return false
  for (const entry of entries) if (!await holdsNothing(entry.sha, listed)) return false
  return true
}

const CHUNK = 64 * 1024

// The id of the blob `eol=crlf` writes out as these bytes, each LF's CR taken out, hashed a chunk at a time. Null
// where no blob writes them so: an LF with no CR before it, a CR before that CR, or no LF at all; most files are
// passed over at their first LF.
function crlfBlobId(written) {
  const first = written.indexOf(0x0a)
  if (first < 1 || written[first - 1] !== 0x0d) return null
  let lfs = 0
  for (let i = first; i < written.length; i++) {
    if (written[i] !== 0x0a) continue
    if (written[i - 1] !== 0x0d || written[i - 2] === 0x0d) return null
    lfs++
  }
  const hash = createHash('sha1').update(`blob ${written.length - lfs}\0`)
  const chunk = Buffer.allocUnsafe(CHUNK)
  let at = 0
  for (let i = 0; i < written.length; i++) {
    if (written[i] === 0x0d && written[i + 1] === 0x0a) continue
    chunk[at++] = written[i]
    if (at === CHUNK) {
      hash.update(chunk)
      at = 0
    }
  }
  return hash.update(chunk.subarray(0, at)).digest()
}

// Where a directory's id is not the one listed, what `git archive` wrote otherwise: a subtree with no file in it,
// which it leaves out, put back once its listings show it holds nothing; and a file it wrote with CRLF for
// `eol=crlf`, hashed as the blob listed where that blob writes those bytes and .gitattributes say so. Whether it is
// the tree of that id then.
async function mend(dir, sha, listed, base = '', above = []) {
  const own = dir.get('.gitattributes')
  const attributes = withAttributes(above, base, own && (own.body ?? null))
  for (const entry of await listed(sha)) {
    const here = dir.get(entry.name)
    if (entry.type === 'tree') {
      const same = here instanceof Map
        ? isTree(here, entry.sha) || await mend(here, entry.sha, listed, `${base}${entry.name}/`, attributes)
        : here === undefined && await holdsNothing(entry.sha, listed)
      if (same) dir.set(entry.name, subtree(entry.sha))
    } else if (entry.type === 'blob' && here?.body && here.id.toString('hex') !== entry.sha
      && crlfBlobId(here.body)?.toString('hex') === entry.sha && writtenWithCrlf(attributes, `${base}${entry.name}`, here.body)) {
      dir.set(entry.name, { ...here, id: Buffer.from(entry.sha, 'hex') })
    }
  }
  return isTree(dir, sha)
}

function take(root, { storedName, storedLinkname, typeflag, storedMode, uid, gid, uname, gname, data, pax, extended, magic, octal }, top) {
  const path = nameOf(storedName)
  const flag = extended.find(({ kind }) => kind !== 'pax')
  if (flag !== undefined) return `no tree: an entry of type ${JSON.stringify(FLAGS[flag.kind])}`
  if (magic !== 'ustar' || extended.some((header) => header.magic !== 'ustar')) return 'no tree: a header that is not POSIX ustar'
  const other = [...pax.keys()].find((key) => !PAX_KEYS.has(key))
  if (other !== undefined) return `no tree: a pax record git does not write, ${JSON.stringify(other)}`
  if (!Object.hasOwn(MODES, typeflag)) return `no tree: an entry of type ${JSON.stringify(typeflag)}`
  const asGitWrites = MODES[typeflag].includes(storedMode) && path.endsWith('/') === (typeflag === '5')
    && uid === 0 && gid === 0 && uname === 'root' && gname === 'root'
    && octal && extended.every((header) => header.octal)
  if (!asGitWrites) return `no tree: a header git does not write, ${JSON.stringify(path)}`
  const [first, ...parts] = path.replace(/\/$/u, '').split('/')
  const name = typeflag === '5' ? null : parts.pop()
  if (!isTop(first) || first !== top || name === undefined || [...parts, name].some((part) => ['', '.', '..'].includes(part))) return `no tree: an entry outside one top directory, ${JSON.stringify(path)}`
  let dir = root
  for (const part of parts) {
    if (!dir.has(part)) dir.set(part, new Map())
    dir = dir.get(part)
    if (!(dir instanceof Map)) return `no tree: a file where a directory is, ${JSON.stringify(path)}`
  }
  if (name === null) return
  if (dir.has(name)) return `no tree: ${JSON.stringify(path)} twice`
  dir.set(name, typeflag === '0' ? { mode: storedMode & 0o100 ? '100755' : '100644', id: objectId('blob', data), body: data } : { mode: '120000', id: objectId('blob', Buffer.from(storedLinkname)) })
}

// The id of the git tree a gzipped tarball holds as `git archive` writes one, else a reason. What it can't show
// (a submodule's commit, then mend's) comes from `list`, a tree's listing by id as GitHub's trees API answers it,
// walked from `expected`.
export async function gitTreeOfTarball(gzipped, { expected, list, symlinksAbove = 0 } = {}) {
  let tar
  try {
    tar = await decompress(gzipped, 'gzip', { limit: MAX_UNPACKED_BYTES })
  } catch (error) {
    if (error instanceof CompressionError) return 'no tree: not gzip, or larger than 2 GiB unpacked'
    throw error
  }
  const root = new Map()
  let top
  // An entry at a time, each taken into the tree as it is read, its data a
  // view of the tar: a header that repeats an earlier one, which git never
  // writes, is refused where it stands, so no run of them is held.
  try {
    for await (const entry of unpackStream([tar], { symlinksAbove })) {
      const reason = take(root, entry, top ??= nameOf(entry.storedName).split('/')[0])
      if (reason !== undefined) return reason
    }
  } catch (error) {
    if (error instanceof ArchiveError) return `no tree: ${error.message}`
    throw error
  }
  if (top === undefined) return 'no tree: an empty tarball'
  const listed = async (sha) => (list && isSha1(sha) ? await list(sha) : [])
    .filter(isEntry)
    .map((entry) => ({ ...entry, name: nameOf(entry.path) }))
  for (const [dir, name, path] of emptyDirs(root)) {
    let sha = expected
    const parts = path.split('/')
    for (const [i, part] of parts.entries()) {
      const type = i === parts.length - 1 ? 'commit' : 'tree'
      sha = (await listed(sha)).find((entry) => entry.type === type && entry.name === part)?.sha
    }
    if (!isSha1(sha)) return `no tree: an empty directory, ${JSON.stringify(path)}, and no submodule there`
    dir.set(name, { mode: '160000', id: Buffer.from(sha, 'hex') })
  }
  return isTree(root, expected) || await mend(root, expected, listed) ? expected : treeId(root).toString('hex')
}

// GitHub lists a subtree's mode as `040000`, which git writes `40000`.
const LISTED = new Set(['100644 blob', '100755 blob', '120000 blob', '040000 tree', '160000 commit'])

// The id of the tree a listing such as GitHub's names, its entries { path, mode, type, sha }: `expected` where they
// are that tree's.
export function gitTreeOfListing(entries, expected) {
  if (!entries.every((entry) => isEntry(entry) && LISTED.has(`${entry.mode} ${entry.type}`))) return null
  const dir = new Map(entries.map(({ path, mode, sha }) => [nameOf(path), { mode: mode.replace(/^0/u, ''), id: Buffer.from(sha, 'hex') }]))
  if (dir.size !== entries.length) return null
  return isTree(dir, expected) ? expected : treeId(dir).toString('hex')
}
