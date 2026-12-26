import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ArchiveError, unzip, unzipStream, zip } from '../../zip.js'
import { concat } from '../../src/bytes.js'
import { deflate, record } from '../../src/zip/format.js'
import { crc32 } from '@exodus/bytes/crc.js'
import { RECORDINGS, bytesOf } from './fixtures/info-zip.js'
import { entriesOf, readable, utf8 } from '../helpers.js'

// unzip() reads every recording back as the entries it was made from, and
// refuses everything malformed, inconsistent or unsafe with a message that
// says why. Archives for the latter are built here piece by piece.

const T = 1577836800
const DOS = { time: 0, date: ((2020 - 1980) << 9) | (1 << 5) | 1 } // 2020-01-01 00:00:00
const UNIX = 3 << 8

// One entry's local record and central record, with every field a test can
// bend. `over` holds field overrides for either side.
function entry(name, data, over = {}) {
  const rawName = over.rawName ?? utf8(name)
  const body = over.body ?? data
  const crc = over.crc ?? crc32(data)
  const flags = over.flags ?? 0
  const method = over.method ?? 0
  const extra = over.extra ?? new Uint8Array(0)
  const local = concat([record([
    [4, 0x04034b50], [2, 10], [2, over.localFlags ?? flags], [2, over.localMethod ?? method], [2, over.localTime ?? over.time ?? DOS.time], [2, over.date ?? DOS.date],
    [4, over.localCrc ?? crc], [4, over.localCsize ?? body.length], [4, over.localUsize ?? data.length], [2, rawName.length], [2, extra.length],
  ]), over.localName ?? rawName, extra, body, over.descriptor ?? new Uint8Array(0)])
  const central = (offset) => concat([record([
    [4, 0x02014b50], [2, over.madeBy ?? UNIX | 20], [2, 10], [2, flags], [2, method], [2, over.time ?? DOS.time], [2, over.date ?? DOS.date],
    [4, crc], [4, over.csize ?? body.length], [4, over.usize ?? data.length], [2, rawName.length], [2, (over.centralExtra ?? extra).length], [2, 0],
    [2, over.disk ?? 0], [2, over.internal ?? 0], [4, over.attributes ?? 0o100644 * 0x10000], [4, over.offset ?? offset],
  ]), rawName, over.centralExtra ?? extra])
  return { local, central }
}

// An archive from entries, laid out tightly unless `gap` bytes are put
// before the central directory or `before` bytes before the end record;
// `end` overrides end-record fields.
function archive(entries, { gap = new Uint8Array(0), before = new Uint8Array(0), end = {} } = {}) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const e of entries) {
    locals.push(e.local)
    centrals.push(e.central(offset))
    offset += e.local.length
  }
  const directory = concat(centrals)
  const start = offset + gap.length
  const comment = end.comment ?? new Uint8Array(0)
  return concat([...locals, gap, directory, before, record([
    [4, 0x06054b50], [2, end.disk ?? 0], [2, end.disk ?? 0], [2, end.count ?? entries.length], [2, end.total ?? entries.length],
    [4, end.size ?? directory.length], [4, end.start ?? start], [2, end.commentLength ?? comment.length],
  ]), comment])
}

// The stamp is a signed 32-bit time; a negative one is written as its unsigned bits.
const ut = (mtime) => record([[2, 0x5455], [2, 5], [1, 1], [4, mtime >>> 0]])

// 0x7075: a version, the CRC-32 of the header name, and a name of its own,
// which unzip takes over the header's where that CRC matches.
function unicodePath(name, alias) {
  const raw = utf8(alias)
  return concat([record([[2, 0x7075], [2, 5 + raw.length], [1, 1], [4, crc32(utf8(name))]]), raw])
}

describe('unzip reads every recording back', () => {
  for (const recording of RECORDINGS) {
    it(recording.command, async () => {
      assert.deepEqual(readable(await unzip(bytesOf(recording))), recording.entries)
      const again = await unzip(await zip(entriesOf(recording)))
      assert.deepEqual(readable(again), recording.entries)
    })
  }
})

