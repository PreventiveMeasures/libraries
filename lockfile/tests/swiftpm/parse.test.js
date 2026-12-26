import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { LockfileError, parsePackageResolved } from '../../swiftpm.js'
import { plain, refusal } from '../helpers.js'
import { encode, readPin } from './write.js'

const HASH = 'a83bcc1eb645238502fa7c4471445697b0bf0c316057bdde9bfb30d907d2232c'
const REV = 'e3da04078777e6a1b72ce19981fbd6539b0847d8'
const LOG_URL = 'https://github.com/apple/swift-log.git'

// A Package.resolved of a value: of version 1 with `: ` after a key, and of 2
// and 3 with ` : `.
const file = (value, colon = ' : ') => `${encode(value, colon)}\n`
const v1 = (pins) => file({ object: { pins }, version: 1 }, ': ')
const v2 = (pins) => file({ pins, version: 2 })
const v3 = (pins, originHash = HASH) => file({ originHash, pins, version: 3 })

const legacy = ({ state, ...fields } = {}) => ({ package: 'swift-log', repositoryURL: LOG_URL, ...fields, state: { branch: null, revision: REV, version: '1.6.1', ...state } })
const pin = (fields) => ({ identity: 'swift-log', kind: 'remoteSourceControl', location: LOG_URL, state: { revision: REV, version: '1.6.1' }, ...fields })
const registry = (fields) => ({ identity: 'mona.LinkedList', kind: 'registry', location: '', state: { version: '1.2.0' }, ...fields })

const V2 = v2([pin()])

const refuses = (text, message, where, options) => assert.rejects(() => parsePackageResolved(text, options), refusal(message, where))

