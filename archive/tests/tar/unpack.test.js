import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ArchiveError, pack, unpack, unpackStream } from '../../tar.js'
import { EMPTY, concat } from '../../src/bytes.js'
import { BLOCK, encodeHeader } from '../../src/tar/header.js'
import { encodePax } from '../../src/tar/pax.js'
import { RECORDINGS, bytesOf } from './fixtures/gnu-tar.js'
import { assertBytes, entriesOf, readable, utf8 } from '../helpers.js'

// unpack() reads every recording back as the entries it was made from,
// pack() then writes it again byte for byte, and everything malformed,
// inconsistent or unsafe is refused with a message that says why.

const ZERO = new Uint8Array(BLOCK)
const latin1 = (text) => Uint8Array.from(text, (c) => c.codePointAt(0))

const fields = (over) => ({
  gnu: false, name: utf8('a'), prefix: EMPTY, linkname: EMPTY, uname: EMPTY, gname: EMPTY,
  typeflag: 0x30, mode: 0o644, uid: 0, gid: 0, size: 0, mtime: 0, devmajor: null, devminor: null, ...over,
})
const header = (over) => encodeHeader(fields(over))

const padded = (bytes) => {
  const out = new Uint8Array(Math.ceil(bytes.length / BLOCK) * BLOCK)
  out.set(bytes)
  return out
}

// An archive from its blocks, ended the way tar ends one.
const archive = (...parts) => concat([...parts, ZERO, ZERO])

// A pax header and its records, ahead of the header they describe.
const pax = (records, over = {}, typeflag = 0x78) => {
  const body = records instanceof Uint8Array ? records : encodePax(records)
  return [header({ typeflag, size: body.length }), padded(body), header(over)]
}

// A header edited after the fact, with its checksum made good again.
function sealed(block, edit) {
  const out = block.slice()
  edit(out)
  out.fill(0x20, 148, 156)
  const sum = out.reduce((a, b) => a + b, 0)
  out.set(utf8(sum.toString(8).padStart(6, '0')), 148)
  out[154] = 0
  return out
}

describe('unpack reads every recording back', () => {
  for (const recording of RECORDINGS) {
    it(recording.command, () => {
      const bytes = bytesOf(recording)
      assert.deepEqual(readable(unpack(bytes)), recording.entries)
      assertBytes(pack(unpack(bytes), { format: recording.format, blocking: recording.blocking }), bytes, 'the bytes written again')
    })
  }
})