describe('what it reads', () => {
  it('an empty archive', async () => {
    assert.deepEqual(await unzip(archive([])), [])
  })
  it('a comment on the end record', async () => {
    assert.equal((await unzip(archive([entry('a', utf8('x'))], { end: { comment: utf8('hi') } }))).length, 1)
  })
  it('a deflated entry, with a data descriptor with or without its signature', async () => {
    const data = new Uint8Array(3000).fill(0x62)
    const body = await deflate(data)
    const descriptor = (signed) => concat([signed ? record([[4, 0x08074b50]]) : new Uint8Array(0), record([[4, crc32(data)], [4, body.length], [4, data.length]])])
    for (const signed of [true, false]) {
      const [e] = await unzip(archive([entry('a', data, { body, method: 8, flags: 8, localCrc: 0, localCsize: 0, localUsize: 0, descriptor: descriptor(signed) })]))
      assert.equal(e.data.length, 3000)
    }
  })
  it('a data descriptor whose CRC is the signature itself, with or without the signature ahead of it', async () => {
    // 'sig ' and four bytes chosen so the CRC-32 comes out as 0x08074b50.
    const data = Uint8Array.from([...utf8('sig '), 0xc5, 0xf7, 0x60, 0xdb])
    assert.equal(crc32(data), 0x08074b50)
    for (const signed of [false, true]) {
      const descriptor = concat([signed ? record([[4, 0x08074b50]]) : new Uint8Array(0), record([[4, 0x08074b50], [4, data.length], [4, data.length]])])
      const [e] = await unzip(archive([entry('a', data, { flags: 8, localCrc: 0, localCsize: 0, localUsize: 0, descriptor })]))
      assert.deepEqual(e.data, data)
    }
  })
  // The one big one: 0x08074b50 bytes, zeros but for four chosen at the end
  // so the CRC-32 is 0x08074b50 too, make a descriptor of four identical
  // words in the signed layout, which fits either reading.
  it('a data descriptor of four identical words, told apart by where the next record starts', async () => {
    const data = new Uint8Array(0x08074b50)
    data.set([0x83, 0x7c, 0x5e, 0x45], data.length - 4)
    assert.equal(crc32(data), 0x08074b50)
    for (const words of [3, 4]) {
      const descriptor = record(Array.from({ length: words }, () => [4, 0x08074b50]))
      const [e] = await unzip(archive([entry('a', data, { flags: 8, localCrc: 0, localCsize: 0, localUsize: 0, descriptor })]))
      assert.equal(e.data.length, data.length)
    }
  })
  it('an entry as compressible as deflate goes, which is under the most it can make', async () => {
    const zeros = new Uint8Array(16 << 20)
    const body = await deflate(zeros)
    assert.ok(zeros.length / body.length > 1000, `a ratio of ${zeros.length / body.length}`)
    const [e] = await unzip(archive([entry('z', zeros, { body, method: 8 })]))
    assert.equal(e.data.length, zeros.length)
  })
  it('a directory by its name alone, as Java writes one with no attributes at all', async () => {
    const [d] = await unzip(archive([entry('d/', new Uint8Array(0), { madeBy: 20, attributes: 0 })]))
    assert.deepEqual([d.name, d.type, d.mode], ['d', 'directory', 0o755])
  })
  it('a directory deflated to nothing, as Java writes one', async () => {
    const body = await deflate(new Uint8Array(0))
    const [d] = await unzip(archive([entry('d/', new Uint8Array(0), { body, method: 8, attributes: 0o40755 * 0x10000 + 0x10 })]))
    assert.deepEqual([d.name, d.type, d.mode], ['d', 'directory', 0o755])
  })
  it('an mtime from the extended timestamp over DOS time, and DOS time as UTC without one', async () => {
    assert.equal((await unzip(archive([entry('a', utf8('x'), { extra: ut(T + 1) })])))[0].mtime, T + 1)
    assert.equal((await unzip(archive([entry('a', utf8('x'))])))[0].mtime, T)
    assert.equal((await unzip(archive([entry('a', utf8('x'), { extra: ut(-1) })])))[0].mtime, -1)
  })
  it('no DOS time at all, both fields 0, as Go writes an entry given none', async () => {
    const none = { time: 0, date: 0 }
    assert.equal((await unzip(archive([entry('a', utf8('x'), none)])))[0].mtime, Date.UTC(1980, 0, 1) / 1000)
    assert.equal((await unzip(archive([entry('a', utf8('x'), { ...none, extra: ut(T) })])))[0].mtime, T)
  })
  it('an extended timestamp whose local copy holds more times than the mtime, or that one header alone has', async () => {
    const times = record([[2, 0x5455], [2, 13], [1, 7], [4, T + 1], [4, T + 2], [4, T + 3]])
    const central = record([[2, 0x5455], [2, 5], [1, 7], [4, T + 1]])
    const none = new Uint8Array(0)
    for (const [extra, centralExtra, mtime] of [[times, central, T + 1], [none, central, T + 1], [times, none, T]]) {
      assert.equal((await unzip(archive([entry('a', utf8('x'), { extra, centralExtra })])))[0].mtime, mtime)
    }
  })
  it('the last of several extended timestamps, as unzip does', async () => {
    const twice = concat([ut(T + 1), ut(T + 2)])
    for (const [extra, centralExtra] of [[twice, twice], [twice, ut(T + 2)], [ut(T + 2), twice]]) {
      assert.equal((await unzip(archive([entry('a', utf8('x'), { extra, centralExtra })])))[0].mtime, T + 2)
    }
  })
  it('a symlink by its Unix mode, with its target as its data', async () => {
    const [l] = await unzip(archive([entry('l', utf8('a/b'), { attributes: 0o120777 * 0x10000 })]))
    assert.deepEqual([l.type, l.linkname, l.data.length], ['symlink', 'a/b', 0])
  })
  it('a symlink above the archive within the levels given, none by default', async () => {
    const link = (target) => archive([entry('l', utf8(target), { attributes: 0o120777 * 0x10000 })])
    await assert.rejects(unzip(link('../x')), /symlink "l" points outside the archive/u)
    assert.equal((await unzip(link('../x'), { symlinksAbove: 1 }))[0].linkname, '../x')
    await assert.rejects(unzip(link('../../x'), { symlinksAbove: 1 }), /symlink "l" points more than 1 level above the archive/u)
    await assert.rejects(unzip(link('../x'), { symlinksAbove: -1 }), /symlinksAbove -1 is not a whole number of levels/u)
  })
  it('default modes from a maker that is not Unix, or that recorded none', async () => {
    const [f, d] = await unzip(archive([entry('a', utf8('x'), { madeBy: 20, attributes: 0x20 }), entry('d/', new Uint8Array(0), { madeBy: 20, attributes: 0x10 })]))
    assert.deepEqual([f.mode, d.mode], [0o644, 0o755])
    assert.equal((await unzip(archive([entry('a', utf8('x'), { attributes: 0 })])))[0].mode, 0o644)
  })
  it('names cleaned, and a name again as the same entry', async () => {
    const entries = await unzip(archive([entry('./d/f', utf8('x')), entry('d/./f', utf8('x'))]))
    assert.deepEqual(entries.map((e) => e.name), ['d/f', 'd/f'])
  })
  it('the name the archive stores, beside the one cleaned out of it', async () => {
    const [file, dir, link] = await unzip(archive([
      entry('./a', utf8('x')),
      entry('./d/./', new Uint8Array(0), { attributes: 0o40755 * 0x10000 }),
      entry('l', utf8('./d/../a'), { attributes: 0o120777 * 0x10000 }),
    ]))
    assert.deepEqual([file.name, file.storedName], ['a', './a'])
    assert.deepEqual([dir.name, dir.storedName], ['d', './d/./'])
    // A symlink target is never rewritten, only checked, so it is as stored.
    assert.deepEqual([link.storedName, link.linkname], ['l', './d/../a'])
    for (const recording of RECORDINGS) {
      for (const e of await unzip(bytesOf(recording))) assert.equal(e.storedName, e.type === 'directory' ? `${e.name}/` : e.name)
    }
  })
  it('entries up to the limit, stored, deflated and symlink targets alike', async () => {
    const data = new Uint8Array(3000).fill(0x62)
    const body = await deflate(data)
    const bytes = archive([entry('a', utf8('x')), entry('b', data, { body, method: 8 }), entry('l', utf8('a'), { attributes: 0o120777 * 0x10000 })])
    for (const limit of [3002, Infinity, undefined]) assert.equal((await unzip(bytes, { limit })).length, 3)
    assert.equal((await unzip(archive([entry('d/', new Uint8Array(0), { attributes: 0o40755 * 0x10000 })]), { limit: 0 })).length, 1)
    assert.deepEqual(await unzip(archive([]), { limit: 0 }), [])
  })
  it('the central directory\'s fields beside: the maker, the version needed, the flags, the attributes and the extra fields', async () => {
    const [plain, odd] = await unzip(archive([entry('a', utf8('x')), entry('b', utf8('y'), { madeBy: 20, flags: 0x800, internal: 5, attributes: 0x21, extra: concat([ut(T), record([[2, 0x6375], [2, 1], [1, 7]])]) })]))
    assert.deepEqual([plain.system, plain.version, plain.flags, plain.internalAttributes, plain.attributes, plain.extra], [3, 10, 0, 0, 0o100644 * 0x10000, []])
    assert.deepEqual([odd.system, odd.version, odd.flags, odd.internalAttributes, odd.attributes, odd.mode, odd.mtime], [0, 10, 0x800, 5, 0x21, 0o644, T])
    assert.deepEqual(odd.extra.map(({ id, data }) => [id, [...data]]), [[0x5455, [1, ...new Uint8Array(new Uint32Array([T]).buffer)]], [0x6375, [7]]])
    const [written] = await unzip(await zip([{ name: 'a', data: utf8('x'), mode: 0o600, mtime: T }]))
    assert.deepEqual([written.system, written.version, written.attributes, written.extra.map(({ id }) => id)], [3, 10, 0o100600 * 0x10000, [0x5455]])
  })

  it('stored data as a view over the archive', async () => {
    const bytes = archive([entry('a', utf8('x'))])
    assert.equal((await unzip(bytes))[0].data.buffer, bytes.buffer)
  })
})

