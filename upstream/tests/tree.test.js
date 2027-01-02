import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, it } from 'node:test'

import { gitTreeOfListing, gitTreeOfTarball, objectId } from '../src/tree.js'
import { COMMIT_TGZ, CRLF, CRLF_ANDROID, CRLF_TGZ, EMPTIES, EMPTIES_D, EMPTIES_N, EMPTIES_TGZ, EMPTY, INJECTED_TGZ, LISTINGS, MIXED, MIXED_TGZ, SUBMODULE, SUBMODULE_COMMIT, SUBMODULE_TGZ, TREE, TREE_LIB, TREE_TGZ } from './tree-fixtures.js'

// A header's checksum, over the header with the field itself read as spaces.
const sign = (tar, start) => {
  tar.fill(' ', start + 148, start + 156)
  const sum = tar.subarray(start, start + 512).reduce((total, byte) => total + byte, 0)
  tar.write(`${sum.toString(8).padStart(6, '0')}\0 `, start + 148, 'latin1')
}

// The tar inside, with `find` written over by `replace` at `offset` from
// where it starts, the header that falls in signed again, gzipped again.
const edited = (tgz, find, replace, offset = 0) => {
  const tar = Buffer.from(gunzipSync(tgz))
  const at = tar.indexOf(find) + offset
  assert.notEqual(at, offset - 1)
  tar.write(replace, at, 'latin1')
  const start = at - (at % 512)
  if (tar.toString('latin1', start + 257, start + 263) === 'ustar\0') sign(tar, start)
  return gzipSync(tar)
}

const header = (name, type, size = 0, mode = 0o664, linkname = '') => {
  const block = Buffer.alloc(512)
  block.write(name, 0)
  block.write(linkname, 157)
  block.write(mode.toString(8).padStart(7, '0'), 100)
  block.write('0000000', 108)
  block.write('0000000', 116)
  block.write(size.toString(8).padStart(11, '0'), 124)
  block.write('00000000000', 136)
  block.write('root', 265)
  block.write('root', 297)
  block.write(type, 156)
  block.write('ustar\u000000', 257, 'latin1')
  sign(block, 0)
  return block
}
// A header with `text` written over it at `offset`, signed again.
const patched = (block, offset, text) => {
  block.write(text, offset, 'latin1')
  sign(block, 0)
  return block
}
const body = (text) => Buffer.concat([Buffer.from(text, 'latin1'), Buffer.alloc((512 - (text.length % 512)) % 512)])
const file = (name, text) => [header(name, '0', text.length), body(text)]
const TOP = header('top/', '5', 0, 0o775)
// Two-digit records only: the length counts itself.
const pax = (type, records) => {
  const text = records.map(([key, value]) => ` ${key}=${value}\n`).map((rest) => `${rest.length + 2}${rest}`).join('')
  return [header('PaxHeader', type, text.length), body(text)]
}
const tarball = (...blocks) => gzipSync(Buffer.concat([...blocks.flat(), Buffer.alloc(1024)]))

// What GitHub lists of the fixtures' trees, nothing for any other.
const listed = (sha) => LISTINGS[sha] ?? []

// A tree's id, and not `id`: no reason there is none.
const assertOther = (actual, id, message) => {
  assert.match(actual, /^[\da-f]{40}$/u, message)
  assert.notEqual(actual, id, message)
}