describe('what it refuses', () => {
  const refused = [
    ['nothing at all', () => new Uint8Array(0), /the archive is empty/u],
    ['a chunk that is not bytes', () => 'tar', /a chunk is not a Uint8Array/u],
    ['a block that is not a header', () => new Uint8Array(1024).fill(1), /the checksum field is not an octal number at byte 0/u],
    ['a header whose checksum is off', () => archive(broken(header())), /header checksum does not match at byte 0/u],
    ['a v7 header, whose magic is blank', () => archive(sealed(header(), (b) => b.fill(0, 257, 265))), /not in the ustar, pax or gnu format at byte 0/u],
    ['an archive cut inside its data', () => pack([{ name: 'a', data: utf8('hello') }]).subarray(0, 515), /the archive is truncated at byte 512/u],
    ['an archive with no end marker', () => pack([{ name: 'a', data: utf8('hello') }]).subarray(0, 1024), /the archive has no end marker at byte 1024/u],
    ['an archive ending in one zero block', () => pack([{ name: 'a' }]).subarray(0, 1024), /the archive ends with a lone zero block at byte 1024/u],
    ['nothing but one zero block', () => ZERO, /ends with a lone zero block/u],
    ['a zero block between two headers', () => archive(header(), ZERO, header({ name: utf8('b') })), /a lone zero block where a header should be at byte 1024/u],
    ['anything after the end marker', () => concat([pack([{ name: 'a' }], { blocking: 1 }), utf8('junk')]), /data after the end of the archive at byte 1536/u],
    ['a type it does not model', () => archive(header({ typeflag: 0x53 })), /entry type "S" is not one this package reads at byte 0/u],
    ['a volume label', () => archive(header({ typeflag: 0x56 })), /entry type "V" is not one/u],
    ['a directory with a size', () => archive(header({ typeflag: 0x35, name: utf8('d/'), size: 5 }), padded(utf8('hello'))), /a directory entry has a size at byte 0/u],
    ['a hard link with a size', () => archive(header(), header({ typeflag: 0x31, name: utf8('h'), linkname: utf8('a'), size: 1 }), ZERO), /a hardlink entry has a size/u],
    ['a symlink without a target', () => archive(header({ typeflag: 0x32, name: utf8('l') })), /symlink target of "l" is empty at byte 0/u],
    ['a file with a link target', () => archive(header({ linkname: utf8('x') })), /a file entry has a link target/u],
    ['padding that is not zero', () => sealedData(), /the padding after an entry is not zero at byte 0/u],
    ['a pax header with nothing after it', () => archive(...pax([['path', 'x']]).slice(0, 2)), /an extended header is not followed by an entry at byte 1024/u],
    ['a global header with nothing after it', () => archive(header(), ...pax([['comment', 'x']], {}, 0x67).slice(0, 2)), /an extended header is not followed by an entry at byte 1536/u],
    ['two pax headers ahead of one entry', () => archive(...pax([['uid', '1']]).slice(0, 2), ...pax([['gid', '1']])), /two pax headers ahead of one entry at byte 1024/u],
    ['a long name and a pax path for one entry', () => archive(header({ gnu: true, typeflag: 0x4c, name: utf8('././@LongLink'), size: 2 }), padded(utf8('b\0')), ...pax([['path', 'c']])), /both a long name header and a pax path name one entry/u],
    ['a pax header too large to be one', () => archive(header({ typeflag: 0x78, size: 1 << 21 })), /a pax header of 2097152 bytes is longer than any tar writes/u],
    ['a pax record without its length', () => archive(...pax(utf8('path=x\n'))), /a pax record does not begin with its length at byte 0/u],
    ['a pax record with a leading zero', () => archive(...pax(utf8('07 a=1\n'))), /does not begin with its length/u],
    ['a pax record longer than its bytes', () => archive(...pax(utf8('99 path=a\n'))), /a pax record is not as long as it says/u],
    ['a pax record not ending in a newline', () => archive(...pax(utf8('8 a=1\n9 b=2\n'))), /is not as long as it says/u],
    ['a pax record without =', () => archive(...pax(utf8('9 pathxa\n'))), /a pax record has no keyword=value/u],
    ['a pax record without a keyword', () => archive(...pax(utf8('7 =abc\n'))), /pax keyword "" is malformed/u],
    ['a pax keyword with a space in it', () => archive(...pax(utf8('8 a b=1\n'))), /pax keyword "a b" is malformed/u],
    ['a pax keyword twice', () => archive(...pax(utf8('6 a=1\n6 a=2\n'))), /pax keyword a repeats/u],
    ['a pax value that is not UTF-8', () => archive(...pax(Uint8Array.from([0x36, 0x20, 0x61, 0x3d, 0xff, 0x0a]))), /a pax record is not valid UTF-8/u],
    ['a sparse file', () => archive(...pax([['GNU.sparse.size', '10']])), /sparse entries are not supported/u],
    // libarchive reads these as a sparse file too: star's real size makes
    // three stored bytes a hundred-byte file, Solaris' map lays out holes.
    ['a real size from star', () => archive(...pax([['SCHILY.realsize', '100']], { size: 3 }), padded(utf8('abc'))), /sparse entries are not supported at byte 1024/u],
    ['a map of holes from Solaris', () => archive(...pax([['SUN.holesdata', ' 0 3']], { size: 3 }), padded(utf8('abc'))), /sparse entries are not supported at byte 1024/u],
    ['a global header with a real size from star', () => archive(...pax([['SCHILY.realsize', '100']], {}, 0x67)), /sparse entries are not supported at byte 0/u],
    // libarchive reads the old GNU sparse fields under the gnu magic whatever
    // the type, and follows isextended into the blocks after the header.
    ['an old GNU sparse map on a plain file', () => archive(sealed(header({ gnu: true }), (b) => b.set(latin1('00000000000'), 386))), /header carries an old GNU sparse map or real size at byte 0/u],
    ['an old GNU isextended flag on a plain file', () => archive(sealed(header({ gnu: true }), (b) => (b[482] = 1))), /header carries an old GNU sparse map or real size/u],
    ['an old GNU real size on a plain file', () => archive(sealed(header({ gnu: true }), (b) => b.set(latin1('00000000144'), 483))), /header carries an old GNU sparse map or real size/u],
    ['a pax size that is not a number', () => archive(...pax([['size', '1x']])), /pax size="1x" is not a whole number this package can hold/u],
    ['a pax size below zero', () => archive(...pax([['size', '-1']])), /pax size="-1" is not a whole number/u],
    ['a pax uid too large to hold', () => archive(...pax([['uid', '99999999999999999999']])), /pax uid="99999999999999999999" is not a whole number this package can hold/u],
    ['a pax mtime that is not a time', () => archive(...pax([['mtime', 'abc']])), /pax mtime="abc" is not a time/u],
    ['a pax path that climbs out', () => archive(...pax([['path', '../x']])), /has a \.\. segment at byte 1024/u],
    ['an absolute name', () => archive(header({ name: utf8('/x') })), /entry name "\/x" is absolute at byte 0/u],
    ['a name on a Windows drive', () => archive(header({ name: utf8('C:x') })), /entry name "C:x" starts with a drive letter at byte 0/u],
    ['a name on a Windows drive behind a dot segment', () => archive(header({ name: utf8('./C:x') })), /entry name "\.\/C:x" starts with a drive letter at byte 0/u],
    ['a name with a backslash', () => archive(header({ name: utf8('a\\b') })), /control or formatting character, or a backslash/u],
    ['a name that is not UTF-8', () => archive(header({ name: Uint8Array.from([0xff, 0x61]) })), /entry name is not valid UTF-8 at byte 0/u],
    ['a name twice as a different entry', () => archive(header(), header({ mtime: 1 })), /duplicate entry "a" differs in mtime at byte 512/u],
    ['a name twice with different data', () => archive(header({ size: 1 }), padded(utf8('x')), header({ size: 1 }), padded(utf8('y'))), /duplicate entry "a" differs in data at byte 1024/u],
    ['a name twice as a file and a directory', () => archive(header(), header({ typeflag: 0x35, name: utf8('a/') })), /duplicate entry "a" differs in type/u],
    ['a symlink pointing out of the archive', () => archive(header({ typeflag: 0x32, name: utf8('l'), linkname: utf8('../x') })), /symlink "l" points outside the archive/u],
    ['a hard link to nothing', () => archive(header({ typeflag: 0x31, name: utf8('h'), linkname: utf8('a') })), /hard link "h" targets "a", which is not an earlier non-directory entry/u],
    ['an entry through a symlink', () => archive(header({ typeflag: 0x32, name: utf8('l'), linkname: utf8('x') }), header({ name: utf8('l/a') })), /"l\/a" is inside "l", which is not a directory at byte 512/u],
    ['a directory that ends in two slashes', () => archive(header({ typeflag: 0x35, name: utf8('d//') })), /has an empty segment/u],
    ['a symlink whose name ends in a slash', () => archive(header({ typeflag: 0x32, name: utf8('l/'), linkname: utf8('a') })), /"l\/" ends in a slash but is not a directory/u],
    ['a file whose name ends in a slash', () => archive(header({ name: utf8('d/') })), /"d\/" ends in a slash but is not a directory at byte 0/u],
    ['a file named as the archive root', () => archive(header({ name: utf8('.') })), /names the archive root but is not a directory/u],
    ['a directory with an empty segment', () => archive(header({ typeflag: 0x35, name: utf8('a//b/') })), /has an empty segment/u],
    ['a name twice once . segments are dropped, as a different entry', () => archive(header(), header({ name: utf8('./a'), mode: 0o600 })), /duplicate entry "a" differs in mode at byte 512/u],
    ['a size below zero in base 256', () => archive(header({ gnu: true, size: -1 })), /the size field is negative at byte 0/u],
    ['a uid below zero in base 256', () => archive(header({ gnu: true, uid: -1 })), /the uid field is negative at byte 0/u],
    ['an owner name with a control character', () => archive(...pax([['uname', 'a\nb']])), /uname "a\\nb" holds a control or formatting character at byte 1024/u],
    ['an owner name field with a control character', () => archive(header({ gname: utf8('a\tb') })), /gname "a\\tb" holds a control or formatting character/u],
    ['a global header that sets a size', () => archive(...pax([['size', '1']], {}, 0x67)), /a global header sets size at byte 0/u],
    ['a global header that sets a path', () => archive(...pax([['path', 'x']], {}, 0x67)), /a global header sets path/u],
    ['a global header that makes every entry sparse', () => archive(...pax([['GNU.sparse.size', '10']], {}, 0x67)), /sparse entries are not supported at byte 0/u],
    ['a hard link to a symlink that points out from the link', () => archive(header({ typeflag: 0x32, name: utf8('a/b/s'), linkname: utf8('../x') }), header({ typeflag: 0x31, name: utf8('h'), linkname: utf8('a/b/s') })), /symlink "h" points outside the archive/u],
    ['a hard link to a hard link to such a symlink', () => archive(header({ typeflag: 0x32, name: utf8('a/b/s'), linkname: utf8('../x') }), header({ typeflag: 0x31, name: utf8('a/b/h'), linkname: utf8('a/b/s') }), header({ typeflag: 0x31, name: utf8('h2'), linkname: utf8('a/b/h') })), /symlink "h2" points outside the archive, to "\.\.\/x" at byte 1024/u],
  ]
  for (const [what, bytes, message] of refused) {
    it(`refuses ${what}`, () => assert.throws(() => unpack(bytes()), message))
  }
  it('throws ArchiveError with the offset', () => {
    assert.throws(() => unpack(archive(header(), header({ mtime: 1 }))), (error) => error instanceof ArchiveError && error.offset === 512)
  })
})