describe('symlink chains, where asked for', () => {
  const link = (name, target) => entry(name, utf8(target), { attributes: 0o120777 * 0x10000 })
  const dir = (name) => entry(`${name}/`, new Uint8Array(0), { attributes: 0o40755 * 0x10000 })
  // As Electron's macOS zip holds its framework: links through Versions/Current before it is one.
  const framework = archive([
    dir('F.framework'),
    link('F.framework/F', 'Versions/Current/F'),
    link('F.framework/Resources', 'Versions/Current/Resources'),
    dir('F.framework/Versions'),
    dir('F.framework/Versions/A'),
    entry('F.framework/Versions/A/F', utf8('binary'), { attributes: 0o100755 * 0x10000 }),
    entry('F.framework/Versions/A/Resources/Info.plist', utf8('<plist/>')),
    link('F.framework/Versions/Current', 'A'),
  ])
  it("takes a macOS framework's links with symlinkChains, as stored, and refuses them without", async () => {
    await assert.rejects(unzip(framework), /"F\.framework\/Versions\/Current" is already a directory, so it cannot be a symlink/u)
    const entries = await unzip(framework, { symlinkChains: true })
    assert.deepEqual(entries.filter((e) => e.type === 'symlink').map((e) => [e.name, e.linkname]), [
      ['F.framework/F', 'Versions/Current/F'], ['F.framework/Resources', 'Versions/Current/Resources'], ['F.framework/Versions/Current', 'A'],
    ])
    assert.equal(entries.length, 8)
  })
  it('refuses, once every entry is read, a chain that leads out, through a file, or round', async () => {
    await assert.rejects(unzip(archive([link('a/b/c', '../../x'), link('l', 'a/b/c/../..')]), { symlinkChains: true }), /^ArchiveError: symlink "l" leads outside the archive through the symlinks it passes$/u)
    await assert.rejects(unzip(archive([link('l', 'f/x'), entry('f', utf8('x'))]), { symlinkChains: true }), /the target of symlink "l" passes through "f", which is not a directory/u)
    await assert.rejects(unzip(archive([link('a', 'b'), link('b', 'a')]), { symlinkChains: true }), /symlink "a" leads through a loop of symlinks/u)
    await assert.rejects(unzip(archive([link('d', 'e'), entry('d/x', utf8('x'))]), { symlinkChains: true }), /"d\/x" is inside "d", which is not a directory/u)
    await assert.rejects(unzip(archive([entry('d/x', utf8('x')), link('d', 'e')]), { symlinkChains: true }), /"d" is already a directory, so it cannot be a symlink/u)
  })
  it('takes symlinkChains as a boolean, and from unzip() alone', async () => {
    await assert.rejects(unzip(framework, { symlinkChains: 'yes' }), /symlinkChains yes is not a boolean/u)
    await assert.rejects(Array.fromAsync(unzipStream(framework, { symlinkChains: true })), /symlinkChains is taken by unzip\(\) alone, which answers no entry before every one is read/u)
    await assert.rejects(Array.fromAsync(unzipStream(framework, { symlinkChains: false })), /cannot be a symlink/u)
  })
})