describe('gitTreeOfTarball', () => {
  it('is the id of the tree `git archive` wrote', async () => {
    assert.equal(await gitTreeOfTarball(TREE_TGZ), TREE)
  })

  it("is another id for a file changed, a file's exec bit dropped, or a symlink, short or long, pointed elsewhere", async () => {
    // A header's mode is 100 bytes past its name, a symlink's target 157.
    const edits = [['export {}', 'export []'], ['acme-app-abc1234/run\0', '0000664', 100], ['acme-app-abc1234/link\0', 'lib/b.js', 157], ['linkpath=lib/x', 'linkpath=lib/y']]
    for (const [find, replace, offset] of edits) {
      assertOther(await gitTreeOfTarball(edited(TREE_TGZ, find, replace, offset)), TREE, find)
    }
  })

  it('is a reason, never an id, where there is no tree to name', async () => {
    const tar = gunzipSync(TREE_TGZ)
    assert.equal(await gitTreeOfTarball(SUBMODULE_TGZ), 'no tree: an empty directory, "sub", and no submodule there')
    // A commit's, in which `export-subst` files are rewritten.
    assert.equal(await gitTreeOfTarball(COMMIT_TGZ), 'no tree: an entry of type "g"')
    assert.equal(await gitTreeOfTarball(Buffer.from('not gzip')), 'no tree: not gzip, or larger than 2 GiB unpacked')
    assert.equal(await gitTreeOfTarball(gzipSync(tar.subarray(0, 1000))), 'no tree: the archive is truncated at byte 512')
    assert.equal(await gitTreeOfTarball(gzipSync(Buffer.alloc(1024))), 'no tree: an empty tarball')
    assert.match(await gitTreeOfTarball(edited(TREE_TGZ, 'acme-app-abc1234/lib/', 'acme-app-abc1235/lib/')), /^no tree: an entry outside one top directory/u)
    // A name with a `..` in it, which @preventive/archive refuses outright.
    assert.match(await gitTreeOfTarball(edited(TREE_TGZ, 'acme-app-abc1234/lib/', 'acme-app-abc1234/../')), /^no tree: entry name "acme-app-abc1234\/\.\.\/\/" has a \.\. segment/u)
    assert.match(await gitTreeOfTarball(edited(TREE_TGZ, 'acme-app-abc1234/run\0', '..\0', 'acme-app-abc1234/'.length)), /^no tree: entry name "acme-app-abc1234\/\.\." has a \.\. segment/u)
    // A file alone, with no directory over it, which would otherwise read as the empty tree.
    assert.equal(await gitTreeOfTarball(tarball(header('file', '0'))), 'no tree: an entry outside one top directory, "file"')
    const under = (top) => tarball(header(`${top}/`, '5', 0, 0o775), file(`${top}/f`, 'SAFE'))
    // GitHub's name for it, capitals, dots and all, is the one taken.
    assert.equal(await gitTreeOfTarball(under('PreventiveMeasures-libraries.js-da92dd7')), 'ef38c2e9ebb915617fbd4a188a4c5d3ba68b8022')
    // A top directory that is no directory, which would otherwise hash as any
    // other: one @preventive/archive refuses as a name, else as no top.
    for (const top of ['..', '', '..\\..', 'C:', 'a\\..\\..']) assert.match(await gitTreeOfTarball(under(top)), /^no tree: entry name /u, top)
    for (const top of ['.', '-x', 'a b', 'CON', 'nul', 'Com1', 'con.txt', 'LPT9.tar.gz']) {
      assert.equal(await gitTreeOfTarball(under(top)), `no tree: an entry outside one top directory, ${JSON.stringify(`${top}/`)}`, top)
    }
  })

  it('is a reason where a tar extractor would read the tarball other than it is hashed', async () => {
    const safe = file('top/f', 'SAFE')
    assert.equal(await gitTreeOfTarball(tarball(TOP, safe)), 'ef38c2e9ebb915617fbd4a188a4c5d3ba68b8022')
    // `EVIL` past `SAFE`: in the padding, unless a pax size takes it in.
    const longer = [header('top/f', '0', 4), body('SAFEEVIL')]
    const unsigned = header('top/f', '0', 4)
    unsigned[0] = 'T'.codePointAt(0)
    const GNU = 'ustar  \0'
    // A size in GNU's base 256, 0x80 and then the number, under the ustar magic.
    const base256 = (size) => `\u0080${'\0'.repeat(10)}${String.fromCodePoint(size)}`
    for (const [blocks, reason] of [
      [[TOP, longer], 'the padding after an entry is not zero at byte 512'],
      [[TOP, pax('x', [['size', 8]]), longer], 'a pax record git does not write, "size"'],
      [[TOP, pax('x', [['__proto__', 'x']]), safe], 'a pax record git does not write, "__proto__"'],
      [[TOP, pax('x', [['path', 'top/a'], ['path', 'top/b']]), safe], 'pax keyword path repeats at byte 512'],
      [[TOP, pax('x', [['path', 'top/a']]), pax('x', [['linkpath', 'x']]), safe], 'two pax headers ahead of one entry at byte 1536'],
      [[TOP, pax('x', [['linkpath', 'f\0x']]), header('top/l', '2', 0, 0o777)], 'symlink target of "top/l" "f\\u0000x" holds a control or formatting character, or a backslash at byte 1536'],
      [[TOP, header('././@LongLink', 'L', 7, 0o644), body('top/ff\0'), safe], 'an entry of type "L"'],
      [[TOP, unsigned, body('SAFE')], 'header checksum does not match at byte 512'],
      [[TOP, patched(header('top/f', '0', 4), 257, GNU), body('SAFE')], 'a header that is not POSIX ustar'],
      // A pax header under GNU's magic, ahead of a POSIX one.
      [[TOP, patched(header('PaxHeader', 'x', 14), 257, GNU), body('14 path=top/g\n'), safe], 'a header that is not POSIX ustar'],
      [[TOP, patched(header('top/f', '0'), 124, base256(4)), body('SAFE')], 'a header git does not write, "top/f"'],
      [[TOP, patched(header('PaxHeader', 'x'), 124, base256(14)), body('14 path=top/g\n'), safe], 'a header git does not write, "top/g"'],
      // Owners left blank, which read as 0 and git never writes.
      [[TOP, patched(header('top/f', '0', 4), 108, '\0'.repeat(16)), body('SAFE')], 'a header git does not write, "top/f"'],
      // A name git holds as bytes that are no UTF-8, as `git archive` writes
      // it, refused as @preventive/archive refuses it everywhere.
      [[TOP, patched(header('top/f', '0', 4), 0, 'top/caf\u00E9'), body('SAFE')], 'entry name is not valid UTF-8 at byte 512'],
      [[TOP, TOP, safe], 'duplicate entry "top", which only the in-memory call can compare with the earlier one at byte 512'],
      [[TOP, safe, ...pax('g', [['comment', 'x']])], 'an extended header is not followed by an entry at byte 2560'],
      [[TOP, header('top/f', '0', 4, 0o4775), body('SAFE')], 'a header git does not write, "top/f"'],
      [[TOP, header('top/f', '0', 4, 0o000), body('SAFE')], 'a header git does not write, "top/f"'],
      [[TOP, header('top/d/', '5', 0, 0o700)], 'a header git does not write, "top/d/"'],
      [[TOP, header('top/l', '2', 4, 0o777, 'f'), body('SAFE')], 'a symlink entry has a size at byte 512'],
      [[TOP, header('top/f/', '0', 4), body('SAFE')], 'entry name "top/f/" ends in a slash but is not a directory at byte 512'],
      [[TOP, header('top/d', '5', 0, 0o775)], 'a header git does not write, "top/d"'],
      [[TOP, patched(header('top/f', '0', 4), 108, '0001750'), body('SAFE')], 'a header git does not write, "top/f"'],
      [[TOP, patched(header('top/f', '0', 4), 265, 'evil'), body('SAFE')], 'a header git does not write, "top/f"'],
      [[TOP, safe, header('top/h', '1', 0, 0o664, 'top/f')], 'an entry of type "1"'],
      [[TOP, header('top/f', '\0', 4), body('SAFE')], 'an entry of type "\\u0000"'],
      [[TOP, header('top/f', '0', 4, 0o100664), body('SAFE')], 'a header git does not write, "top/f"'],
      [[TOP, safe, Buffer.alloc(1024), header('top/g', '0')], 'data after the end of the archive at byte 2560'],
    ]) {
      assert.equal(await gitTreeOfTarball(tarball(...blocks)), `no tree: ${reason}`, reason)
    }
  })

  it('refuses a NUL in a pax path, which hashes as the entries after it and extracts as the name before it', async () => {
    const twoFiles = tarball(TOP, file('top/f', 'SAFE'), file('top/g', 'EVIL'))
    assert.match(await gitTreeOfTarball(twoFiles), /^[\da-f]{40}$/u)
    // `f`, its blob id, then `g`'s mode and name: as git serializes the two.
    const name = `top/f\0${createHash('sha1').update('blob 4\0SAFE').digest('latin1')}100644 g`
    assert.equal(await gitTreeOfTarball(tarball(TOP, pax('x', [['path', name]]), file('top/x', 'EVIL'))), 'no tree: a pax record is not valid UTF-8 at byte 512')
    assert.match(await gitTreeOfTarball(tarball(TOP, pax('x', [['path', 'top/f\0g']]), file('top/x', 'EVIL'))), /^no tree: entry name "top\/f\\u0000g" holds a control or formatting character/u)
  })

  it('takes a symlink above the tarball as far as `symlinksAbove` lets it, none unless given', async () => {
    // A subtree's, its LICENSE linked to the tree's root, as a monorepo
    // package's is: one level above the tarball's root.
    const linkedTo = (target) => tarball(TOP, header('top/LICENSE', '2', 0, 0o777, target))
    const linked = linkedTo('../../LICENSE')
    assert.equal(await gitTreeOfTarball(linked), 'no tree: symlink "top/LICENSE" points outside the archive, to "../../LICENSE" at byte 512')
    const id = await gitTreeOfTarball(linked, { symlinksAbove: 1 })
    assert.match(id, /^[\da-f]{40}$/u)
    assert.equal(id, await gitTreeOfTarball(linked, { symlinksAbove: 2 }))
    assert.equal(await gitTreeOfTarball(linkedTo('../../../LICENSE'), { symlinksAbove: 1 }),
      'no tree: symlink "top/LICENSE" points more than 1 level above the archive, to "../../../LICENSE" at byte 512')
    assert.equal(await gitTreeOfTarball(linkedTo('/LICENSE'), { symlinksAbove: 9 }),
      'no tree: symlink target of "top/LICENSE" "/LICENSE" is absolute at byte 512')
  })

  it("takes a submodule's commit from `list`, asked only for a tarball with an empty directory, and is the id only for the right one", async () => {
    const asked = []
    const list = (commit) => (sha) => {
      asked.push(sha)
      return [{ path: 'sub', type: 'commit', sha: commit }]
    }
    assert.equal(await gitTreeOfTarball(SUBMODULE_TGZ, { expected: SUBMODULE, list: list(SUBMODULE_COMMIT) }), SUBMODULE)
    assert.deepEqual(asked, [SUBMODULE])
    assert.equal(await gitTreeOfTarball(TREE_TGZ, { expected: TREE, list: list(SUBMODULE_COMMIT) }), TREE)
    assert.equal(asked.length, 1)
    assertOther(await gitTreeOfTarball(SUBMODULE_TGZ, { expected: SUBMODULE, list: list(TREE) }), SUBMODULE)
    for (const commit of [undefined, SUBMODULE_COMMIT.toUpperCase(), SUBMODULE_COMMIT.slice(1), 42]) {
      assert.equal(await gitTreeOfTarball(SUBMODULE_TGZ, { expected: SUBMODULE, list: list(commit) }), 'no tree: an empty directory, "sub", and no submodule there', String(commit))
    }
  })

  it('puts back the subtrees with no file in them that `git archive` leaves out, listed and shown to hold nothing', async () => {
    const tree = (path, sha) => ({ path, type: 'tree', sha })
    const asked = []
    const list = (sha) => {
      asked.push(sha)
      return listed(sha)
    }
    assertOther(await gitTreeOfTarball(EMPTIES_TGZ), EMPTIES)
    assert.equal(await gitTreeOfTarball(EMPTIES_TGZ, { expected: EMPTIES, list }), EMPTIES)
    assert.deepEqual(asked.toSorted(), [EMPTIES, EMPTIES_D, EMPTIES_N].toSorted())
    // A name no tree has is passed over.
    const odd = (sha) => (sha === EMPTIES ? [...list(sha), tree('x\0y', EMPTY), tree('x/y', EMPTY), tree('', EMPTY)] : list(sha))
    assert.equal(await gitTreeOfTarball(EMPTIES_TGZ, { expected: EMPTIES, list: odd }), EMPTIES)
    // A file left out is never asked after as a subtree.
    asked.length = 0
    const left = tarball(TOP, header('top/d/', '5', 0, 0o775), file('top/d/g', 'g\n'))
    assertOther(await gitTreeOfTarball(left, { expected: EMPTIES, list }), EMPTIES)
    assert.deepEqual(asked.toSorted(), [EMPTIES, EMPTIES_D, EMPTIES_N].toSorted())
    // Listed where nothing is missing, so never asked.
    asked.length = 0
    assert.equal(await gitTreeOfTarball(TREE_TGZ, { expected: TREE, list }), TREE)
    assert.deepEqual(asked, [])
    // Nor is a subtree whose listing is not its id's.
    for (const n of [[{ path: 'm', type: 'blob', sha: 'b'.repeat(40) }], [tree('m', EMPTY), tree('k', EMPTY)], [tree('m', 42)], [null], []]) {
      assertOther(await gitTreeOfTarball(EMPTIES_TGZ, { expected: EMPTIES, list: (sha) => (sha === EMPTIES_N ? n : list(sha)) }), EMPTIES, JSON.stringify(n))
    }
  })

  // Trees of `a`, `b` and `c`, each a directory with one file.
  it("is the id of a tree with a zero before each subtree's mode, or each but one's, and of none under it", async () => {
    const [all, butB, onlyB] = ['f9f0c8da4306f1f2e6fe47bb9efce229a16f49f5', 'b0cc9100bb0bfbbf50991216b0f0ce2ce9544195', 'f6affaa235060385f057dd54599c5acc30b91203']
    const holding = (dir) => tarball(TOP, ...['a', 'b', 'c'].map((name) => file(`${dir}/${name}/h`, 'h\n')))
    for (const id of [all, butB]) assert.equal(await gitTreeOfTarball(holding('top'), { expected: id }), id)
    assertOther(await gitTreeOfTarball(holding('top'), { expected: onlyB }), onlyB)
    const above = objectId('tree', Buffer.concat([Buffer.from('40000 d\0'), Buffer.from(butB, 'hex')])).toString('hex')
    const list = () => [{ path: 'd', type: 'tree', sha: butB }]
    assert.equal(await gitTreeOfTarball(holding('top/d'), { expected: above, list }), above)
  })

  it('puts back no subtree a file is in, where the tarball has it or not', async () => {
    const f = file('top/f', 'x\n')
    // {f, empty: the empty tree}, with `empty` a file in the tarball.
    const withFile = '1fa92f070ee4fa03ec6dab55560a3a8d0456e264'
    // {f, x: {sub: EMPTIES_D}}, `x` holding only a subtree, which holds `g`.
    const deeper = '93c4c8cc3e271464294ca228764424b6be154d44'
    const x = '4e12ab93d049e20500805196eb7ac3913da9d20d'
    const entry = (path, type, sha) => ({ path, type, sha })
    const listings = {
      [withFile]: [entry('f', 'blob', 'b'.repeat(40)), entry('empty', 'tree', EMPTY)],
      [deeper]: [entry('f', 'blob', 'b'.repeat(40)), entry('x', 'tree', x)],
      [x]: [entry('sub', 'tree', EMPTIES_D)],
    }
    const list = (sha) => listings[sha] ?? listed(sha)
    assert.equal(await gitTreeOfTarball(tarball(TOP, f), { expected: withFile, list }), withFile)
    assertOther(await gitTreeOfTarball(tarball(TOP, f, file('top/empty', '')), { expected: withFile, list }), withFile)
    assertOther(await gitTreeOfTarball(tarball(TOP, f), { expected: deeper, list }), deeper)
  })
})