// A header with one byte changed and its checksum left as it was.
function broken(block) {
  const out = block.slice()
  out[100] = 0x31
  return out
}

function sealedData() {
  const bytes = pack([{ name: 'a', data: utf8('hello') }], { blocking: 1 })
  bytes[512 + 5] = 1
  return bytes
}

describe('what it reads that GNU tar reads', () => {
  it('blank numeric fields as 0, which npm wrote for uid and gid', () => {
    const block = header({ uid: 7, gid: 7 })
    block.fill(0, 108, 124)
    const resealed = sealed(block, () => {})
    const [entry] = unpack(archive(resealed))
    assert.deepEqual([entry.uid, entry.gid, entry.octal], [0, 0, false], 'read, though not as octal digits')
    // Spaces around the digits are octal still, as older tars wrote them.
    assert.equal(unpack(archive(sealed(header(), (b) => b.set(latin1('   644  '), 100))))[0].octal, true)
  })
  it('a name again as the same entry, as some packagers write d/f and d/./f', () => {
    const entries = unpack(archive(header({ name: utf8('d/f'), size: 1 }), padded(utf8('x')), header({ name: utf8('d/./f'), size: 1 }), padded(utf8('x'))))
    assert.deepEqual(entries.map((e) => [e.name, new TextDecoder().decode(e.data)]), [['d/f', 'x'], ['d/f', 'x']])
  })
  it('a size field that opens with a NUL as 0, so the block after it is the next header', () => {
    // GNU ends the number at the NUL and reads b; taking the digits past it
    // as 512 would swallow b's header as a's data, and b with it.
    const block = sealed(header(), (b) => b.set(Uint8Array.from([0, 0, ...utf8('0000001000')]), 124))
    const entries = unpack(archive(block, header({ name: utf8('b'), size: 1 }), padded(utf8('x'))))
    assert.deepEqual(entries.map((e) => [e.name, e.data.length]), [['a', 0], ['b', 1]])
  })
  it('a NUL typeflag as a file', () => {
    const [nul, zero] = unpack(archive(header({ typeflag: 0 }), header({ name: utf8('b') })))
    assert.deepEqual([nul.type, nul.typeflag, zero.type, zero.typeflag], ['file', '\0', 'file', '0'])
  })
  it('names with . segments and a directory slash, cleaned, and the root as .', () => {
    const entries = unpack(archive(
      header({ typeflag: 0x35, name: utf8('./') }),
      header({ name: utf8('./a') }),
      header({ typeflag: 0x35, name: utf8('./d/./') }),
      header({ typeflag: 0x31, name: utf8('./h'), linkname: utf8('./a') }),
    ))
    assert.deepEqual(entries.map((e) => [e.type, e.name, e.linkname]), [['directory', '.', ''], ['file', 'a', ''], ['directory', 'd', ''], ['hardlink', 'h', 'a']])
  })
  it('a time below zero in base 256', () => {
    const [entry] = unpack(archive(header({ gnu: true, mtime: -1 })))
    assert.deepEqual([entry.mtime, entry.octal], [-1, false])
  })
  it('a number in base 256 under the ustar magic too, as no `octal` header, an extended header\'s apart', () => {
    // Its size's 12 bytes as base 256: 0x80, then the number.
    const sized = (block, size) => sealed(block, (b) => {
      b.fill(0, 124, 136)
      b[124] = 0x80
      b[135] = size
    })
    const records = encodePax([['uid', '1']])
    const [paxed, plain] = unpack(archive(
      sized(header({ typeflag: 0x78 }), records.length), padded(records), sized(header({ name: utf8('a') }), 5), padded(utf8('hello')),
      header({ name: utf8('b') }),
    ))
    assert.deepEqual([paxed.data.length, paxed.octal, paxed.extended[0].octal], [5, false, false])
    assert.deepEqual([plain.octal, plain.extended], [true, []])
  })
  it('a mode with the file type bits still in it, as the permission bits', () => {
    const [entry] = unpack(archive(header({ mode: 0o100644 })))
    assert.deepEqual([entry.mode, entry.storedMode], [0o644, 0o100644])
  })
  it('numbers written the way older tars wrote them', () => {
    const block = sealed(header(), (b) => b.set(latin1('   644  '), 100))
    assert.equal(unpack(archive(block))[0].mode, 0o644)
  })
  it('a pax record over the field it stands in for', () => {
    const [entry] = unpack(archive(...pax([['path', 'b'], ['size', '5'], ['uid', '7'], ['gid', '8'], ['uname', 'me'], ['gname', 'us']], { size: 0 }), padded(utf8('hello'))))
    assert.deepEqual(readable([entry]), [{ name: 'b', type: 'file', mode: 0o644, uid: 7, gid: 8, mtime: 0, uname: 'me', gname: 'us', linkname: '', devmajor: 0, devminor: 0, data: 'hello' }])
  })
  it('a pax mtime with a fraction, as whole seconds toward minus infinity', () => {
    assert.equal(unpack(archive(...pax([['mtime', '1577836800.5']])))[0].mtime, 1577836800)
    assert.equal(unpack(archive(...pax([['mtime', '-1.5']])))[0].mtime, -2)
    // GNU writes nanoseconds; so close to the next second, a double rounds
    // up to it, and the floor has to come from the digits.
    assert.equal(unpack(archive(...pax([['mtime', '1577836800.999999999']])))[0].mtime, 1577836800)
    assert.equal(unpack(archive(...pax([['mtime', '-1577836800.000000001']])))[0].mtime, -1577836801)
    assert.equal(unpack(archive(...pax([['mtime', '-1577836800.000']])))[0].mtime, -1577836800)
  })
  it('device numbers from pax records', () => {
    const [device] = unpack(archive(...pax([['devmajor', '300'], ['devminor', '4']], { typeflag: 0x34, name: utf8('b'), devmajor: 0, devminor: 0 })))
    assert.deepEqual([device.type, device.devmajor, device.devminor], ['block-device', 300, 4])
  })
  it('a global header, for every entry after it until a pax header says otherwise', () => {
    const [first, second, third] = unpack(archive(
      ...pax([['uname', 'alice']], { name: utf8('a') }, 0x67),
      ...pax([['uname', 'bob']], { name: utf8('b') }),
      header({ name: utf8('c') }),
    ))
    assert.deepEqual([first.uname, second.uname, third.uname], ['alice', 'bob', 'alice'])
  })
  it('a pax keyword it does not model, by ignoring it', () => {
    assert.equal(unpack(archive(...pax([['comment', 'hi'], ['atime', '1'], ['SCHILY.xattr.user.x', 'y']])))[0].name, 'a')
  })
  it('zeros after the end marker, however many', () => {
    assert.equal(unpack(concat([pack([{ name: 'a' }], { blocking: 1 }), new Uint8Array(3)])).length, 1)
    assert.equal(unpack(new Uint8Array(10240)).length, 0)
  })
  it('a name that fills its field', () => {
    assert.equal(unpack(archive(header({ name: utf8('n'.repeat(100)) })))[0].name, 'n'.repeat(100))
  })
})