describe('a leading slash, where asked for', () => {
  it('drops one with leadingSlash, keeping it in storedName, and refuses it without', async () => {
    const dir = (name) => entry(name, new Uint8Array(0), { attributes: 0o40755 * 0x10000 })
    const slashed = archive([dir('/'), entry('/a', utf8('x')), dir('/d/'), entry('/d/b', utf8('y')), entry('c', utf8('z'))])
    await assert.rejects(unzip(slashed), /entry name "\/" is absolute/u)
    await assert.rejects(unzip(archive([entry('/a', utf8('x'))]), { leadingSlash: false }), /entry name "\/a" is absolute/u)
    const entries = await unzip(slashed, { leadingSlash: true })
    assert.deepEqual(entries.map((e) => [e.storedName, e.name, e.type]), [['/', '.', 'directory'], ['/a', 'a', 'file'], ['/d/', 'd', 'directory'], ['/d/b', 'd/b', 'file'], ['c', 'c', 'file']])
    assert.deepEqual(await Array.fromAsync(unzipStream(slashed, { leadingSlash: true })), entries)
  })
  it('refuses with it what is unsafe or absolute still, and two names that are one', async () => {
    const refused = (entries, message) => assert.rejects(unzip(archive(entries), { leadingSlash: true }), message)
    await refused([entry('//server/share/a', utf8('x'))], /has an empty segment/u)
    await refused([entry('/../a', utf8('x'))], /has a \.\. segment/u)
    await refused([entry('/C:/a', utf8('x'))], /starts with a drive letter/u)
    await refused([entry('/l', utf8('/etc'), { attributes: 0o120777 * 0x10000 })], /symlink target of "l" "\/etc" is absolute/u)
    await refused([entry('a', utf8('x')), entry('/a', utf8('y'))], /duplicate entry "a" differs in data/u)
    await assert.rejects(unzip(archive([entry('a', utf8('x'))]), { leadingSlash: 1 }), /leadingSlash 1 is not a boolean/u)
  })
})