describe('the layout SwiftPM writes', () => {
  it('reads each version as written', async () => {
    assert.equal((await parsePackageResolved(v1([legacy()]))).version, 1)
    assert.equal((await parsePackageResolved(V2)).version, 2)
    assert.deepEqual(plain(await parsePackageResolved(v3([pin()]))), {
      version: 3,
      originHash: HASH,
      pins: { 'swift-log': readPin({ identity: 'swift-log', location: LOG_URL, version: '1.6.1', revision: REV }) },
    })
  })

  // The first line the file has otherwise, and what SwiftPM writes there.
  const otherwise = (version, line, expected, found) => {
    const writer = version === 1 ? 'TSCBasic\'s JSON' : 'JSONEncoder'
    return `expected ${JSON.stringify(expected)}, as SwiftPM writes version ${version} with ${writer}, found ${JSON.stringify(found)} at line ${line}`
  }

  it('refuses the separator of the other writer, of the version the file says', async () => {
    await refuses(file({ object: { pins: [legacy()] }, version: 1 }), otherwise(1, 2, '  "object": {', '  "object" : {'))
    await refuses(file({ pins: [pin()], version: 2 }, ': '), otherwise(2, 2, '  "pins" : [', '  "pins": ['))
    await refuses(V2.replace('"kind" : ', '"kind": '), otherwise(2, 5, '      "kind" : "remoteSourceControl",', '      "kind": "remoteSourceControl",'))
  })

  it('refuses what is not JSON, and JSON laid out otherwise', async () => {
    for (const text of ['', V2.replace('"version" : 2', '"version" : 2,'), `${V2.trimEnd()},\n`, `${V2}{}\n`, V2.replace('"version" : 2', '"version" : 02')]) {
      await assert.rejects(() => parsePackageResolved(text), (error) => error instanceof LockfileError && error.message.startsWith('not JSON: '))
    }
    const compact = JSON.stringify({ pins: [pin()], version: 2 })
    await refuses(compact, otherwise(2, 1, '{', `${compact.slice(0, 200)}\u2026`))
    await refuses(JSON.stringify({ pins: [pin()], version: 2 }, null, 4), otherwise(2, 2, '  "pins" : [', '    "pins": ['))
    await refuses(V2.replace('"version" : 2', '"version" : 2.0'), otherwise(2, 13, '  "version" : 2', '  "version" : 2.0'))
    await refuses('[\n  1\n]\n', 'expected a mapping, found a sequence')
  })

  it('refuses a character no line SwiftPM writes has, and line ends of two kinds', async () => {
    await refuses(`\uFEFF${V2}`, 'U+FEFF is not allowed at line 1')
    await refuses(V2.replace('  "pins"', '\t"pins"'), 'U+0009 is not allowed at line 2')
    await refuses(V2.replace('\n', '\r\n'), 'a LF line end, after CRLF ones at line 2')
  })

  it('takes the end of the file at the last "}", or line ends after it', async () => {
    for (const end of ['', '\n', '\n\n']) assert.equal((await parsePackageResolved(`${V2.trimEnd()}${end}`)).version, 2)
    await refuses(`${V2.trimEnd()}\n \n`, 'expected the end of the file, as SwiftPM writes version 2 with JSONEncoder, found " " at line 15')
  })

  it('refuses keys out of order or twice', async () => {
    const swapped = V2.replace('"identity" : "swift-log",\n      "kind" : "remoteSourceControl"', '"kind" : "remoteSourceControl",\n      "identity" : "swift-log"')
    await refuses(swapped, otherwise(2, 4, '      "identity" : "swift-log",', '      "kind" : "remoteSourceControl",'))
    const twice = V2.replace('"kind" : "remoteSourceControl"', '"identity" : "swift-log"')
    await refuses(twice, otherwise(2, 5, `      "location" : "${LOG_URL}",`, '      "identity" : "swift-log",'))
  })

  it('refuses escapes but of " and \\, and what JSON.stringify would not write', async () => {
    await refuses(V2.replace('https://github.com/', 'https:\\/\\/github.com\\/'), otherwise(2, 6, `      "location" : "${LOG_URL}",`, '      "location" : "https:\\/\\/github.com\\/apple/swift-log.git",'))
    const branch = (raw) => v2([pin({ state: { branch: 'main', revision: REV } })]).replace('"main"', raw)
    assert.equal((await parsePackageResolved(branch(String.raw`"a\"b"`))).pins['swift-log'].branch, 'a"b')
    await refuses(branch(String.raw`"a\nb"`), '"a\\nb" escapes a control or a lone surrogate, which SwiftPM writes in no field', 'pins[0].state.branch')
    await refuses(branch(String.raw`"\ud800"`), '"\\ud800" escapes a control or a lone surrogate, which SwiftPM writes in no field', 'pins[0].state.branch')
    await refuses(branch('"\\u0061"'), otherwise(2, 8, '        "branch" : "a",', '        "branch" : "\\u0061",'))
  })

  it('refuses no pins, written as TSCBasic writes an empty array, as SwiftPM removes the file instead', async () => {
    await refuses('{\n  "pins" : [\n\n  ],\n  "version" : 2\n}\n', 'no pins, where SwiftPM removes the file instead', 'pins')
    await refuses('{\n  "object": {\n    "pins": [\n\n    ]\n  },\n  "version": 1\n}\n', 'no pins, where SwiftPM removes the file instead', 'object.pins')
    await refuses('{\n  "pins" : [],\n  "version" : 2\n}\n', otherwise(2, 2, '  "pins" : [', '  "pins" : [],'))
  })

  it('refuses a container deeper than any SwiftPM writes', async () => {
    await refuses(v2([pin({ state: { revision: REV, version: { a: { b: {} } } } })]), 'nested more than 5 deep, as no Package.resolved is', 'pins[0].state.version.a')
  })
})

describe('the top of the file', () => {
  it('refuses a version this reader does not read', async () => {
    await refuses(file({ pins: [pin()], version: 4 }), 'expected 1, 2 or 3, found the number 4', 'version')
    await refuses(file({ pins: [pin()], version: '2' }), 'expected 1, 2 or 3, found the string "2"', 'version')
    await refuses(file({ pins: [pin()] }), 'expected 1, 2 or 3, found nothing', 'version')
  })

  it('refuses a field of another version, or none SwiftPM writes', async () => {
    await refuses(file({ originHash: HASH, pins: [pin()], version: 2 }), 'unsupported field "originHash"')
    await refuses(file({ object: { pins: [legacy()] }, pins: [legacy()], version: 1 }, ': '), 'unsupported field "pins"')
    await refuses(file({ object: { pins: [legacy()] }, x: 1, version: 1 }, ': '), 'unsupported field "x"')
  })

  it('holds originHash of version 3 to a sha256 in lowercase hex, which SwiftPM always writes', async () => {
    await refuses(v3([pin()], HASH.toUpperCase()), `"${HASH.toUpperCase()}" is not a sha256 in lowercase hex, as SwiftPM writes originHash`, 'originHash')
    await refuses(file({ pins: [pin()], version: 3 }), 'expected a string, found nothing', 'originHash')
  })
})