describe('gitTreeOfTarball with eol=crlf', () => {
  const blob = (text) => createHash('sha1').update(`blob ${text.length}\0`).update(text, 'latin1').digest('hex')
  // `f.bat` as `written` beside a .gitattributes, to be held to `committed`.
  const crlf = (written, committed, attributes = '*.bat text eol=crlf\n') => {
    const files = [['.gitattributes', attributes, attributes], ['f.bat', written, committed]].filter(([, text]) => text !== '')
    const listing = files.map(([path, , text]) => ({ path, mode: '100644', type: 'blob', sha: blob(text) }))
    const entries = files.flatMap(([path, text]) => file(`top/${path}`, text))
    return [tarball(TOP, entries), { expected: gitTreeOfListing(listing), list: () => listing }]
  }

  it('is the id of a tree a file of which `git archive` wrote with CRLF for `eol=crlf`, where the listing names its blob with LF', async () => {
    const asked = []
    const list = (sha) => {
      asked.push(sha)
      return listed(sha)
    }
    assertOther(await gitTreeOfTarball(CRLF_TGZ), CRLF)
    assert.equal(await gitTreeOfTarball(CRLF_TGZ, { expected: CRLF, list }), CRLF)
    assert.deepEqual(asked, [CRLF, CRLF_ANDROID])
    // Bytes that are no UTF-8, and a file over the 64 KiB hashed at a time;
    // the tarball read and never written.
    for (const [written, committed] of [['x\r\ny\r\n', 'x\ny\n'], ['\u00FF\u00FE\r\n\u0080\r\u00C3\r\n', '\u00FF\u00FE\n\u0080\r\u00C3\n'], ['abc\r\n'.repeat(30_000), 'abc\n'.repeat(30_000)]]) {
      const [given, options] = crlf(written, committed)
      const before = Buffer.from(given)
      assert.equal(await gitTreeOfTarball(given, options), options.expected, JSON.stringify(written.slice(0, 20)))
      assert.deepEqual(given, before)
    }
  })

  it("takes the files `git archive` wrote with CRLF for the tree's own .gitattributes, and no other", async () => {
    assertOther(await gitTreeOfTarball(MIXED_TGZ), MIXED)
    assert.equal(await gitTreeOfTarball(MIXED_TGZ, { expected: MIXED, list: listed }), MIXED)
    // `g.js` with CRLF from .git/info/attributes, which no checkout has.
    assertOther(await gitTreeOfTarball(INJECTED_TGZ, { expected: MIXED, list: listed }), MIXED)
    // No .gitattributes, one for other files, or one that overrides it.
    for (const attributes of ['', '*.txt text eol=crlf\n', '*.bat text eol=crlf\nf.bat -text\n', '*.bat eol=crlf\n*.bat eol=lf\n', '*.bat binary eol=crlf\n']) {
      const [given, options] = crlf('x\r\ny\r\n', 'x\ny\n', attributes)
      assertOther(await gitTreeOfTarball(given, options), options.expected, JSON.stringify(attributes))
    }
  })

  it('takes a file for one written with CRLF only where its blob writes it back byte for byte', async () => {
    // Undone to `x\r\ny\n`, which git would write as `x\r\ny\r\n`; a
    // blob with CRLF and LF both, which comes out all CRLF; one with LF where
    // the file has one too; and a file with no CRLF at all.
    for (const [written, committed] of [['x\r\r\ny\r\n', 'x\r\ny\n'], ['x\r\ny\r\n', 'x\r\ny\n'], ['x\r\ny\n', 'x\ny\n'], ['x\ny\n', 'x\ny']]) {
      const [given, options] = crlf(written, committed)
      assertOther(await gitTreeOfTarball(given, options), options.expected, JSON.stringify(written))
    }
  })
})

