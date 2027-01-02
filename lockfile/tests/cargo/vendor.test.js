import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LockfileError, parseCargoChecksum, parseCargoLock, readCargoVendor } from '../../cargo.js'
import { refusal } from '../helpers.js'

// A lockfile with two versions of one package from crates.io, a git package
// and a path one, and a vendor directory as `cargo vendor` writes it for
// them; then one change at a time, each of which is refused.

const SUM = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const COMMIT = 'c'.repeat(40)
const CRATES = 'registry+https://github.com/rust-lang/crates.io-index'
const GIT = `git+https://github.com/x/log#${COMMIT}`

const lock = parseCargoLock(`version = 4

[[package]]
name = "app"
version = "0.1.0"
dependencies = ["log", "rand 0.7.3", "rand 0.8.5"]

[[package]]
name = "log"
version = "0.4.0"
source = "${GIT}"

[[package]]
name = "rand"
version = "0.7.3"
source = "${CRATES}"
checksum = "${SUM}"

[[package]]
name = "rand"
version = "0.8.5"
source = "${CRATES}"
checksum = "${OTHER}"
`)

const manifest = (name, version) => `[package]\nname = "${name}"\nversion = "${version}"\n`
const checksum = (pkg, files) => JSON.stringify({ files: files ?? { 'Cargo.toml': SUM }, package: pkg })

// Named against cargo vendor's habit: the older version under the bare name.
const VENDOR = {
  rand: { manifest: manifest('rand', '0.7.3'), checksum: checksum(SUM) },
  'rand-0.8.5': { manifest: manifest('rand', '0.8.5'), checksum: checksum(OTHER, { 'src/lib.rs': OTHER }) },
  log: { manifest: manifest('log', '0.4.0'), checksum: checksum(null) },
  unused: { manifest: manifest('unused', '1.0.0'), checksum: checksum(SUM) },
}
// VENDOR with another manifest or other checksums in the git package's
// directory.
const withLog = (change) => ({ ...VENDOR, log: { ...VENDOR.log, ...change } })

describe('readCargoVendor', () => {
  it('finds each package by the name and version inside, not the directory\'s name', () => {
    const vendored = readCargoVendor(lock, VENDOR)
    assert.deepEqual(Object.keys(vendored), [`log 0.4.0 (${GIT})`, `rand 0.7.3 (${CRATES})`, `rand 0.8.5 (${CRATES})`])
    assert.equal(vendored[`rand 0.7.3 (${CRATES})`].directory, 'rand')
    assert.equal(vendored[`rand 0.8.5 (${CRATES})`].directory, 'rand-0.8.5')
    assert.deepEqual({ ...vendored[`rand 0.8.5 (${CRATES})`].files }, { 'src/lib.rs': OTHER })
  })

  it('takes the $comment cargo 1.9x writes', () => {
    const vendor = withLog({ checksum: JSON.stringify({ $comment: 'not a security mechanism', files: {}, package: null }) })
    assert.equal(readCargoVendor(lock, vendor)[`log 0.4.0 (${GIT})`].directory, 'log')
  })

  it('takes a manifest with no version as 0.0.0', () => {
    const zero = parseCargoLock(`version = 4\n[[package]]\nname = "a"\nversion = "0.1.0"\ndependencies = ["z"]\n[[package]]\nname = "z"\nversion = "0.0.0"\nsource = "${CRATES}"\nchecksum = "${SUM}"\n`)
    assert.equal(readCargoVendor(zero, { z: { manifest: '[package]\nname = "z"\n', checksum: checksum(SUM) } })[`z 0.0.0 (${CRATES})`].directory, 'z')
  })

  it('trims the version of a manifest, as cargo does', () => {
    assert.equal(readCargoVendor(lock, withLog({ manifest: manifest('log', ' 0.4.0 ') }))[`log 0.4.0 (${GIT})`].directory, 'log')
  })

  it('throws a TypeError for an entry that is not two texts', () => {
    assert.throws(() => readCargoVendor(lock, { ...VENDOR, rand: { manifest: VENDOR.rand.manifest } }), TypeError)
  })

  const refused = [
    ['one version in two directories', { ...VENDOR, 'rand-0.7.3': VENDOR.rand }, '"rand" holds "rand 0.7.3" too, and cargo would read either', 'rand-0.7.3'],
    ['a package missing', { rand: VENDOR.rand, 'rand-0.8.5': VENDOR['rand-0.8.5'] }, 'no directory holds "log 0.4.0"', `log 0.4.0 (${GIT})`],
    ['a checksum not the lockfile\'s', { ...VENDOR, rand: { ...VENDOR.rand, checksum: checksum(OTHER) } }, `"rand" holds it with checksum ${OTHER}, where the lockfile has ${SUM}`, `rand 0.7.3 (${CRATES})`],
    ['a checksum on a git package', withLog({ checksum: checksum(SUM) }), `"log" holds it with checksum ${SUM}, where the lockfile has none`, `log 0.4.0 (${GIT})`],
    ['a directory starting with .', { ...VENDOR, '.git': VENDOR.log }, '".git" is not a directory a directory source reads', '.git'],
    ['a manifest that inherits', withLog({ manifest: '[package]\nname = "log"\nversion.workspace = true\n' }), 'a vendored package inherits nothing from a workspace', 'log["Cargo.toml"].package.version'],
  ]
  for (const [title, vendor, message, where] of refused) {
    it(`refuses ${title}`, () => assert.throws(() => readCargoVendor(lock, vendor), refusal(message, where)))
  }

  const refusedChecksums = [
    ['a key given twice', `{"package":"${SUM}","files":{},"package":null}`, 'a key is given twice'],
    ['a file given twice', `{"package":null,"files":{"a":"${SUM}","a":"${SUM}"}}`, 'a key is given twice'],
    ['a key it does not know', JSON.stringify({ files: {}, package: null, signed: true }), 'expected "files" and "package", and nothing else'],
    ['a path out of the directory', checksum(null, { '../x': SUM }), '"../x" is not a path within the package'],
    ['a path on a drive, out of the directory on Windows', checksum(null, { 'C:x.rs': SUM }), '"C:x.rs" is not a path within the package'],
    ['a file checksum that is not a sha256', checksum(null, { 'a.rs': 'x' }), 'expected a sha256 for "a.rs"'],
  ]
  for (const [title, text, message] of refusedChecksums) {
    it(`refuses ${title}`, () => assert.throws(() => readCargoVendor(lock, withLog({ checksum: text })), refusal(message, 'log[".cargo-checksum.json"]')))
  }

  it('refuses checksums that are not JSON', () => {
    assert.throws(() => readCargoVendor(lock, withLog({ checksum: '{' })), (error) => error instanceof LockfileError && error.message.startsWith('log[".cargo-checksum.json"]: not JSON: '))
  })
})