describe('a repository\'s pin', () => {
  it('a version, a branch, or the commit alone', async () => {
    const { pins } = await parsePackageResolved(v2([pin({ identity: 'a', location: 'https://x.org/a', state: { branch: 'release/1.x', revision: REV } }), pin(), pin({ identity: 'z', location: 'https://x.org/z', state: { revision: REV } })]))
    assert.deepEqual(Object.values(pins).map(({ version, branch, revision }) => [version, branch, revision]), [[undefined, 'release/1.x', REV], ['1.6.1', undefined, REV], [undefined, undefined, REV]])
  })

  it('refuses a branch and a version both, and no revision', async () => {
    await refuses(v2([pin({ state: { branch: 'main', revision: REV, version: '1.6.1' } })]), 'a branch and a version both, where SwiftPM writes one or neither', 'pins[0].state')
    await refuses(v2([pin({ state: { version: '1.6.1' } })]), 'expected a string, found nothing', 'pins[0].state.revision')
    await refuses(v1([legacy({ state: { branch: 'main' } })]), 'a branch and a version both, where SwiftPM writes one or neither', 'object.pins[0].state')
  })

  it('refuses a revision that is not a full hash, in lowercase', async () => {
    await refuses(v2([pin({ state: { revision: REV.slice(0, 7) } })]), '"e3da040" is not a full commit hash, as SwiftPM writes the commit it checked out', 'pins[0].state.revision')
    await refuses(v2([pin({ state: { revision: REV.toUpperCase() } })]), `"${REV.toUpperCase()}" is not a full commit hash, as SwiftPM writes the commit it checked out`, 'pins[0].state.revision')
  })

  it('refuses null, which SwiftPM writes of version 1 alone', async () => {
    await refuses(v2([pin({ state: { branch: null, revision: REV } })]), 'expected a string, found null', 'pins[0].state.branch')
    await refuses(v2([pin({ originalLocation: null })]), 'SwiftPM writes where a package was looked up from of a registry\'s package alone', 'pins[0].originalLocation')
  })

  it('holds a branch to a name git takes for one', async () => {
    for (const branch of ['main', 'release/1.x', '8d9834a', 'a"b']) assert.equal((await parsePackageResolved(v2([pin({ state: { branch, revision: REV } })]))).pins['swift-log'].branch, branch)
    for (const branch of ['HEAD~1', '-x', 'a..b', 'a b', 'a/', 'x.lock']) await refuses(v2([pin({ state: { branch, revision: REV } })]), `"${branch}" is not a branch or tag name git takes`, 'pins[0].state.branch')
    await refuses(v2([pin({ state: { branch: '', revision: REV } })]), 'expected a non-empty string', 'pins[0].state.branch')
  })

  it('holds a version to the form TSCUtility.Version writes', async () => {
    for (const version of ['0.0.0', '1.2.3-beta.1', '1.2.3-beta.01', '1.2.3+build.5', '1.2.3-', '1.2.3-a-b+c-d', '9007199254740991.0.0']) {
      assert.equal((await parsePackageResolved(v2([pin({ state: { revision: REV, version } })]))).pins['swift-log'].version, version)
    }
    for (const version of ['1.2', 'v1.2.3', '01.2.3', '1.2.3-be_ta', '1.2.3+a+b', ' 1.2.3', '1.2.3.4', '9007199254740992.0.0', '1.2.\u0663']) {
      await refuses(v2([pin({ state: { revision: REV, version } })]), `"${version}" is not a version as SwiftPM writes one`, 'pins[0].state.version')
    }
  })

  it('refuses originalLocation, which SwiftPM writes of a registry\'s package alone', async () => {
    await refuses(v2([pin({ originalLocation: LOG_URL })]), 'SwiftPM writes where a package was looked up from of a registry\'s package alone', 'pins[0].originalLocation')
  })

  it('refuses a repository by its path, which reads on one machine alone', async () => {
    await refuses(v2([pin({ kind: 'localSourceControl', location: '/src/swift-log' })]), 'a repository on the machine that wrote the lockfile, by its path, which reads on that machine alone', 'pins[0].kind')
    await refuses(v1([legacy({ repositoryURL: '/src/swift-log' })]), '"/src/swift-log" is a repository on the machine that wrote the lockfile, by its path, which reads on that machine alone', 'object.pins[0].repositoryURL')
    await refuses(v2([pin({ location: 'file:///src/swift-log' })]), '"file:///src/swift-log" is a repository on the machine that wrote the lockfile, by its path, which reads on that machine alone', 'pins[0].location')
  })

  it('refuses a kind SwiftPM does not write', async () => {
    await refuses(v2([pin({ kind: 'fileSystem' })]), '"fileSystem" is not a kind SwiftPM writes: remoteSourceControl, localSourceControl or registry', 'pins[0].kind')
  })
})