describe('what the archive stores, beside what is cleaned out of it', () => {
  it('names and link targets as GNU tar writes them', () => {
    for (const recording of RECORDINGS) {
      for (const entry of unpack(bytesOf(recording))) {
        assert.equal(entry.storedName, entry.type === 'directory' ? `${entry.name}/` : entry.name)
        assert.equal(entry.storedLinkname, entry.linkname)
      }
    }
  })
  it('a name and a hard link target before their . segments and slash are dropped', () => {
    const [file, dir, link, symlink] = unpack(archive(
      header({ name: utf8('./a') }),
      header({ name: utf8('./d/./'), typeflag: 0x35 }),
      header({ name: utf8('d/l'), typeflag: 0x31, linkname: utf8('./a') }),
      header({ name: utf8('s'), typeflag: 0x32, linkname: utf8('./d/../a') }),
    ))
    assert.deepEqual([file.name, file.storedName], ['a', './a'])
    assert.deepEqual([dir.name, dir.storedName], ['d', './d/./'])
    assert.deepEqual([link.linkname, link.storedName, link.storedLinkname], ['a', 'd/l', './a'])
    // A symlink target is never rewritten, only checked.
    assert.deepEqual([symlink.linkname, symlink.storedLinkname], ['./d/../a', './d/../a'])
  })
  it('a name from wherever the archive put it: a ustar prefix, a long name header, a pax path', () => {
    const long = `./${'n'.repeat(120)}`
    const [prefixed, named, paxed] = unpack(archive(
      header({ prefix: utf8('./p'), name: utf8('n') }),
      header({ typeflag: 0x4c, name: utf8('././@LongLink'), size: long.length + 1 }), padded(utf8(`${long}\0`)), header({ name: utf8('cut') }),
      ...pax([['path', './b']], { name: utf8('cut') }),
    ))
    assert.deepEqual([prefixed.name, prefixed.storedName], ['p/n', './p/n'])
    assert.deepEqual([named.name, named.storedName], [long.slice(2), long])
    assert.deepEqual([paxed.name, paxed.storedName], ['b', './b'])
  })
  it('the records of an entry\'s own pax header, those it does not model included, in their order', () => {
    const records = [['path', 'b'], ['comment', 'hi'], ['atime', '1.5'], ['SCHILY.xattr.user.x', 'y']]
    assert.deepEqual([...unpack(archive(...pax(records)))[0].pax], records)
  })
  it('a global header\'s records apart from an entry\'s own, one Map for every entry under it', () => {
    const [first, second, third] = unpack(archive(
      ...pax([['comment', 'abc'], ['uname', 'alice']], { name: utf8('a') }, 0x67),
      ...pax([['uname', 'bob']], { name: utf8('b') }),
      header({ name: utf8('c') }),
    ))
    assert.deepEqual([...first.globalPax], [['comment', 'abc'], ['uname', 'alice']])
    assert.deepEqual([[...first.pax], [...second.pax], [...third.pax]], [[], [['uname', 'bob']], []])
    assert.ok(second.globalPax === first.globalPax && third.globalPax === first.globalPax)
    assert.equal(second.uname, 'bob')
  })
  it('records nothing can change, shared as they are', () => {
    const [none, own] = unpack(archive(...pax([['comment', 'g']], { name: utf8('a') }, 0x67), ...pax([['comment', 'x']], { name: utf8('b') })))
    for (const records of [none.pax, own.pax, own.globalPax]) {
      assert.throws(() => records.set('comment', 'y'), TypeError)
      assert.throws(() => records.delete('comment'), TypeError)
      assert.throws(() => records.clear(), TypeError)
    }
    assert.deepEqual([[...none.pax], [...own.pax], [...own.globalPax]], [[], [['comment', 'x']], [['comment', 'g']]])
  })
  it('the extended headers ahead of each entry, in their order, each its kind and magic, and its own header\'s magic', () => {
    const long = 'n'.repeat(120)
    const [first, second, third, fourth] = unpack(archive(
      ...pax([['comment', 'g']], {}, 0x67).slice(0, 2), header({ gnu: true, typeflag: 0x78, size: encodePax([['uid', '1']]).length }), padded(encodePax([['uid', '1']])), header({ name: utf8('a') }),
      header({ gnu: true, typeflag: 0x4b, name: utf8('././@LongLink'), size: long.length + 1 }), padded(utf8(`${long}\0`)),
      header({ gnu: true, typeflag: 0x4c, name: utf8('././@LongLink'), size: long.length + 1 }), padded(utf8(`${long}\0`)),
      header({ gnu: true, typeflag: 0x32, name: utf8('l') }),
      header({ name: utf8('b') }),
      ...pax([['comment', 'h']], {}, 0x67).slice(0, 2), header({ name: utf8('c') }),
    ))
    const kinds = ({ extended }) => extended.map(({ kind, magic }) => `${kind} ${magic}`)
    assert.deepEqual([first, second, third, fourth].map(kinds), [['global ustar', 'pax gnu'], ['longlink gnu', 'longname gnu'], [], ['global ustar']])
    assert.deepEqual([first.magic, second.magic, third.magic], ['ustar', 'gnu', 'ustar'], 'a pax header\'s magic apart from its entry\'s')
    assert.equal(first.uid, 1)
    assert.ok([first, second, third].every(({ extended }) => Object.isFrozen(extended) && extended.every(Object.isFrozen)))
    assert.equal(unpack(archive(header({ name: utf8('x') })))[0].extended, third.extended, 'one empty list for every entry with none')
    for (const recording of RECORDINGS) {
      const magic = recording.format === 'gnu' ? 'gnu' : 'ustar'
      for (const entry of unpack(bytesOf(recording))) assert.equal(entry.magic, magic, recording.command)
    }
  })
  it('a repeat that differs only in what it stores, as the same entry again', () => {
    const entries = unpack(archive(header({ name: utf8('d/f') }), header({ name: utf8('d/./f') })))
    assert.deepEqual(entries.map((entry) => [entry.name, entry.storedName]), [['d/f', 'd/f'], ['d/f', 'd/./f']])
  })
})