describe('what it refuses', () => {
  const x = () => entry('a', utf8('x'))
  const refused = [
    ['not bytes', () => 'zip', /the archive is not a Uint8Array/u],
    ['too little for an end record', () => new Uint8Array(21), /no end of central directory record/u],
    ['an archive cut short', () => archive([x()]).subarray(0, -1), /no end of central directory record/u],
    ['bytes after the end record', () => concat([archive([x()]), utf8('junk')]), /no end of central directory record/u],
    ['a comment length that lies', () => archive([x()], { end: { commentLength: 3 } }), /no end of central directory record/u],
    ['a second disk', () => archive([x()], { end: { disk: 1 } }), /the archive spans several disks/u],
    ['an entry on another disk', () => archive([entry('a', utf8('x'), { disk: 1 })]), /the archive spans several disks/u],
    ['a count that disagrees with the total', () => archive([x()], { end: { total: 2 } }), /the archive spans several disks/u],
    ['a central directory of the wrong size', () => archive([x()], { end: { size: 10 } }), /the central directory does not end at the end record/u],
    ['a central directory that starts elsewhere', () => archive([x()], { end: { start: 0 } }), /the central directory does not end at the end record/u],
    ['more entries counted than present', () => archive([x()], { end: { count: 2, total: 2 } }), /no central directory entry where one is counted at byte 79/u],
    ['fewer entries counted than present', () => archive([x(), entry('b', utf8('y'))], { end: { count: 1, total: 1, size: 47 + 2 } }), /the central directory does not end at the end record/u],
    ['a zip64 end record locator', () => archive([x()], { before: record([[4, 0x07064b50], [4, 0], [4, 0], [4, 0], [4, 1]]) }), /zip64 is not supported/u],
    ['a zip64 count', () => archive([x()], { end: { count: 0xffff, total: 0xffff } }), /zip64 is not supported/u],
    ['a zip64 size in an entry', () => archive([entry('a', utf8('x'), { usize: 0xffffffff })]), /zip64 is not supported/u],
    ['a zip64 extra field', () => archive([entry('a', utf8('x'), { extra: record([[2, 1], [2, 0]]) })]), /zip64 is not supported/u],
    ['an encrypted entry', () => archive([entry('a', utf8('x'), { flags: 1 })]), /an entry is encrypted/u],
    ['a local header with other flags', () => archive([entry('a', utf8('x'), { localFlags: 1 })]), /the local header has different flags at byte 0/u],
    ['a local header with a descriptor bit the central directory lacks', () => archive([entry('a', utf8('x'), { localFlags: 8, localCrc: 0, localCsize: 0, localUsize: 0, descriptor: record([[4, crc32(utf8('x'))], [4, 1], [4, 1]]) })]), /the local header has different flags/u],
    ['a local header with another time', () => archive([entry('a', utf8('x'), { localTime: 1 })]), /the local header has a different time/u],
    ['a local header with another extended timestamp, which unzip sets', () => archive([entry('a', utf8('x'), { extra: ut(T + 1), centralExtra: ut(T) })]), /the local header has a different extended timestamp at byte 0/u],
    ['a local header whose last extended timestamp is another', () => archive([entry('a', utf8('x'), { extra: concat([ut(T), ut(T + 1)]), centralExtra: ut(T) })]), /the local header has a different extended timestamp at byte 0/u],
    ['a compression method it does not have', () => archive([entry('a', utf8('x'), { method: 12, localMethod: 12 })]), /compression method 12 is not stored or deflate/u],
    ['a local header naming another entry', () => archive([entry('a', utf8('x'), { localName: utf8('b') })]), /the local header names a different entry/u],
    ['a local header with another method', () => archive([entry('a', utf8('x'), { localMethod: 8 })]), /the local header has a different compression method/u],
    ['a local header with another size', () => archive([entry('a', utf8('x'), { localUsize: 2 })]), /the local header disagrees with the central directory/u],
    ['a local header with another CRC', () => archive([entry('a', utf8('x'), { localCrc: 1 })]), /the local header disagrees with the central directory/u],
    ['a data descriptor that disagrees', () => archive([entry('a', utf8('x'), { flags: 8, descriptor: record([[4, 1], [4, 1], [4, 1]]) })]), /the data descriptor disagrees with the central directory/u],
    ['a stored entry with two sizes', () => archive([entry('a', utf8('xy'), { body: utf8('x'), localCsize: 1, csize: 1 })]), /a stored entry has two sizes/u],
    ['data that does not match its CRC', () => archive([entry('a', utf8('x'), { crc: 1, localCrc: 1 })]), /the data does not match its CRC-32/u],
    ['a directory with data', () => archive([entry('d/', utf8('x'), { attributes: 0o40755 * 0x10000 })]), /directory "d\/" has data/u],
    ['a directory by its mode but not its name', () => archive([entry('d', new Uint8Array(0), { attributes: 0o40755 * 0x10000 })]), /"d" is a directory by its mode but not by its name/u],
    ['a directory by its name but not its mode', () => archive([entry('d/', new Uint8Array(0), { attributes: 0o100644 * 0x10000 })]), /"d\/" is a directory by its name but not by its mode/u],
    ['a directory by its attributes but not its name', () => archive([entry('d', new Uint8Array(0), { attributes: 0x10 })]), /"d" is a directory by its attributes but not by its name/u],
    ['a mode it does not read', () => archive([entry('c', new Uint8Array(0), { attributes: 0o20644 * 0x10000 })]), /the mode of "c" \(20644\) is not one this package reads/u],
    ['a symlink pointing out', () => archive([entry('l', utf8('../x'), { attributes: 0o120777 * 0x10000 })]), /symlink "l" points outside the archive/u],
    ['a symlink target that is not UTF-8', () => archive([entry('l', Uint8Array.from([0xff]), { attributes: 0o120777 * 0x10000 })]), /symlink target is not valid UTF-8/u],
    ['a name that is not UTF-8', () => archive([entry('x', utf8('x'), { rawName: Uint8Array.from([0xff]) })]), /entry name is not valid UTF-8/u],
    ['an absolute name', () => archive([entry('/a', utf8('x'))]), /entry name "\/a" is absolute/u],
    ['a name on a Windows drive', () => archive([entry('C:/a', utf8('x'))]), /entry name "C:\/a" starts with a drive letter/u],
    ['a name on a Windows drive behind a dot segment', () => archive([entry('./C:/a', utf8('x'))]), /entry name "\.\/C:\/a" starts with a drive letter/u],
    ['a symlink to a Windows drive', () => archive([entry('l', utf8('C:/x'), { attributes: 0o120777 * 0x10000 })]), /symlink target of "l" "C:\/x" starts with a drive letter/u],
    ['a name that climbs out', () => archive([entry('../a', utf8('x'))]), /has a \.\. segment/u],
    ['a name with a backslash', () => archive([entry('a\\b', utf8('x'))]), /control or formatting character, or a backslash/u],
    ['a name twice as a different entry', () => archive([x(), entry('a', utf8('y'))]), /duplicate entry "a" differs in data/u],
    ['an entry inside a file', () => archive([x(), entry('a/b', utf8('y'))]), /"a\/b" is inside "a", which is not a directory/u],
    ['an invalid DOS time', () => archive([entry('a', utf8('x'), { date: (40 << 9) | (13 << 5) | 1 })]), /an entry has an invalid DOS time/u],
    ['a DOS time without a date', () => archive([entry('a', utf8('x'), { date: 0, time: 1 })]), /an entry has an invalid DOS time/u],
    ['an extra field past its room', () => archive([entry('a', utf8('x'), { extra: record([[2, 0x5455], [2, 9], [1, 1]]) })]), /an extra field runs past its room/u],
    ['an extended timestamp cut short', () => archive([entry('a', utf8('x'), { extra: record([[2, 0x5455], [2, 1], [1, 1]]) })]), /an extended timestamp is cut short/u],
    ['an extended timestamp cut short in the local header', () => archive([entry('a', utf8('x'), { extra: record([[2, 0x5455], [2, 1], [1, 1]]), centralExtra: ut(T) })]), /an extended timestamp is cut short at byte 0/u],
    ['an extended timestamp cut short ahead of a whole one', () => archive([entry('a', utf8('x'), { extra: concat([record([[2, 0x5455], [2, 1], [1, 1]]), ut(T)]) })]), /an extended timestamp is cut short/u],
    // unzip takes the name in this field over the one in the header when its
    // CRC-32 matches that header name, so the name checked here is not the
    // name extracted. Every name here is UTF-8 already, so it can only differ.
    ['a second name in a Unicode path extra field', () => archive([entry('safe', utf8('x'), { extra: unicodePath('safe', '../evil') })]), /an entry carries a second name in a Unicode path extra field/u],
    ['a DOS time that is no time, under an extended timestamp', () => archive([entry('a', utf8('x'), { extra: ut(T), time: 0xffff })]), /an entry has an invalid DOS time/u],
  ]
  for (const [what, bytes, message] of refused) {
    it(`refuses ${what}`, async () => {
      await assert.rejects(unzip(bytes()), message)
    })
  }
  it('refuses an extra field cut inside its header at the record that holds it', async () => {
    for (const length of [1, 2, 3]) {
      const cut = new Uint8Array(length)
      // Two local entries of 32 bytes, then the first central record of 47.
      await assert.rejects(unzip(archive([x(), entry('b', utf8('y'), { centralExtra: cut })])), /^ArchiveError: an extra field runs past its room at byte 111$/u)
      await assert.rejects(unzip(archive([x(), entry('b', utf8('y'), { extra: cut, centralExtra: new Uint8Array(0) })])), /^ArchiveError: an extra field runs past its room at byte 32$/u)
    }
  })
  it('refuses a comment holding a second archive, which unzip and others read instead', async () => {
    const base = archive([x()]).length
    const other = entry('a', utf8('y'), { offset: base })
    const second = archive([other], { end: { start: base + other.local.length } })
    // Whether the second one's own comment ends the archive, or falls a byte short of it
    await assert.rejects(unzip(archive([x()], { end: { comment: second } })), /bytes belong to no entry at byte 0/u)
    const short = archive([x()], { end: { comment: concat([second, utf8('\n')]) } })
    await assert.rejects(unzip(short), /no end of central directory record/u)
    await assert.rejects(Array.fromAsync(unzipStream(new Blob([short]))), /no end of central directory record/u)
  })
  it('refuses bytes that belong to no entry, and entries that overlap', async () => {
    await assert.rejects(unzip(archive([x()], { gap: new Uint8Array(1) })), /bytes belong to no entry at byte 32/u)
    await assert.rejects(unzip(archive([entry('a', utf8('x'), { offset: 1 })])), /bytes belong to no entry at byte 0/u)
    await assert.rejects(unzip(archive([x(), entry('b', utf8('y'), { offset: 0 })])), /two entries overlap at byte 32/u)
    await assert.rejects(unzip(archive([x()]).with(0, 0)), /no local header where the central directory points at byte 0/u)
  })
  it('refuses a size its data could not inflate to, before inflating anything', async () => {
    // Deflate makes at most 1032 bytes of each: one past that is refused as
    // declared; right at it, the data is read, and comes up short.
    const body = await deflate(utf8('x'))
    const declaring = (usize) => archive([entry('a', utf8('x'), { body, method: 8, usize, localUsize: usize })])
    await assert.rejects(unzip(declaring(body.length * 1032 + 1)), /an entry declares more than its data can inflate to/u)
    await assert.rejects(unzip(declaring(body.length * 1032)), /an entry inflates to less than its declared size/u)
  })
  it('refuses deflated data that does not inflate, or inflates to another size', async () => {
    const data = new Uint8Array(3000).fill(0x62)
    const body = await deflate(data)
    await assert.rejects(unzip(archive([entry('a', data, { body: body.map((b) => b ^ 0xff), method: 8 })])), /an entry does not inflate/u)
    await assert.rejects(unzip(archive([entry('a', data, { body, method: 8, usize: 2999, localUsize: 2999 })])), /an entry inflates to more than its declared size/u)
    await assert.rejects(unzip(archive([entry('a', data, { body, method: 8, usize: 3001, localUsize: 3001 })])), /an entry inflates to less than its declared size/u)
  })
  it('refuses entries that come to more than the limit, at the central record that crosses it', async () => {
    const data = new Uint8Array(3000).fill(0x62)
    const body = await deflate(data)
    const bytes = archive([entry('a', utf8('x')), entry('b', data, { body, method: 8 }), entry('l', utf8('a'), { attributes: 0o120777 * 0x10000 })])
    // Three local records, then the first central record of 47 bytes.
    const second = 32 + 31 + body.length + 32 + 47
    await assert.rejects(unzip(bytes, { limit: 3001 }), (error) => error instanceof ArchiveError && error.limited && error.message === `the entries come to more than 3001 bytes at byte ${second + 47}`)
    await assert.rejects(unzip(bytes, { limit: 3000 }), (error) => error instanceof ArchiveError && error.offset === second)
    await assert.rejects(unzip(bytes, { limit: 0 }), /the entries come to more than 0 bytes/u)
  })
  it('refuses past the limit before inflating anything', async () => {
    // A few bytes that declare 4 GiB and would not inflate at all: the
    // declared size is refused, and nothing gets as far as the data. With
    // no limit, two bytes cannot inflate to 4 GiB anyway, and that alone
    // is refused, before room is made for it.
    const bomb = entry('a', utf8('x'), { body: Uint8Array.from([0xff, 0xff]), method: 8, usize: 0xfffffffe, localUsize: 0xfffffffe })
    await assert.rejects(unzip(archive([bomb]), { limit: 1 << 30 }), /the entries come to more than 1073741824 bytes/u)
    await assert.rejects(unzip(archive([bomb])), /an entry declares more than its data can inflate to at byte 33/u)
  })
  it('refuses a limit that is not a whole number of bytes', async () => {
    for (const limit of [Number.NaN, -1, 1.5, -Infinity, '10', null, 10n]) {
      await assert.rejects(unzip(archive([]), { limit }), /^ArchiveError: limit .+ is not a whole number of bytes$/u)
    }
  })
  it('throws ArchiveError with the offset', async () => {
    // The offset of the second entry's central record: two local entries
    // of 32 bytes, then the first central record of 47.
    await assert.rejects(unzip(archive([x(), entry('a', utf8('y'))])), (error) => error instanceof ArchiveError && error.offset === 111)
  })
})