describe('a repository\'s location and identity', () => {
  const at = async (location, identity) => (await parsePackageResolved(v2([pin({ identity, location })]))).pins[identity]

  it('the last component, but a "/" that ends it, less ".git", in lowercase', async () => {
    assert.equal((await at('https://github.com/Apple/Swift-Log.git', 'swift-log')).location, 'https://github.com/Apple/Swift-Log.git')
    assert.equal((await at('https://github.com/apple/swift-log/', 'swift-log')).identity, 'swift-log')
    assert.equal((await at('https://github.com/apple/swift-log.git/', 'swift-log')).identity, 'swift-log')
    assert.equal((await at('https://github.com/apple/swift-log.GIT', 'swift-log.git')).identity, 'swift-log.git')
    assert.equal((await at('git@github.com:apple/swift-log.git', 'swift-log')).identity, 'swift-log')
    assert.equal((await at('ssh://git@github.com/apple/swift-log', 'swift-log')).identity, 'swift-log')
    assert.equal((await at('github.com:swift-log', 'github.com:swift-log')).identity, 'github.com:swift-log')
  })

  it('refuses another identity, as a mirror of another name has SwiftPM write', async () => {
    const otherIdentity = (identity) => `"${identity}" is not the identity of its location, "swift-log": SwiftPM writes one of another where a mirror of another name is configured, and without the mirror finds the package no pin`
    await refuses(v2([pin({ identity: 'swift-log-mirror' })]), otherIdentity('swift-log-mirror'), 'pins[0].identity')
    await refuses(v2([pin({ identity: 'Swift-Log', location: 'https://github.com/apple/Swift-Log' })]), otherIdentity('Swift-Log'), 'pins[0].identity')
  })

  it('refuses a location of no last component', async () => {
    await refuses(v2([pin({ identity: 'x', location: 'https://github.com/apple/.git' })]), '"https://github.com/apple/.git" has no last component, of which SwiftPM makes a package\'s identity', 'pins[0].identity')
    await refuses(v1([legacy({ repositoryURL: 'https://github.com/apple//' })]), '"https://github.com/apple//" has no last component, of which SwiftPM makes a package\'s identity', 'object.pins[0].repositoryURL')
  })

  it('refuses what is not a URL of a host, ASCII and of no backslash', async () => {
    const refused = {
      'github.com/apple/swift-log': 'is not a URL of a host that git fetches from: http(s), ssh, git, or user@host:path',
      'https://github.com/apple/swift-log\u0301': 'is not printable ASCII but "\\", of which SwiftPM finds the identity by grapheme clusters, and on Windows by "\\" too',
      'https://github.com\\apple\\swift-log': 'is not printable ASCII but "\\", of which SwiftPM finds the identity by grapheme clusters, and on Windows by "\\" too',
      'c:swift-log': 'is a path on a drive to SwiftPM on Windows, and a host\'s to git elsewhere',
      'https://github.com/apple/swift log': 'is not a repository URL',
      'ssh://-oProxyCommand=x/swift-log': 'has a "-" where git or ssh would read an option',
      'ext::sh -c x': 'is not a repository URL',
      'ext::x/swift-log': 'names a remote helper of git\'s, which is not supported',
    }
    for (const [location, why] of Object.entries(refused)) await refuses(v2([pin({ location })]), `${JSON.stringify(location)} ${why}`, 'pins[0].location')
    await refuses(v2([pin({ location: '' })]), 'expected a non-empty string', 'pins[0].location')
  })
})