describe('a symlink above the archive, where a caller lets one', () => {
  // A tree's directory archived on its own, as GitHub archives one, under one
  // top directory: its LICENSE links to the tree's root, one level above.
  const tree = () => pack([{ name: 'top', type: 'directory' }, { name: 'top/LICENSE', type: 'symlink', linkname: '../../LICENSE' }], { symlinksAbove: 1 })
  it('is refused by default', () => {
    assert.throws(() => unpack(tree()), (error) => error instanceof ArchiveError && error.message === 'symlink "top/LICENSE" points outside the archive, to "../../LICENSE" at byte 512' && !error.limited)
  })
  it('is read within the levels given, and packs back with them alone', () => {
    const entries = unpack(tree(), { symlinksAbove: 1 })
    assert.deepEqual(entries.map(({ name, type, linkname }) => [name, type, linkname]), [['top', 'directory', ''], ['top/LICENSE', 'symlink', '../../LICENSE']])
    assertBytes(pack(entries, { symlinksAbove: 1 }), tree())
    assert.throws(() => pack(entries), /points outside the archive/u)
  })
  it('is refused past them, and absolute whatever they are', () => {
    const deeper = archive(header({ typeflag: 0x32, name: utf8('l'), linkname: utf8('../../x') }))
    assert.throws(() => unpack(deeper, { symlinksAbove: 1 }), /symlink "l" points more than 1 level above the archive, to "\.\.\/\.\.\/x" at byte 0/u)
    assert.equal(unpack(deeper, { symlinksAbove: 2 })[0].linkname, '../../x')
    assert.throws(() => unpack(archive(header({ typeflag: 0x32, name: utf8('l'), linkname: utf8('/x') })), { symlinksAbove: 9 }), /symlink target of "l" "\/x" is absolute/u)
  })
  it('takes a whole number of levels', () => {
    for (const bad of [-1, 1.5, '1']) {
      assert.throws(() => unpack(tree(), { symlinksAbove: bad }), /symlinksAbove .+ is not a whole number of levels/u)
      assert.throws(() => pack([], { symlinksAbove: bad }), /symlinksAbove .+ is not a whole number of levels/u)
    }
  })
})