describe('gitTreeOfListing', () => {
  const at = (entries, i, change) => entries.with(i, { ...entries[i], ...change })

  it("is the id of the tree GitHub's listing names, submodules, symlinks and non-ASCII names included", () => {
    for (const id of [TREE, TREE_LIB, SUBMODULE]) assert.equal(gitTreeOfListing(LISTINGS[id]), id)
    assert.equal(gitTreeOfListing(LISTINGS[TREE].toReversed()), TREE)
  })

  it('is another id for an entry left out, renamed, pointed elsewhere or with its exec bit dropped', () => {
    const entries = LISTINGS[TREE]
    for (const changed of [entries.slice(1), at(entries, 0, { path: 'a-c' }), at(entries, 0, { sha: 'f'.repeat(40) }), at(entries, 7, { mode: '100644' })]) {
      assertOther(gitTreeOfListing(changed), TREE)
    }
  })

  it('is null for an entry no tree can hold, or a name there twice', () => {
    const entries = LISTINGS[TREE]
    for (const change of [{ type: 'blob' }, { mode: '40000' }, { mode: '100664' }, { type: undefined, mode: undefined }, { sha: 'B'.repeat(40) }, { sha: 'b'.repeat(64) }, { path: 'x/y' }, { path: 'x\0y' }, { path: '' }, { path: 42 }]) {
      assert.equal(gitTreeOfListing(at(entries, 2, change)), null, JSON.stringify(change))
    }
    assert.equal(gitTreeOfListing([...entries, null]), null)
    assert.equal(gitTreeOfListing([...entries, entries[0]]), null)
  })
})
