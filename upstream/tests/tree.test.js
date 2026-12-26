import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, it } from 'node:test'

import { gitTreeOfListing, gitTreeOfTarball, objectId } from '../src/tree.js'
import { COMMIT_TGZ, CRLF, CRLF_ANDROID, CRLF_TGZ, EMPTIES, EMPTIES_D, EMPTIES_N, EMPTIES_TGZ, INJECTED_TGZ, LISTINGS, MIXED, MIXED_TGZ, PADDED, PADDED_LIB, PADDED_TGZ, SUBMODULE, SUBMODULE_COMMIT, SUBMODULE_TGZ, TREE, TREE_LIB, TREE_TGZ } from './tree-fixtures.js'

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
const body = (text) => Buffer.concat([Buffer.from(text, 'latin1'), Buffer.alloc((512 - (text.length % 512)) % 512)])
// Two-digit records only: the length counts itself.
const pax = (type, records) => {
  const text = records.map(([key, value]) => ` ${key}=${value}\n`).map((rest) => `${rest.length + 2}${rest}`).join('')
  return [header('PaxHeader', type, text.length), body(text)]
}
const tarball = (...blocks) => gzipSync(Buffer.concat([...blocks.flat(), Buffer.alloc(1024)]))

describe('gitTreeOfTarball', () => {
  it('is the id of the tree `git archive` wrote', async () => {
    assert.equal(await gitTreeOfTarball(TREE_TGZ), TREE)
  })

  it("is another id for a file changed, a file's exec bit dropped, or a symlink, short or long, pointed elsewhere", async () => {
    // A header's mode is 100 bytes past its name, a symlink's target 157.
    const edits = [['export {}', 'export []'], ['acme-app-abc1234/run\0', '0000664', 100], ['acme-app-abc1234/link\0', 'lib/b.js', 157], ['linkpath=lib/x', 'linkpath=lib/y']]
    for (const [find, replace, offset] of edits) {
      const id = await gitTreeOfTarball(edited(TREE_TGZ, find, replace, offset))
      assert.match(id, /^[\da-f]{40}$/u, find)
      assert.notEqual(id, TREE, find)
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
    // GitHub's name for it, capitals, dots and all, is the one taken.
    const named = (top) => tarball(header(`${top}/`, '5', 0, 0o775), header(`${top}/f`, '0', 4), body('SAFE'))
    assert.equal(await gitTreeOfTarball(named('PreventiveMeasures-libraries.js-da92dd7')), await gitTreeOfTarball(named('top')))
    // A top directory that is no directory, which would otherwise hash as any
    // other: one @preventive/archive refuses as a name, else as no top.
    const tops = (top) => tarball(header(`${top}/`, '5', 0, 0o775), header(`${top}/f`, '0', 4), body('SAFE'))
    for (const top of ['..', '', '..\\..', 'C:', 'a\\..\\..']) assert.match(await gitTreeOfTarball(tops(top)), /^no tree: entry name /u, top)
    for (const top of ['.', '-x', 'a b', 'CON', 'nul', 'Com1', 'con.txt', 'LPT9.tar.gz']) {
      assert.equal(await gitTreeOfTarball(tops(top)), `no tree: an entry outside one top directory, ${JSON.stringify(`${top}/`)}`, top)
    }
  })

  it('is a reason where a tar extractor would read the tarball other than it is hashed', async () => {
    const top = header('top/', '5', 0, 0o775)
    const file = [header('top/f', '0', 4), body('SAFE')]
    assert.equal(await gitTreeOfTarball(tarball(top, file)), 'ef38c2e9ebb915617fbd4a188a4c5d3ba68b8022')
    // `EVIL` past `SAFE`: in the padding, unless a pax size takes it in.
    const longer = [header('top/f', '0', 4), body('SAFEEVIL')]
    const tampered = header('top/f', '0', 4)
    tampered[0] = 'T'.codePointAt(0)
    const gnu = header('top/f', '0', 4)
    gnu.write('ustar  \0', 257, 'latin1')
    sign(gnu, 0)
    // A pax header under GNU's magic, ahead of a POSIX one.
    const gnuPax = header('PaxHeader', 'x', 14)
    gnuPax.write('ustar  \0', 257, 'latin1')
    sign(gnuPax, 0)
    // A size in GNU's base 256, 0x80 and then the number, under the ustar magic.
    const base256 = (block, size) => {
      block.fill(0, 124, 136)
      block[124] = 0x80
      block[135] = size
      sign(block, 0)
      return block
    }
    // A name git holds as bytes that are no UTF-8, as `git archive` writes
    // it, refused as @preventive/archive refuses it everywhere.
    const latin1Named = header('top/f', '0', 4)
    latin1Named.write('top/caf\u00E9', 0, 'latin1')
    sign(latin1Named, 0)
    // Owners left blank, which read as 0 and git never writes.
    const blankOwners = header('top/f', '0', 4)
    blankOwners.fill(0, 108, 124)
    sign(blankOwners, 0)
    const owned = header('top/f', '0', 4)
    owned.write('0001750', 108)
    sign(owned, 0)
    const named = header('top/f', '0', 4)
    named.write('evil', 265)
    sign(named, 0)
    for (const [blocks, reason] of [
      [[top, longer], 'the padding after an entry is not zero at byte 512'],
      [[top, pax('x', [['size', 8]]), longer], 'a pax record git does not write, "size"'],
      [[top, pax('x', [['__proto__', 'x']]), file], 'a pax record git does not write, "__proto__"'],
      [[top, pax('x', [['path', 'top/a'], ['path', 'top/b']]), file], 'pax keyword path repeats at byte 512'],
      [[top, pax('x', [['path', 'top/a']]), pax('x', [['linkpath', 'x']]), file], 'two pax headers ahead of one entry at byte 1536'],
      [[top, pax('x', [['linkpath', 'f\0x']]), header('top/l', '2', 0, 0o777)], 'symlink target of "top/l" "f\\u0000x" holds a control or formatting character, or a backslash at byte 1536'],
      [[top, header('././@LongLink', 'L', 7, 0o644), body('top/ff\0'), file], 'an entry of type "L"'],
      [[top, tampered, body('SAFE')], 'header checksum does not match at byte 512'],
      [[top, gnu, body('SAFE')], 'a header that is not POSIX ustar'],
      [[top, gnuPax, body('14 path=top/g\n'), file], 'a header that is not POSIX ustar'],
      [[top, base256(header('top/f', '0'), 4), body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, base256(header('PaxHeader', 'x'), 14), body('14 path=top/g\n'), file], 'a header git does not write, "top/g"'],
      [[top, blankOwners, body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, latin1Named, body('SAFE')], 'entry name is not valid UTF-8 at byte 512'],
      [[top, top, file], 'duplicate entry "top", which only the in-memory call can compare with the earlier one at byte 512'],
      [[top, file, ...pax('g', [['comment', 'x']])], 'an extended header is not followed by an entry at byte 2560'],
      [[top, header('top/f', '0', 4, 0o4775), body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, header('top/f', '0', 4, 0o000), body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, header('top/d/', '5', 0, 0o700)], 'a header git does not write, "top/d/"'],
      [[top, header('top/l', '2', 4, 0o777, 'f'), body('SAFE')], 'a symlink entry has a size at byte 512'],
      [[top, header('top/f/', '0', 4), body('SAFE')], 'entry name "top/f/" ends in a slash but is not a directory at byte 512'],
      [[top, header('top/d', '5', 0, 0o775)], 'a header git does not write, "top/d"'],
      [[top, owned, body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, named, body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, file, header('top/h', '1', 0, 0o664, 'top/f')], 'an entry of type "1"'],
      [[top, header('top/f', '\0', 4), body('SAFE')], 'an entry of type "\\u0000"'],
      [[top, header('top/f', '0', 4, 0o100664), body('SAFE')], 'a header git does not write, "top/f"'],
      [[top, file, Buffer.alloc(1024), header('top/g', '0')], 'data after the end of the archive at byte 2560'],
    ]) {
      assert.equal(await gitTreeOfTarball(tarball(...blocks)), `no tree: ${reason}`, reason)
    }
  })

  it('refuses a NUL in a pax path, which hashes as the entries after it and extracts as the name before it', async () => {
    const top = header('top/', '5', 0, 0o775)
    const twoFiles = tarball(top, header('top/f', '0', 4), body('SAFE'), header('top/g', '0', 4), body('EVIL'))
    assert.match(await gitTreeOfTarball(twoFiles), /^[\da-f]{40}$/u)
    // `f`, its blob id, then `g`'s mode and name: as git serializes the two.
    const name = `top/f\0${createHash('sha1').update('blob 4\0SAFE').digest('latin1')}100644 g`
    assert.equal(await gitTreeOfTarball(tarball(top, pax('x', [['path', name]]), header('top/x', '0', 4), body('EVIL'))), 'no tree: a pax record is not valid UTF-8 at byte 512')
    assert.match(await gitTreeOfTarball(tarball(top, pax('x', [['path', 'top/f\0g']]), header('top/x', '0', 4), body('EVIL'))), /^no tree: entry name "top\/f\\u0000g" holds a control or formatting character/u)
  })

  it('takes a symlink above the tarball as far as `symlinksAbove` lets it, none unless given', async () => {
    // A subtree's, its LICENSE linked to the tree's root, as a monorepo
    // package's is: one level above the tarball's root.
    const top = header('top/', '5', 0, 0o775)
    const linked = tarball(top, header('top/LICENSE', '2', 0, 0o777, '../../LICENSE'))
    assert.equal(await gitTreeOfTarball(linked), 'no tree: symlink "top/LICENSE" points outside the archive, to "../../LICENSE" at byte 512')
    const id = await gitTreeOfTarball(linked, { symlinksAbove: 1 })
    assert.match(id, /^[\da-f]{40}$/u)
    assert.equal(id, await gitTreeOfTarball(linked, { symlinksAbove: 2 }))
    assert.equal(await gitTreeOfTarball(tarball(top, header('top/LICENSE', '2', 0, 0o777, '../../../LICENSE')), { symlinksAbove: 1 }),
      'no tree: symlink "top/LICENSE" points more than 1 level above the archive, to "../../../LICENSE" at byte 512')
    assert.equal(await gitTreeOfTarball(tarball(top, header('top/LICENSE', '2', 0, 0o777, '/LICENSE')), { symlinksAbove: 9 }),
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
    const other = await gitTreeOfTarball(SUBMODULE_TGZ, { expected: SUBMODULE, list: list(TREE) })
    assert.match(other, /^[\da-f]{40}$/u)
    assert.notEqual(other, SUBMODULE)
    for (const commit of [undefined, SUBMODULE_COMMIT.toUpperCase(), SUBMODULE_COMMIT.slice(1), 42]) {
      assert.equal(await gitTreeOfTarball(SUBMODULE_TGZ, { expected: SUBMODULE, list: list(commit) }), 'no tree: an empty directory, "sub", and no submodule there', String(commit))
    }
  })

  it('puts back the subtrees with no file in them that `git archive` leaves out, listed and shown to hold nothing', async () => {
    const EMPTY = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
    const tree = (path, sha) => ({ path, type: 'tree', sha })
    const listings = {
      [EMPTIES]: [{ path: 'd', type: 'tree', sha: EMPTIES_D }, tree('empty', EMPTY), { path: 'f', type: 'blob', sha: 'b'.repeat(40) }, tree('n', EMPTIES_N)],
      [EMPTIES_D]: [tree('e', EMPTY), { path: 'g', type: 'blob', sha: 'c'.repeat(40) }],
      [EMPTIES_N]: [tree('m', EMPTY)],
    }
    const asked = []
    const list = (sha) => {
      asked.push(sha)
      return listings[sha] ?? []
    }
    assert.notEqual(await gitTreeOfTarball(EMPTIES_TGZ), EMPTIES)
    assert.equal(await gitTreeOfTarball(EMPTIES_TGZ, { expected: EMPTIES, list }), EMPTIES)
    assert.deepEqual(asked.toSorted(), [EMPTIES, EMPTIES_D, EMPTIES_N].toSorted())
    // A name no tree has is passed over.
    const odd = (sha) => (sha === EMPTIES ? [...list(sha), tree('x\0y', EMPTY), tree('x/y', EMPTY), tree('', EMPTY)] : list(sha))
    assert.equal(await gitTreeOfTarball(EMPTIES_TGZ, { expected: EMPTIES, list: odd }), EMPTIES)
    // A file left out is never asked after as a subtree.
    asked.length = 0
    const left = tarball(header('top/', '5', 0, 0o775), header('top/d/', '5', 0, 0o775), header('top/d/g', '0', 2), body('g\n'))
    assert.notEqual(await gitTreeOfTarball(left, { expected: EMPTIES, list }), EMPTIES)
    assert.deepEqual(asked.toSorted(), [EMPTIES, EMPTIES_D, EMPTIES_N].toSorted())
    // Listed where nothing is missing, so never asked.
    asked.length = 0
    assert.equal(await gitTreeOfTarball(TREE_TGZ, { expected: TREE, list }), TREE)
    assert.deepEqual(asked, [])
    // Nor is a subtree whose listing is not its id's.
    for (const n of [[{ path: 'm', type: 'blob', sha: 'b'.repeat(40) }], [tree('m', EMPTY), tree('k', EMPTY)], [tree('m', 42)], [null], []]) {
      const id = await gitTreeOfTarball(EMPTIES_TGZ, { expected: EMPTIES, list: (sha) => (sha === EMPTIES_N ? n : list(sha)) })
      assert.match(id, /^[\da-f]{40}$/u)
      assert.notEqual(id, EMPTIES)
    }
  })

  it("is the id expected of a tree with a zero before its subtrees' modes, or with one under it, listed only then", async () => {
    const asked = []
    const list = (sha) => {
      asked.push(sha)
      return LISTINGS[sha]
    }
    const lib = [header('top/', '5', 0, 0o775), header('top/g', '0', 2), body('g\n'), header('top/sub/', '5', 0, 0o775), header('top/sub/h', '0', 2)]
    assert.equal(await gitTreeOfTarball(tarball(...lib, body('h\n')), { expected: PADDED_LIB, list }), PADDED_LIB)
    assert.deepEqual(asked, [])
    assert.equal(await gitTreeOfTarball(PADDED_TGZ, { expected: PADDED, list }), PADDED)
    assert.deepEqual(asked, [PADDED])
    assert.notEqual(await gitTreeOfTarball(PADDED_TGZ), PADDED)
    for (const [given, expected] of [[tarball(...lib, body('H\n')), PADDED_LIB], [edited(PADDED_TGZ, 'h\n\0', 'H'), PADDED], [edited(PADDED_TGZ, 'g\n\0', 'G'), PADDED]]) {
      const id = await gitTreeOfTarball(given, { expected, list })
      assert.match(id, /^[\da-f]{40}$/u)
      assert.notEqual(id, expected)
    }
  })

  // `a`, `b` and `c`, each a directory with one file, in trees `git hash-object --literally` wrote.
  it("is the id expected of a tree with a zero before each subtree's mode but one's, and of no other mix", async () => {
    const three = tarball(header('top/', '5', 0, 0o775), ...['a', 'b', 'c'].flatMap((name) => [header(`top/${name}/`, '5', 0, 0o775), header(`top/${name}/h`, '0', 2), body('h\n')]))
    const [butB, onlyB] = ['b0cc9100bb0bfbbf50991216b0f0ce2ce9544195', 'f6affaa235060385f057dd54599c5acc30b91203']
    assert.equal(await gitTreeOfTarball(three, { expected: butB }), butB)
    assert.notEqual(await gitTreeOfTarball(three, { expected: onlyB }), onlyB)
  })

  it('puts back no subtree a file is in, where the tarball has it or not', async () => {
    const EMPTY = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
    const top = header('top/', '5', 0, 0o775)
    const f = [header('top/f', '0', 2), body('x\n')]
    // {f, empty: the empty tree}, with `empty` a file in the tarball.
    const withFile = '1fa92f070ee4fa03ec6dab55560a3a8d0456e264'
    const files = { [withFile]: [{ path: 'f', type: 'blob', sha: 'b'.repeat(40) }, { path: 'empty', type: 'tree', sha: EMPTY }] }
    assert.equal(await gitTreeOfTarball(tarball(top, f), { expected: withFile, list: (sha) => files[sha] }), withFile)
    assert.notEqual(await gitTreeOfTarball(tarball(top, f, header('top/empty', '0')), { expected: withFile, list: (sha) => files[sha] }), withFile)
    // {f, x: {sub: EMPTIES_D}}, `x` holding only a subtree, which holds `g`.
    const deeper = '93c4c8cc3e271464294ca228764424b6be154d44'
    const x = '4e12ab93d049e20500805196eb7ac3913da9d20d'
    const listings = {
      [deeper]: [{ path: 'f', type: 'blob', sha: 'b'.repeat(40) }, { path: 'x', type: 'tree', sha: x }],
      [x]: [{ path: 'sub', type: 'tree', sha: EMPTIES_D }],
      [EMPTIES_D]: [{ path: 'e', type: 'tree', sha: EMPTY }, { path: 'g', type: 'blob', sha: 'c'.repeat(40) }],
    }
    assert.notEqual(await gitTreeOfTarball(tarball(top, f), { expected: deeper, list: (sha) => listings[sha] ?? [] }), deeper)
  })
})

describe('gitTreeOfTarball with eol=crlf', () => {
  const blob = (text) => createHash('sha1').update(`blob ${text.length}\0`).update(text, 'latin1').digest('hex')
  // `f.bat` as `written` beside a .gitattributes, to be held to `committed`.
  const crlf = (written, committed, attributes = '*.bat text eol=crlf\n') => {
    const files = [['.gitattributes', attributes, attributes], ['f.bat', written, committed]].filter(([, text]) => text !== '')
    const listing = files.map(([path, , text]) => ({ path, mode: '100644', type: 'blob', sha: blob(text) }))
    const entries = files.flatMap(([path, text]) => [header(`top/${path}`, '0', text.length), body(text)])
    return [tarball(header('top/', '5', 0, 0o775), ...entries), { expected: gitTreeOfListing(listing), list: () => listing }]
  }
  const listed = (sha) => LISTINGS[sha] ?? []

  it('is the id of a tree a file of which `git archive` wrote with CRLF for `eol=crlf`, where the listing names its blob with LF', async () => {
    const asked = []
    const list = (sha) => {
      asked.push(sha)
      return listed(sha)
    }
    assert.notEqual(await gitTreeOfTarball(CRLF_TGZ), CRLF)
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
    assert.notEqual(await gitTreeOfTarball(MIXED_TGZ), MIXED)
    assert.equal(await gitTreeOfTarball(MIXED_TGZ, { expected: MIXED, list: listed }), MIXED)
    // `g.js` with CRLF from .git/info/attributes, which no checkout has.
    assert.notEqual(await gitTreeOfTarball(INJECTED_TGZ, { expected: MIXED, list: listed }), MIXED)
    // No .gitattributes, one for other files, or one that overrides it.
    for (const attributes of ['', '*.txt text eol=crlf\n', '*.bat text eol=crlf\nf.bat -text\n', '*.bat eol=crlf\n*.bat eol=lf\n', '*.bat binary eol=crlf\n']) {
      const [given, options] = crlf('x\r\ny\r\n', 'x\ny\n', attributes)
      assert.notEqual(await gitTreeOfTarball(given, options), options.expected, JSON.stringify(attributes))
    }
  })

  it('takes a file for one written with CRLF only where its blob writes it back byte for byte', async () => {
    // Undone to `x\r\ny\n`, which git would write as `x\r\ny\r\n`; a
    // blob with CRLF and LF both, which comes out all CRLF; one with LF where
    // the file has one too; and a file with no CRLF at all.
    for (const [written, committed] of [['x\r\r\ny\r\n', 'x\r\ny\n'], ['x\r\ny\r\n', 'x\r\ny\n'], ['x\r\ny\n', 'x\ny\n'], ['x\ny\n', 'x\ny']]) {
      const [given, options] = crlf(written, committed)
      const id = await gitTreeOfTarball(given, options)
      assert.match(id, /^[\da-f]{40}$/u, JSON.stringify(written))
      assert.notEqual(id, options.expected, JSON.stringify(written))
    }
  })
})

describe('gitTreeOfListing', () => {
  const at = (entries, i, change) => entries.with(i, { ...entries[i], ...change })

  it("is the id of the tree GitHub's listing names, submodules, symlinks and non-ASCII names included", () => {
    for (const id of [TREE, TREE_LIB, SUBMODULE]) assert.equal(gitTreeOfListing(LISTINGS[id]), id)
    assert.equal(gitTreeOfListing(LISTINGS[TREE].toReversed()), TREE)
  })

  // handlebars.js at f0bb7b57, its TODO.markdown edited on GitHub in 2010, whose tree has both its subtrees as `040000`.
  it("is the id expected of a tree with a zero before its subtrees' modes", () => {
    const id = '64241add6b4e3d69a30a20dc2642e7ce3d0ae959'
    const entries = [
      { path: 'TODO.markdown', mode: '100644', type: 'blob', sha: 'b62ee6e865cf75cea68103275c56cbae9d8a879a' },
      { path: 'lib', mode: '040000', type: 'tree', sha: 'e737af4f82040cf8a9f4bb769ef2f2f4a8f34f44' },
      { path: 'test', mode: '040000', type: 'tree', sha: 'a5d51f99ec153c0e5db66207c3be4fd0dbcddc20' },
    ]
    assert.equal(gitTreeOfListing(entries, id), id)
    for (const changed of [entries.slice(1), at(entries, 1, { sha: 'f'.repeat(40) }), at(entries, 0, { mode: '100755' })]) assert.notEqual(gitTreeOfListing(changed, id), id)
  })

  // socket.io at 607fe389, a file in `lib` edited on GitHub in 2010, whose tree has `lib` alone as `40000`.
  it("is the id expected of a tree with a zero before each subtree's mode but one's", () => {
    const id = '9ea048a7424ff0a4fabf2019279dfe3067eb9a23'
    const entries = [
      { path: '.gitmodules', mode: '100644', type: 'blob', sha: 'c81449776c654d0eb8a3b8463dcc6f513b8b46f3' },
      { path: 'Makefile', mode: '100644', type: 'blob', sha: '34a0062508b7d706d7b6e2e8ff34bf33169468ea' },
      { path: 'README.md', mode: '100644', type: 'blob', sha: '9377a7a111e7bccd3ecc3ec1201c6ba740d541ab' },
      { path: 'example', mode: '040000', type: 'tree', sha: '3f3a147eca5b99198eb7768ec6622f5ba9609cf3' },
      { path: 'index.js', mode: '100644', type: 'blob', sha: '2f44485f984cdf26e9869531d487dfede93bf146' },
      { path: 'lib', mode: '040000', type: 'tree', sha: '71ce5141a35976ae384fbb55884e09e1f97bdea5' },
      { path: 'support', mode: '040000', type: 'tree', sha: 'd28305be264ed09de29313a13c34446e1f7e872f' },
      { path: 'tests', mode: '040000', type: 'tree', sha: 'c7e17150d3aaf87198bb0d02bd25566bf1fee9f8' },
    ]
    assert.equal(gitTreeOfListing(entries, id), id)
    for (const changed of [entries.slice(1), at(entries, 5, { sha: 'f'.repeat(40) }), at(entries, 6, { path: 'supporu' })]) assert.notEqual(gitTreeOfListing(changed, id), id)
    // Not looked for where it would take a hash of the whole for each of many subtrees.
    const many = Array.from({ length: 300 }, (_, i) => ({ path: String(1000 + i), mode: '040000', type: 'tree', sha: 'a'.repeat(40) }))
    const spelled = (list) => objectId('tree', Buffer.concat(list.flatMap(({ path, sha }, i) => [Buffer.from(`${i === 1 ? '' : '0'}40000 ${path}\0`), Buffer.from(sha, 'hex')]))).toString('hex')
    assert.equal(gitTreeOfListing(many.slice(0, 200), spelled(many.slice(0, 200))), spelled(many.slice(0, 200)))
    assert.notEqual(gitTreeOfListing(many, spelled(many)), spelled(many))
  })

  it('is another id for an entry left out, renamed, pointed elsewhere or with its exec bit dropped', () => {
    const entries = LISTINGS[TREE]
    for (const changed of [entries.slice(1), at(entries, 0, { path: 'a-c' }), at(entries, 0, { sha: 'f'.repeat(40) }), at(entries, 7, { mode: '100644' })]) {
      const id = gitTreeOfListing(changed)
      assert.match(id, /^[\da-f]{40}$/u)
      assert.notEqual(id, TREE)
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