describe('symlink chains, where a caller takes them', () => {
  const link = (name, target) => header({ typeflag: 0x32, name: utf8(name), linkname: utf8(target) })
  const directory = (name) => header({ typeflag: 0x35, name: utf8(`${name}/`) })
  // As tar writes a macOS framework: links through Versions/Current before it is one.
  const framework = archive(
    directory('F.framework'), link('F.framework/F', 'Versions/Current/F'), directory('F.framework/Versions'),
    link('F.framework/Versions/Current', 'A'), directory('F.framework/Versions/A'), header({ name: utf8('F.framework/Versions/A/F') }),
    header({ typeflag: 0x31, name: utf8('F.framework/G'), linkname: utf8('F.framework/F') }),
  )
  it("takes a macOS framework's links, a hard link to one too, as stored, and refuses them unless asked", () => {
    for (const options of [undefined, {}, { symlinkChains: false }]) assert.throws(() => unpack(framework, options), /"F\.framework\/Versions\/Current" is already a directory, so it cannot be a symlink at byte 1536/u)
    assert.deepEqual(unpack(framework, { symlinkChains: true }).filter(({ linkname }) => linkname !== '').map(({ name, type, linkname }) => [name, type, linkname]), [
      ['F.framework/F', 'symlink', 'Versions/Current/F'], ['F.framework/Versions/Current', 'symlink', 'A'], ['F.framework/G', 'hardlink', 'F.framework/F'],
    ])
  })
  it('refuses, once every entry is read, a chain that leads out, through a file, or round', () => {
    const refused = (parts, message) => assert.throws(() => unpack(archive(...parts), { symlinkChains: true }), message)
    refused([link('a/b/c', '../../x'), link('l', 'a/b/c/../..')], /^ArchiveError: symlink "l" leads outside the archive through the symlinks it passes$/u)
    refused([link('d/l', '..'), link('m', 'd/l'), header({ typeflag: 0x31, name: utf8('h'), linkname: utf8('m') }), link('n', 'h/..')], /^ArchiveError: symlink "n" leads outside the archive through the symlinks it passes$/u)
    refused([link('l', 'f/x'), header({ name: utf8('f') })], /the target of symlink "l" passes through "f", which is not a directory/u)
    refused([link('a', 'b'), link('b', 'a')], /symlink "a" leads through a loop of symlinks/u)
    refused([link('d', 'e'), header({ name: utf8('d/x') })], /"d\/x" is inside "d", which is not a directory/u)
  })
  it('takes a boolean, and from unpack() alone', async () => {
    for (const bad of [1, 'true', null]) assert.throws(() => unpack(framework, { symlinkChains: bad }), /symlinkChains .+ is not a boolean/u, String(bad))
    await assert.rejects(Array.fromAsync(unpackStream([framework], { symlinkChains: true })), /symlinkChains is taken by unpack\(\) alone, which answers no entry before every one is read/u)
    await assert.rejects(Array.fromAsync(unpackStream([framework], { symlinkChains: false })), /cannot be a symlink/u)
  })
})