describe('parseCargoChecksum', () => {
  it('reads a copy\'s checksums as readCargoVendor does', () => {
    const read = parseCargoChecksum(VENDOR['rand-0.8.5'].checksum)
    assert.deepEqual([read.checksum, { ...read.files }], [OTHER, { 'src/lib.rs': OTHER }])
    assert.deepEqual({ ...read.files }, { ...readCargoVendor(lock, VENDOR)[`rand 0.8.5 (${CRATES})`].files })
  })

  it('reads a git checkout\'s as having no checksum of its own', () => {
    assert.equal(parseCargoChecksum(checksum(null)).checksum, undefined)
    assert.equal(parseCargoChecksum(JSON.stringify({ $comment: 'x', files: {}, package: null })).checksum, undefined)
  })

  // V8's regex engine runs out of stack, a RangeError, looping over one.
  it('counts no key within a string of millions of characters', () => {
    assert.equal(parseCargoChecksum(JSON.stringify({ $comment: ':":'.repeat(2 ** 22), files: {}, package: null })).checksum, undefined)
  })

  // JSON.parse would take the second "a.rs", and a check of the file
  // against a sum that is not a string would pass it. An array of one sum is
  // that sum, to a regex.
  const refused = [
    ['a file given twice', `{"package":null,"files":{"a.rs":"${SUM}","a.rs":"${OTHER}"}}`, 'a key is given twice'],
    // Nested deeper than a count that recursed could go.
    ['a file of arrays nested deep', `{"files":{"a":${'['.repeat(100000)}${']'.repeat(100000)}},"package":null}`, 'expected a sha256 for "a"'],
    ['a file checksum that is not a string', checksum(null, { 'a.rs': null }), 'expected a sha256 for "a.rs"'],
    ['a checksum that is not a string, but makes a sha256 as one', checksum([SUM]), 'expected "package" to be a sha256 or null'],
    ['a checksum of another type', checksum(1), 'expected "package" to be a sha256 or null'],
    ['a path out of the directory', checksum(null, { '../a.rs': SUM }), '"../a.rs" is not a path within the package'],
    ['no files', JSON.stringify({ package: null }), 'expected "files" and "package", and nothing else'],
  ]
  for (const [title, text, message] of refused) {
    it(`refuses ${title}`, () => assert.throws(() => parseCargoChecksum(text), refusal(message)))
  }

  it('refuses text that is not JSON', () => {
    assert.throws(() => parseCargoChecksum('{'), (error) => error instanceof LockfileError && error.message.startsWith('not JSON: '))
  })

  it('throws a TypeError for anything but a text', () => {
    assert.throws(() => parseCargoChecksum({ files: {}, package: null }), TypeError)
  })
})