describe('a registry\'s pin', () => {
  it('by its identity, at a version, and where it was looked up from', async () => {
    assert.deepEqual(plain((await parsePackageResolved(v2([registry({ originalLocation: 'https://github.com/mona/LinkedList' })]))).pins['mona.LinkedList']),
      readPin({ identity: 'mona.LinkedList', kind: 'registry', originalLocation: 'https://github.com/mona/LinkedList', version: '1.2.0' }))
  })

  it('refuses a location, a branch, a revision, and no version', async () => {
    await refuses(v2([registry({ location: 'https://x.org/a' })]), '"https://x.org/a" where SwiftPM writes "", the location of no registry\'s package', 'pins[0].location')
    await refuses(v2([registry({ state: { revision: REV, version: '1.2.0' } })]), 'SwiftPM writes none of a registry\'s package, which it downloads by its version', 'pins[0].state.revision')
    await refuses(v2([registry({ state: { branch: 'main', version: '1.2.0' } })]), 'SwiftPM writes none of a registry\'s package, which it downloads by its version', 'pins[0].state.branch')
    await refuses(v2([registry({ state: {} })]), 'expected a string, found nothing', 'pins[0].state.version')
    await refuses(v2([registry({ state: { version: '1.2' } })]), '"1.2" is not a version as SwiftPM writes one', 'pins[0].state.version')
    await refuses(v2([registry({ originalLocation: '/src/LinkedList' })]), '"/src/LinkedList" is a repository on the machine that wrote the lockfile, by its path, which reads on that machine alone', 'pins[0].originalLocation')
  })

  it('holds the identity to a registry\'s scope and name', async () => {
    for (const identity of ['a.b', 'mona.Linked_List', 'm-o-n-a.a-b_c', `${'s'.repeat(39)}.${'n'.repeat(100)}`]) assert.ok((await parsePackageResolved(v2([registry({ identity })]))).pins[identity])
    for (const identity of ['mona', 'mona.', '.x', '-mona.x', 'mona-.x', 'mo--na.x', 'mona.x_', 'mona.a__b', 'mona.a.b', 'mo_na.x', `${'s'.repeat(40)}.x`, `s.${'n'.repeat(101)}`, 'm\u00F6na.x']) {
      await refuses(v2([registry({ identity })]), `"${identity}" is not a registry's package, scope.name`, 'pins[0].identity')
    }
  })
})

describe('the pins together', () => {
  const named = (identity) => registry({ identity })

  it('in the order SwiftPM sorts them: by identity, without case', async () => {
    assert.deepEqual(Object.keys((await parsePackageResolved(v2([named('apple.y'), named('Mona.b'), named('mona.C'), named('Zed.x')]))).pins), ['apple.y', 'Mona.b', 'mona.C', 'Zed.x'])
    assert.deepEqual(Object.keys((await parsePackageResolved(v2([named('a.b_c'), named('a.bb')]))).pins), ['a.b_c', 'a.bb'])
    await refuses(v2([named('Zed.x'), named('apple.y')]), '"apple.y" after "Zed.x", where SwiftPM sorts pins by identity, without case', 'pins[1]')
    await refuses(v2([pin(), named('mona.LinkedList')]), '"mona.LinkedList" after "swift-log", where SwiftPM sorts pins by identity, without case', 'pins[1]')
  })

  it('refuses an identity twice, in any case, as SwiftPM tells identities apart', async () => {
    await refuses(v2([named('mona.LinkedList'), named('mona.linkedlist')]), '"mona.linkedlist" is the identity of pins[0] too, as SwiftPM compares identities, without case', 'pins[1]')
    await refuses(v1([legacy(), legacy({ repositoryURL: 'https://gitlab.com/mirror/swift-log' })]), '"swift-log" is the identity of object.pins[0] too, as SwiftPM compares identities, without case', 'object.pins[1]')
  })

  it('by identity, an own key of a Record of no prototype, those of digits alone first, as JavaScript orders them', async () => {
    const repository = (identity) => pin({ identity, location: `https://x.org/${identity}` })
    const { pins } = await parsePackageResolved(v2(['10', '9', '__proto__', 'constructor'].map(repository)))
    assert.equal(Object.getPrototypeOf(pins), null)
    assert.deepEqual(Object.keys(pins), ['9', '10', '__proto__', 'constructor'])
    assert.ok(Object.hasOwn(pins, '__proto__'))
    assert.equal(pins.__proto__.location, 'https://x.org/__proto__')
  })
})