describe('a bound on its entries, where a caller sets one', () => {
  const three = () => pack([{ name: 'a' }, { name: 'd', type: 'directory' }, { name: 'd/l', type: 'symlink', linkname: '../a' }])
  it('reads up to it, every kind of entry counted', () => {
    for (const maxEntries of [3, 4, Infinity, undefined]) assert.equal(unpack(three(), { maxEntries }).length, 3)
    assert.deepEqual(unpack(pack([]), { maxEntries: 0 }), [])
  })
  it('throws with `limited` set at the header that crosses it', () => {
    assert.throws(() => unpack(three(), { maxEntries: 2 }), (error) => error instanceof ArchiveError && error.limited && error.message === 'the archive holds more than 2 entries at byte 1024')
    assert.throws(() => unpack(three(), { maxEntries: 0 }), (error) => error.limited && error.offset === 0)
  })
  it('counts a repeat again, and no extended header', () => {
    assert.equal(unpack(pack([{ name: 'x'.repeat(150) }]), { maxEntries: 1 }).length, 1)
    assert.equal(unpack(pack([{ name: 'x'.repeat(150) }], { format: 'pax' }), { maxEntries: 1 }).length, 1)
    assert.throws(() => unpack(pack([{ name: 'a' }, { name: 'a' }]), { maxEntries: 1 }), (error) => error.limited)
  })
  it('leaves `limited` unset for anything wrong with the archive', () => {
    assert.throws(() => unpack(three().subarray(0, 1100), { maxEntries: 9 }), (error) => error instanceof ArchiveError && error.limited === false)
  })
  it('takes a whole number of entries', () => {
    for (const bad of [-1, 1.5, '3', null]) assert.throws(() => unpack(three(), { maxEntries: bad }), /maxEntries .+ is not a whole number of entries/u, String(bad))
  })
})