describe('version 1', () => {
  it('a name, and each field of the state, null where none', async () => {
    const resolved = await parsePackageResolved(v1([legacy({ package: 'Logging', state: { branch: 'main', version: null } })]))
    assert.deepEqual(plain(resolved.pins['swift-log']), readPin({ identity: 'swift-log', location: LOG_URL, name: 'Logging', branch: 'main', revision: REV }))
  })

  it('refuses a field left out, and a name of null, which SwiftPM writes of none', async () => {
    await refuses(v1([legacy({ state: { branch: undefined } })]), 'expected a string, found nothing', 'object.pins[0].state.branch')
    await refuses(v1([legacy({ package: null })]), 'expected a string, found null', 'object.pins[0].package')
    await refuses(v1([legacy({ package: undefined })]), 'expected a string, found nothing', 'object.pins[0].package')
    await refuses(v1([legacy({ state: { revision: null } })]), 'expected a string, found null', 'object.pins[0].state.revision')
  })

  it('refuses the fields of version 2', async () => {
    await refuses(v1([pin()]), 'unsupported field "identity"', 'object.pins[0]')
  })

  it('refuses a name that would hide or reorder what is shown of it', async () => {
    for (const name of ['Logging', 'Caf\u00E9', 'swift log', 'A+B']) assert.equal((await parsePackageResolved(v1([legacy({ package: name })]))).pins['swift-log'].name, name)
    for (const [name, shown] of [['Log\u202Eging', 'Log\\u202eging'], ['Log\u200Bging', 'Log\u200Bging'], ['Log\u2028ging', 'Log\\u2028ging']]) {
      await refuses(v1([legacy({ package: name })]), `"${shown}" is not a package's name, of no control, format or line separator character`, 'object.pins[0].package')
    }
    await refuses(v1([legacy({ package: 'Log\uFEFFging' })]), 'U+FEFF is not allowed at line 5')
    await refuses(v1([legacy({ package: 'Log\u0085ging' })]), 'U+0085 is not allowed at line 5')
  })
})

describe('the options', () => {
  it('refuses what is not a string, and an option it does not take', async () => {
    await assert.rejects(() => parsePackageResolved(Buffer.from(V2)), { name: 'TypeError', message: 'expected a string' })
    await assert.rejects(() => parsePackageResolved(V2, { podfile: '' }), { name: 'TypeError', message: 'unknown option "podfile", of manifest' })
    await assert.rejects(() => parsePackageResolved(v3([pin()]), { manifest: 1 }), { name: 'TypeError', message: 'manifest: expected the manifest as a string or a Uint8Array' })
    await assert.rejects(() => parsePackageResolved(v3([pin()]), { manifest: '\uD800' }), { name: 'TypeError', message: 'manifest: expected the manifest as well-formed text, or its bytes' })
  })

  it('hashes the manifest\'s bytes as SwiftPM decodes them: a BOM kept, a byte of no character as U+FFFD', async () => {
    const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
    const bom = Buffer.from('\uFEFF// swift-tools-version:6.0\n')
    assert.equal((await parsePackageResolved(v3([pin()], sha256(bom)), { manifest: bom })).version, 3)
    assert.equal((await parsePackageResolved(v3([pin()], sha256(bom)), { manifest: bom.toString('utf8') })).version, 3)
    const broken = Buffer.from([0x2F, 0x2F, 0xFF, 0xC3, 0x0A])
    const decoded = sha256('//\uFFFD\uFFFD\n')
    assert.equal((await parsePackageResolved(v3([pin()], decoded), { manifest: broken })).version, 3)
    await refuses(v3([pin()], sha256(broken)), `not the sha256 of the manifest given, ${decoded}: the lockfile was written for another manifest, or of more than one`, 'originHash', { manifest: broken })
  })
})