describe('a global header with no entry after it, where a caller takes it', () => {
  const global = (comment) => pax([['comment', comment]], {}, 0x67).slice(0, 2)
  it('is refused unless taken', () => {
    for (const options of [undefined, {}, { trailingGlobal: false }]) {
      assert.throws(() => unpack(archive(header(), ...global('x')), options), /an extended header is not followed by an entry at byte 1536/u)
    }
  })
  it('reads as nothing, as GNU tar lists it', () => {
    const [entry, ...rest] = unpack(archive(header(), ...global('x')), { trailingGlobal: true })
    assert.deepEqual([entry.name, entry.extended, entry.globalPax.size, rest], ['a', [], 0, []])
    assert.deepEqual(unpack(archive(...global('x')), { trailingGlobal: true }), [])
    assert.deepEqual(unpack(archive(...global('x'), ...global('y')), { trailingGlobal: true }), [])
  })
  it('leaves a global header with an entry after it to that entry', () => {
    const [entry] = unpack(archive(...global('x'), header({ name: utf8('b') }), ...global('y')), { trailingGlobal: true })
    assert.deepEqual([entry.name, entry.globalPax.get('comment'), entry.extended.map(({ kind }) => kind)], ['b', 'x', ['global']])
  })
  it('takes no other extended header so', () => {
    const longname = [header({ gnu: true, typeflag: 0x4c, name: utf8('././@LongLink'), size: 2 }), padded(utf8('b\0'))]
    for (const [what, parts, at] of [
      ['a pax header', pax([['path', 'x']]).slice(0, 2), 1024],
      ['a long name', longname, 1024],
      ['a pax header after a global one', [...global('x'), ...pax([['path', 'x']]).slice(0, 2)], 2048],
      ['a global header after a pax one', [...pax([['uid', '1']]).slice(0, 2), ...global('x')], 2048],
    ]) {
      assert.throws(() => unpack(archive(...parts), { trailingGlobal: true }), new RegExp(`an extended header is not followed by an entry at byte ${at}`, 'u'), what)
    }
  })
  it('takes a boolean', () => {
    for (const bad of [1, 'true', null]) assert.throws(() => unpack(pack([]), { trailingGlobal: bad }), /trailingGlobal .+ is not a boolean/u, String(bad))
  })
})

// npm's registry serves tarballs of names like `package/src//index.ts`, which tar, npm, pnpm and yarn extract to
// `src/index.ts`, as @project-serum/sol-wallet-adapter@0.2.6 has them
describe('an empty segment in a name, where a caller takes it', () => {
  const file = (name, text) => [header({ name: utf8(name), size: utf8(text).length }), padded(utf8(text))]
  it('is refused unless taken', () => {
    for (const options of [undefined, {}, { emptySegments: false }]) {
      assert.throws(() => unpack(archive(...file('package/src//a.js', 'a')), options), /entry name "package\/src\/\/a\.js" has an empty segment at byte 0/u)
    }
  })
  it('reads the name without it, and keeps the name as stored', () => {
    const [entry, directory] = unpack(archive(...file('package/src//a.js', 'a'), header({ typeflag: 0x35, name: utf8('package/d//') })), { emptySegments: true })
    assert.deepEqual([entry.name, entry.storedName, directory.name, directory.storedName], ['package/src/a.js', 'package/src//a.js', 'package/d', 'package/d//'])
  })
  it('takes a name twice with and without one only as the same entry', () => {
    const twice = unpack(archive(...file('a//b', 'x'), ...file('a/b', 'x')), { emptySegments: true })
    assert.deepEqual(twice.map(({ name, storedName }) => [name, storedName]), [['a/b', 'a//b'], ['a/b', 'a/b']])
    assert.throws(() => unpack(archive(...file('a//b', 'x'), ...file('a/b', 'y')), { emptySegments: true }), /duplicate entry "a\/b" differs in data at byte 1024/u)
  })
  it('reads a hard link\'s target without one', () => {
    const [, link] = unpack(archive(...file('a/b', 'x'), header({ typeflag: 0x31, name: utf8('h'), linkname: utf8('a//b') })), { emptySegments: true })
    assert.deepEqual([link.linkname, link.storedLinkname], ['a/b', 'a//b'])
  })
  it('takes it in a stream as well', async () => {
    const names = []
    for await (const entry of unpackStream([archive(...file('a//b', 'x'))], { emptySegments: true })) names.push(entry.name)
    assert.deepEqual(names, ['a/b'])
  })
  it('takes a boolean', () => {
    for (const bad of [1, 'true', null]) assert.throws(() => unpack(pack([]), { emptySegments: bad }), /emptySegments .+ is not a boolean/u, String(bad))
  })
})

describe('what it hands back', () => {
  it('data that views the archive where it arrived whole', () => {
    const bytes = pack([{ name: 'a', data: utf8('hello') }])
    const [entry] = unpack(bytes)
    assert.equal(entry.data.buffer, bytes.buffer)
    assert.equal(entry.data.byteOffset, 512)
    assert.equal(new TextDecoder().decode(entry.data), 'hello')
  })
  it('entries pack() takes back as they are', () => {
    for (const recording of RECORDINGS) {
      const entries = unpack(bytesOf(recording))
      assert.deepEqual(readable(unpack(pack(entries, { format: recording.format }))), readable(entriesOf(recording)))
    }
  })
})
