import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'
import { zip } from '@preventive/archive/zip.js'
import { createClient } from '@preventive/upstream/github.js'
import { createVfs } from '@preventive/vfs'
import { DeptreeError, LockfileError, buildCocoaPodsTree } from '../cocoapods.js'
import { archiveOf } from '../src/cocoapods/archive.js'
import { expandBraces, fnmatch } from '../src/cocoapods/fnmatch.js'
import { installPod, planPod } from '../src/cocoapods/install.js'
import { readPodspec } from '../src/cocoapods/podspec.js'
import { ASI } from './cocoapods-archives.js'
import { ACME, ACME_ARCHIVE, ACME_MAVEN, ACME_MAVEN_ZIP, ACME_ZIP, ALL_LOCK, MIXED_LOCK, OTHER, PODFILE, PODSPEC, acmeZip, coreLock, httpPodspecOf, podspecLock, podspecOf } from './cocoapods-fixture.js'
import { listing } from './listing.js'
import { rawZip, sha1, sha256, stubArchives, stubGitHub, stubTrunk } from './registry.js'

// No spec repo of CocoaPods' own on this machine answers for the stubs.
process.env.CP_REPOS_DIR = join(tmpdir(), `deptree-cocoapods-test-${process.pid}-none`)

const HOST = Object.freeze({ cocoapods: '1.16.2', os: 'linux' })
const DARWIN = Object.freeze({ ...HOST, os: 'darwin' })

// Trunk with `podspec` for Acme 1.2.0 and `others`, and GitHub with the
// repo, its default branch ahead of the commits of `history`. Returns what
// each was asked.
function stubPods({ podspec = PODSPEC, history = [ACME.commit], others = {} } = {}) {
  const github = stubGitHub({ 'acme/acme': { id: 1, ...ACME, history } })
  const trunk = stubTrunk({ 'Acme@1.2.0': podspec, ...others })
  return { github, trunk }
}

const buildWith = (options) => buildCocoaPodsTree({ host: HOST, github: createClient({ token: null }), ...options })

// Acme by the lockfile of its `podspec`, where both are as stubPods has them.
async function build({ podspec, history, ...options } = {}) {
  stubPods({ podspec, history })
  return await buildWith({ lockfile: coreLock(podspec), ...options })
}

// Acme by an :http source, its archives where GitHub and Maven Central have
// them; `calls` is which was asked for.
const ZIP = await acmeZip()
async function download(podspec, options = {}) {
  stubTrunk({ 'Acme@1.2.0': podspec })
  const calls = stubArchives({ [ACME_ARCHIVE]: ACME.tarball, [ACME_ZIP]: ZIP, [ACME_MAVEN]: ACME.tarball, [ACME_MAVEN_ZIP]: ZIP })
  return { ...await buildWith({ lockfile: coreLock(podspec), ...options }), calls }
}

// Acme refused for where it is from, and with `partial` skipped for it, with
// GitHub asked nothing.
async function refusesSource(podspec, message, what) {
  const calls = stubPods({ podspec })
  await assert.rejects(buildWith({ lockfile: coreLock(podspec) }), (error) => error instanceof DeptreeError && error.where === 'pods["Acme"]' && message.test(error.message), what)
  const { vfs, skipped } = await buildWith({ lockfile: coreLock(podspec), partial: true })
  assert.deepEqual(listing(vfs), {}, what)
  assert.deepEqual(skipped.map(({ name, version }) => `${name} ${version}`), ['Acme 1.2.0'], what)
  assert.match(skipped[0].reason, message, what)
  assert.deepEqual(calls.github, [], what)
}

// A pod by :path alone.
const LOCAL_LOCK = `PODS:\n  - Local (0.1.0)\n\nDEPENDENCIES:\n  - Local (from \`../Local\`)\n\nEXTERNAL SOURCES:\n  Local:\n    :path: "../Local"\n\nSPEC CHECKSUMS:\n  Local: ${'f'.repeat(40)}\n\nCOCOAPODS: 1.16.2\n`

// What CocoaPods 1.16.2 leaves of the repo in Pods/Acme for Acme/Core:
// the download cleaned for every spec, then for Core, its source files
// made read-only. `Sources/Cor` is kept as it is at the start of a used
// file's path, and `foo.` as it ends in a dot.
const CORE = {
  Pods: 'dir 755',
  'Pods/Acme': 'dir 755',
  'Pods/Acme/Acme.modulemap': '644 framework module Acme {}\n',
  'Pods/Acme/LICENSE': '644 MIT\n',
  'Pods/Acme/README.md': '644 # Acme\n',
  'Pods/Acme/Sources': 'dir 755',
  'Pods/Acme/Sources/Cor': '644 prefix\n',
  'Pods/Acme/Sources/Core': 'dir 755',
  'Pods/Acme/Sources/Core/Acme.h': '444 #import <Foundation/Foundation.h>\n',
  'Pods/Acme/Sources/Core/Acme.m': '444 #import "Acme.h"\n',
  'Pods/Acme/Sources/Core/Acme.swift': '444 public enum Acme {}\n',
  'Pods/Acme/Sources/Core/Exec.c': '555 int acme(void) { return 1; }\n',
  'Pods/Acme/foo.': '644 dot\n',
}

// Acme/Core of an archive of the repo that is not flattened, by a podspec
// that has its sources under the archive's own directory.
const TOP = 'acme-acme-ef76ec6'
const UNDER_TOP = { subspecs: [{ name: 'Core', source_files: `${TOP}/Sources/Core` }] }
const UNFLATTENED = {
  Pods: 'dir 755',
  'Pods/Acme': 'dir 755',
  [`Pods/Acme/${TOP}`]: 'dir 755',
  [`Pods/Acme/${TOP}/Sources`]: 'dir 755',
  [`Pods/Acme/${TOP}/Sources/Cor`]: '644 prefix\n',
  [`Pods/Acme/${TOP}/Sources/Core`]: 'dir 755',
  [`Pods/Acme/${TOP}/Sources/Core/Acme.h`]: '444 #import <Foundation/Foundation.h>\n',
  [`Pods/Acme/${TOP}/Sources/Core/Acme.m`]: '444 #import "Acme.h"\n',
  [`Pods/Acme/${TOP}/Sources/Core/Acme.swift`]: '444 public enum Acme {}\n',
  [`Pods/Acme/${TOP}/Sources/Core/Exec.c`]: '555 int acme(void) { return 1; }\n',
  [`Pods/Acme/${TOP}/foo.`]: '644 dot\n',
}

// Of other files on macOS than on iOS.
const MAC_DIFFERS = podspecOf({ platforms: { ios: '13.0', osx: '10.15' }, subspecs: [{ name: 'Core', source_files: 'Sources/Core', osx: { exclude_files: 'Sources/Core/Exec.c' } }] })

const lastNames = (urls) => urls.map((url) => url.split('/').at(-1)).sort()

describe('buildCocoaPodsTree', () => {
  it("downloads a pod into Pods/<name>, and keeps of it what CocoaPods keeps", async () => {
    const calls = stubPods()
    const { vfs, stats, installed } = await buildWith({ lockfile: coreLock(), podfile: PODFILE })
    assert.deepEqual(listing(vfs), CORE)
    assert.deepEqual(stats, { pods: 1, downloaded: 1, files: 9, bytes: 147, links: 0 })
    assert.deepEqual(installed, [{ path: 'Pods/Acme', name: 'Acme', version: '1.2.0', checksum: sha1(PODSPEC), pods: ['Acme/Core'], git: 'https://github.com/acme/acme.git', commit: ACME.commit }])
    assert.deepEqual(calls.trunk, ['https://cdn.cocoapods.org/Specs/7/9/d/Acme/1.2.0/Acme.podspec.json'])
    // The tree read off the commit's own object, then its tarball.
    assert.deepEqual(calls.github, ['acme/acme', `acme/acme/compare/${ACME.commit}...main?per_page=1`, 'acme/acme.git/git-upload-pack', `acme/acme/tarball/${ACME.tree}`])
  })

  it('keeps what each spec installed uses, and writes nothing for a pod by :path', async () => {
    const { vfs, stats, installed } = await build({ lockfile: ALL_LOCK })
    assert.deepEqual(listing(vfs), {
      ...CORE,
      'Pods/Acme/Resources': 'dir 755',
      'Pods/Acme/Resources/icon.png': '644 png\n',
      'Pods/Acme/Sources/UI': 'dir 755',
      'Pods/Acme/Sources/UI/View.swift': '444 import UIKit\n',
    })
    assert.deepEqual(stats, { pods: 2, downloaded: 1, files: 11, bytes: 164, links: 0 })
    assert.deepEqual(installed.map(({ pods }) => pods), [['Acme', 'Acme/Core', 'Acme/UI']])
  })

  it('builds nothing, and fetches nothing, where every pod is by :path', async () => {
    const { vfs, ...rest } = await buildCocoaPodsTree({ lockfile: LOCAL_LOCK, host: HOST })
    assert.deepEqual(listing(vfs), {})
    assert.deepEqual(rest, { stats: { pods: 1, downloaded: 0, files: 0, bytes: 0, links: 0 }, installed: [], skipped: [] })
  })

  it('builds on macOS the tree it builds on Linux', async () => {
    assert.deepEqual(listing((await build({ host: DARWIN })).vfs), CORE)
  })

  it('writes Pods/Manifest.lock with manifest, the lockfile byte for byte, whatever pods there are', async () => {
    const { vfs, stats } = await build({ manifest: true })
    assert.deepEqual(listing(vfs), { ...CORE, 'Pods/Manifest.lock': `644 ${coreLock()}` })
    assert.deepEqual(stats, { pods: 1, downloaded: 1, files: 10, bytes: 147 + Buffer.byteLength(coreLock()), links: 0 })
    const { vfs: local, stats: none } = await buildCocoaPodsTree({ lockfile: LOCAL_LOCK, host: HOST, manifest: true })
    assert.deepEqual(listing(local), { Pods: 'dir 755', 'Pods/Manifest.lock': `644 ${LOCAL_LOCK}` })
    assert.deepEqual(none, { pods: 1, downloaded: 0, files: 1, bytes: Buffer.byteLength(LOCAL_LOCK), links: 0 })
    const project = createVfs({ '/Podfile.lock': coreLock(), '/Podfile': PODFILE })
    stubPods()
    await buildWith({ project, vfs: project, manifest: true })
    assert.deepEqual(project.readFile('/Pods/Manifest.lock'), project.readFile('/Podfile.lock'))
    await assert.rejects(build({ manifest: 'yes' }), /manifest must be a boolean, or left out/u)
  })

  it('skips with partial each pod refused for where it is from, lockfile and podspec alike, and lists it', async () => {
    const calls = stubPods({ others: { 'Other@1.0.0': OTHER } })
    const { vfs, stats, installed, skipped } = await buildWith({ lockfile: MIXED_LOCK, partial: true, manifest: true })
    assert.deepEqual(listing(vfs), { ...CORE, 'Pods/Manifest.lock': `644 ${MIXED_LOCK}` })
    assert.deepEqual(stats, { pods: 3, downloaded: 1, files: 10, bytes: 147 + Buffer.byteLength(MIXED_LOCK), links: 0 })
    assert.deepEqual(installed.map(({ name }) => name), ['Acme'])
    assert.deepEqual(skipped, [
      { name: 'Local', version: '0.1.0', reason: 'pods["Local"]: a pod from an external source by :git is not supported: only those from trunk, by :podspec and by :path are' },
      { name: 'Other', version: '1.0.0', reason: 'pods["Other"]: an :http source from "https://example.com/other.zip", not https://github.com/<owner>/<repo>/ and a path under it, or https://repo1.maven.org/maven2/com/facebook/ and one under it to a .tar.gz or a .zip, as the URL parser writes it back out and of letters, digits and `_.~@-%`, is not supported' },
    ])
    // Other's podspec is fetched, to know where it is from; nothing more of it.
    assert.deepEqual(lastNames(calls.trunk), ['Acme.podspec.json', 'Other.podspec.json'])
    assert.equal(calls.github.some((call) => /local|other/iu.test(call)), false)
    await assert.rejects(build({ partial: 1 }), /partial must be a boolean, or left out/u)
  })

  it('downloads with only the pods it names, and looks at no other', async () => {
    const calls = stubPods({ others: { 'Other@1.0.0': OTHER } })
    // Local and Other are refused where they are looked at; left out, they are not, and nothing is asked of them.
    const { vfs, stats, installed, skipped } = await buildWith({ lockfile: MIXED_LOCK, only: ['Acme'] })
    assert.deepEqual([listing(vfs), stats.pods, stats.downloaded], [CORE, 3, 1])
    assert.deepEqual([installed.map(({ name }) => name), skipped], [['Acme'], []])
    assert.deepEqual(lastNames(calls.trunk), ['Acme.podspec.json'])
    assert.equal(calls.github.some((call) => /local|other/iu.test(call)), false)
    // One it names is refused, or skipped, as it is without it; and with none named, nothing is fetched.
    await assert.rejects(buildWith({ lockfile: MIXED_LOCK, only: ['Acme', 'Other'] }), /pods\["Other"\]: an :http source from "https:\/\/example\.com\/other\.zip"/u)
    const partial = await buildWith({ lockfile: MIXED_LOCK, only: ['Other'], partial: true })
    assert.deepEqual([partial.installed, partial.skipped.map(({ name }) => name)], [[], ['Other']])
    const none = await buildCocoaPodsTree({ lockfile: MIXED_LOCK, host: HOST, only: [] })
    assert.deepEqual([listing(none.vfs), none.stats.downloaded], [{}, 0])
    await assert.rejects(build({ only: ['Acme', 'Missing'] }), (error) => error instanceof DeptreeError && /pods\["Missing"\]: the lockfile has no pod of the name, which `only` has/u.test(error.message))
    for (const only of ['Acme', ['Acme', 'Acme'], [1]]) await assert.rejects(build({ only }), /only must be a list of the names of pods, each once, or left out/u)
  })

  it('holds a pod partial skips to the lockfile all the same, and refuses with it all but where a pod is from', async () => {
    stubPods({ others: { 'Other@1.0.0': Buffer.from(`${OTHER}\n`) } })
    await assert.rejects(buildWith({ lockfile: MIXED_LOCK, partial: true }), /integrity mismatch for Other@1\.0\.0/u)
    await assert.rejects(build({ history: [], partial: true }), /is not in the history of the repository's default branch/u)
    await assert.rejects(build({ podspec: MAC_DIFFERS, partial: true }), /names other files on osx than on ios/u)
    await assert.rejects(build({ podspec: podspecOf({ summary: 'changed' }), lockfile: coreLock(), partial: true }), /integrity mismatch for Acme@1\.2\.0/u)
  })

  it('reads Podfile.lock and the Podfile from the project, and holds the Podfile to its checksum', async () => {
    const project = createVfs({ '/Podfile.lock': coreLock(), '/Podfile': PODFILE, '/App/main.swift': '' })
    stubPods()
    const { vfs } = await buildWith({ project, vfs: project })
    assert.equal(vfs, project)
    assert.deepEqual(listing(vfs), { ...CORE, 'Podfile.lock': `644 ${coreLock()}`, Podfile: `644 ${PODFILE}`, App: 'dir 755', 'App/main.swift': '644 ' })
    const changed = createVfs({ '/Podfile.lock': coreLock(), '/Podfile': `${PODFILE}pod 'Other'\n` })
    await assert.rejects(buildWith({ project: changed }), LockfileError)
    await assert.rejects(buildCocoaPodsTree({ project: createVfs({ '/Podfile.lock': coreLock() }), host: HOST }), /the project has no Podfile/u)
    await assert.rejects(buildCocoaPodsTree({ project: createVfs({ '/Podfile': PODFILE }), host: HOST }), /the project has no Podfile\.lock/u)
  })

  it('refuses a vfs with a Pods directory, on macOS in any case, before fetching anything', async () => {
    const calls = stubPods()
    for (const [host, path] of [[HOST, '/Pods/x'], [DARWIN, '/pods']]) {
      await assert.rejects(buildWith({ lockfile: coreLock(), host, vfs: createVfs({ [path]: '' }) }), /a Pods directory is there already/u, path)
    }
    assert.deepEqual([...calls.trunk, ...calls.github], [])
  })

  it('checks out the commit a podspec names, asking for no tag', async () => {
    const git = 'git@github.com:acme/acme.git'
    const podspec = podspecOf({ source: { git, commit: ACME.commit } })
    const calls = stubPods({ podspec })
    const { vfs, installed } = await buildWith({ lockfile: coreLock(podspec) })
    assert.deepEqual(listing(vfs), CORE)
    assert.deepEqual(installed, [{ path: 'Pods/Acme', name: 'Acme', version: '1.2.0', checksum: sha1(podspec), pods: ['Acme/Core'], git, commit: ACME.commit }])
    assert.deepEqual(calls.github, ['acme/acme', `acme/acme/compare/${ACME.commit}...main?per_page=1`, 'acme/acme.git/git-upload-pack', `acme/acme/tarball/${ACME.tree}`])
  })

  it("reads a commit's tree off its own object, and refuses one GitHub has no such object for", async () => {
    const podspec = podspecOf({ source: { git: 'https://github.com/acme/acme.git', commit: 'b'.repeat(40) } })
    await assert.rejects(build({ podspec, history: ['b'.repeat(40)] }), /pods\["Acme"\]: getCommitTree: GitHub refused the fetch: upload-pack: not our ref b{40}/u)
  })

  it('refuses a commit the default branch does not have, as a clone may not', async () => {
    await assert.rejects(build({ history: [] }), /is not in the history of the repository's default branch/u)
  })

  it('refuses every pod before it fetches any tarball', async () => {
    const lockfile = `PODS:\n  - Acme/Core (1.2.0)\n  - Other (1.0.0)\n\nDEPENDENCIES:\n  - Acme/Core\n  - Other\n\nSPEC REPOS:\n  trunk:\n    - Acme\n    - Other\n\nSPEC CHECKSUMS:\n  Acme: ${sha1(PODSPEC)}\n  Other: ${sha1(OTHER)}\n\nCOCOAPODS: 1.16.2\n`
    const calls = stubPods({ others: { 'Other@1.0.0': OTHER } })
    await assert.rejects(buildWith({ lockfile }), /pods\["Other"\]: an :http source from "https:\/\/example\.com\/other\.zip", not https:\/\/github\.com/u)
    assert.deepEqual(calls.github.filter((call) => /\/(?:git\/commits|tarball)\//u.test(call)), [])
  })

  it('refuses what the podspec alone says before fetching any tarball', async () => {
    const podspec = podspecOf({ platforms: 'iOS' })
    const calls = stubPods({ podspec })
    await assert.rejects(buildWith({ lockfile: coreLock(podspec) }), /platforms names "iOS"/u)
    assert.deepEqual(calls.github, [])
  })

  it('refuses a podspec that is not the one the lockfile has the checksum of', async () => {
    await assert.rejects(build({ podspec: podspecOf({ summary: 'changed' }), lockfile: coreLock() }), (error) => error instanceof DeptreeError && /integrity mismatch for Acme@1\.2\.0/u.test(error.message))
  })

  it('refuses a source but git from GitHub by a commit, or :http, and a prepare_command', async () => {
    const git = 'https://github.com/acme/acme.git'
    // The lockfile holds no commit for a tag.
    const byTag = /^pods\["Acme"\]: a git source by a tag, for which neither the lockfile nor the podspec holds a commit, is not supported: only one by a full commit is/u
    for (const [extra, message] of [
      [{ source: { http: 'https://example.com/acme.zip' } }, /an :http source from "https:\/\/example\.com\/acme\.zip", not https:\/\/github\.com/u],
      [{ source: { svn: 'https://example.com/acme' } }, /a source by :svn is not supported: only git from GitHub, and :http from GitHub or Maven Central's com\/facebook\/, are/u],
      [{ source: { git: 'https://gitlab.com/acme/acme.git', commit: ACME.commit } }, /not a GitHub repository over https or ssh/u],
      [{ source: { git, commit: ACME.commit, submodules: true } }, /with its submodules is not supported/u],
      [{ source: { git, branch: 'main' } }, /by a branch, which locks no commit/u],
      [{ source: { git, tag: 'v1.2.0' } }, byTag],
      [{ source: { git, tag: 'v1.2.0', commit: ACME.commit } }, byTag],
      [{ source: { git } }, /a git source by no commit is not supported/u],
      [{ source: { git, commit: ACME.commit.slice(0, 8) } }, /is not a full commit/u],
      [{ source: { git, commit: ACME.commit, shallow: true } }, /has :shallow, which cocoapods-downloader refuses/u],
      [{ prepare_command: 'make' }, /a prepare_command, a script CocoaPods runs in the download, is not supported/u],
    ]) await refusesSource(podspecOf(extra), message, JSON.stringify(extra))
  })

  it('runs a prepare_command through `prepare`, and cleans what it leaves', async () => {
    const podspec = podspecOf({ prepare_command: 'mv Sources Src', subspecs: [{ name: 'Core', source_files: 'Src/Core' }, { name: 'UI', source_files: 'Src/UI/**/*.swift' }] })
    const seen = []
    const moved = (path) => path.replace(/^Sources(?=\/|$)/u, 'Src')
    const prepare = ({ name, version, command, contents }) => {
      seen.push([name, version, command, contents.files.has('Sources/Core/Acme.m')])
      return { dirs: [...contents.dirs].map(moved), files: new Map([...contents.files].map(([path, file]) => [moved(path), file])), links: contents.links }
    }
    const { vfs } = await build({ podspec, prepare })
    assert.deepEqual(seen, [['Acme', '1.2.0', 'mv Sources Src', true]])
    assert.deepEqual(listing(vfs), Object.fromEntries(Object.entries(CORE).map(([path, entry]) => [path.replace('Pods/Acme/Sources', 'Pods/Acme/Src'), entry])))
    await assert.rejects(build({ podspec, prepare: () => ({ dirs: [], files: new Map([['a', 'text']]), links: new Map() }) }), /prepare must give the download back/u)
    await assert.rejects(build({ podspec, prepare: true }), /prepare must be a function/u)
    await assert.rejects(build({ podspec: podspecOf({ prepare_command: ['make'] }), prepare }), /its prepare_command is not text/u)
  })

  it('refuses a pod from another spec repo or an external source but :path, before fetching anything', async () => {
    const other = coreLock().replace('  trunk:\n', '  https://github.com/acme/specs.git:\n')
    const calls = stubPods()
    await assert.rejects(buildWith({ lockfile: other }), /from the spec repo "https:\/\/github\.com\/acme\/specs\.git" is not supported/u)
    await assert.rejects(buildWith({ lockfile: MIXED_LOCK }), /pods\["Local"\]: a pod from an external source by :git is not supported/u)
    const { vfs, skipped } = await buildWith({ lockfile: other, partial: true })
    assert.deepEqual(listing(vfs), {})
    assert.match(skipped[0].reason, /^pods\["Acme"\]: a pod from the spec repo "https:\/\/github\.com\/acme\/specs\.git" is not supported/u)
    assert.deepEqual([...calls.trunk, ...calls.github], [])
  })

  it('refuses a pod whose name is a glob, which CocoaPods cleans it by, before fetching anything', async () => {
    const lockfile = `PODS:\n  - "Foo[1] (1.0.0)"\n\nDEPENDENCIES:\n  - "Foo[1]"\n\nSPEC REPOS:\n  trunk:\n    - "Foo[1]"\n\nSPEC CHECKSUMS:\n  "Foo[1]": ${'f'.repeat(40)}\n\nCOCOAPODS: 1.16.2\n`
    const calls = stubPods()
    await assert.rejects(buildWith({ lockfile }), /pods\["Foo\[1\]"\]: a name with a glob's/u)
    assert.deepEqual([...calls.trunk, ...calls.github], [])
  })

  it('refuses a spec that names other files on another platform, unless the platforms given are one', async () => {
    const podspec = MAC_DIFFERS
    await assert.rejects(build({ podspec }), /"Acme\/Core" names other files on osx than on ios, and the platforms it is installed for are not given/u)
    await assert.rejects(build({ podspec, platforms: ['ios', 'osx'] }), /does not say which of the platforms given/u)
    assert.deepEqual(listing((await build({ podspec, platforms: ['ios'] })).vfs), CORE)
    const { 'Pods/Acme/Sources/Core/Exec.c': _, ...rest } = CORE
    assert.deepEqual(listing((await build({ podspec, platforms: ['osx'] })).vfs), rest)
    await assert.rejects(build({ podspec, platforms: ['watchos'] }), /is for none of the platforms given/u)
  })

  it('downloads a pod by :podspec by the podspec CocoaPods evaluated, held to the lockfile, as given or in Pods/Local Podspecs', async () => {
    const podspec = httpPodspecOf()
    const calls = { trunk: stubTrunk({}), archives: stubArchives({ [ACME_ARCHIVE]: ACME.tarball }) }
    const { vfs, installed } = await buildWith({ lockfile: podspecLock(podspec), podspecs: { Acme: podspec } })
    assert.deepEqual(listing(vfs), CORE)
    assert.deepEqual(installed, [{ path: 'Pods/Acme', name: 'Acme', version: '1.2.0', checksum: sha1(podspec), pods: ['Acme/Core'], http: ACME_ARCHIVE, sha256: sha256(ACME.tarball) }])
    assert.deepEqual(calls.trunk, [])
    assert.deepEqual(calls.archives, [ACME_ARCHIVE])
    const project = (lockfile) => createVfs({ '/Podfile.lock': lockfile, '/Podfile': PODFILE, '/Pods/Local Podspecs/Acme.podspec.json': podspec })
    await assert.rejects(buildWith({ project: project(podspecLock(podspec)) }), LockfileError, 'the Podfile is held to the lockfile as before')
    assert.deepEqual(listing((await buildWith({ project: project(podspecLock(podspec, { podfile: PODFILE })) })).vfs), CORE)
    // One of git from GitHub, given as text.
    stubPods()
    assert.deepEqual(listing((await buildWith({ lockfile: podspecLock(PODSPEC), podspecs: { Acme: PODSPEC.toString(), Other: '{}' } })).vfs), CORE)
  })

  it('refuses a :podspec pod whose podspec given is not the lockfile\'s, and one not given unless partial skips it', async () => {
    const podspec = httpPodspecOf()
    stubArchives({ [ACME_ARCHIVE]: ACME.tarball })
    const given = (podspecs, options = {}) => buildWith({ lockfile: podspecLock(podspec), podspecs, ...options })
    await assert.rejects(given({ Acme: `${podspec}\n` }), /pods\["Acme"\]: its podspec given is not the one the lockfile has the checksum of/u)
    await assert.rejects(given({ Acme: `${podspec}\n` }, { partial: true }), /is not the one the lockfile has the checksum of/u)
    await assert.rejects(given({}), /pods\["Acme"\]: its podspec, the JSON CocoaPods writes as Pods\/Local Podspecs\/Acme\.podspec\.json, is not given/u)
    const { vfs, skipped } = await given(undefined, { partial: true })
    assert.deepEqual(listing(vfs), {})
    assert.match(skipped[0].reason, /is not given$/u)
    for (const podspecs of [{ Acme: 1 }, [], { Acme: '\uD800' }]) await assert.rejects(given(podspecs), TypeError)
    await assert.rejects(given({ Acme: PODSPEC }, { lockfile: podspecLock(PODSPEC, { checkout: ACME.commit }) }), /a pod by :podspec that CocoaPods downloads by its CHECKOUT OPTIONS is not supported/u)
  })

  it('downloads an :http archive from GitHub, held to its podspec\'s hash, and flattens it as RemoteFile does', async () => {
    const { vfs, installed, calls } = await download(httpPodspecOf())
    assert.deepEqual(listing(vfs), CORE)
    assert.deepEqual(calls, [ACME_ARCHIVE])
    assert.equal(installed[0].git, undefined)
    assert.deepEqual(listing((await download(httpPodspecOf({ flatten: false }, UNDER_TOP))).vfs), UNFLATTENED)
    const { installed: both } = await download(httpPodspecOf({ sha1: sha1(ACME.tarball) }))
    assert.equal(both[0].sha256, sha256(ACME.tarball), 'sha256 before sha1, as RemoteFile checks one')
    const { vfs: tar } = await download(httpPodspecOf({ type: 'tar' }))
    assert.deepEqual(listing(tar), CORE, '`tar xf` reads a gzipped tar whatever its type says')
  })

  it('downloads an :http zip from GitHub, as unzip extracts it, and flattens it only where :flatten says', async () => {
    const zipped = (source = {}, rest = {}) => httpPodspecOf({ http: ACME_ZIP, sha256: sha256(ZIP), ...source }, rest)
    const { vfs, installed, calls } = await download(zipped({ flatten: true }))
    assert.deepEqual(listing(vfs), CORE)
    assert.deepEqual(calls, [ACME_ZIP])
    assert.deepEqual([installed[0].http, installed[0].sha256], [ACME_ZIP, sha256(ZIP)])
    assert.deepEqual(listing((await download(zipped({}, UNDER_TOP))).vfs), UNFLATTENED, 'a zip is not flattened unless :flatten says so')
    await assert.rejects(download(zipped({ type: 'tgz' })), /pods\["Acme"\]: its archive is a zip, which bsdtar extracts for `tar xf` and GNU tar does not/u)
    await assert.rejects(download(httpPodspecOf({ type: 'zip' })), /pods\["Acme"\]: its archive cannot be read: no end of central directory record/u)
  })

  it("downloads a .tar.gz or a .zip under Maven Central's com/facebook/, held to its podspec's hash, as from GitHub", async () => {
    const tar = { http: ACME_MAVEN, sha256: sha256(ACME.tarball) }
    const zipped = { http: ACME_MAVEN_ZIP, sha256: sha256(ZIP) }
    for (const source of [tar, { ...tar, type: 'tgz' }, { ...zipped, flatten: true }, { ...zipped, flatten: true, type: 'zip' }]) {
      const { vfs, installed, calls } = await download(httpPodspecOf(source))
      assert.deepEqual(listing(vfs), CORE, JSON.stringify(source))
      assert.deepEqual(calls, [source.http], JSON.stringify(source))
      assert.deepEqual([installed[0].http, installed[0].sha256], [source.http, source.sha256], JSON.stringify(source))
    }
    assert.deepEqual(listing((await download(httpPodspecOf(zipped, UNDER_TOP))).vfs), UNFLATTENED, 'a zip is not flattened unless :flatten says so')
  })

  it('refuses an archive its hash is not of, partial or not', async () => {
    for (const http of [ACME_ARCHIVE, ACME_MAVEN]) {
      for (const partial of [false, true]) {
        await assert.rejects(download(httpPodspecOf({ http, sha256: 'a'.repeat(64) }), { partial }), (error) => error instanceof DeptreeError && error.message.includes(`integrity mismatch for ${http}`), `${http} ${partial}`)
      }
    }
  })

  // Normalized, the text checked would not be the URL fetched.
  it('refuses an :http source off GitHub and Maven Central\'s com/facebook/, or not a .tar.gz or a .zip there, or not as the URL parser writes it back out', async () => {
    const message = /not https:\/\/github\.com\/<owner>\/<repo>\/ and a path under it, or https:\/\/repo1\.maven\.org\/maven2\/com\/facebook\/ and one under it to a \.tar\.gz or a \.zip/u
    const maven = [
      ['/facebook/', '/google/'], ['/facebook/', '/facebookx/'], ['/facebook/', '/Facebook/'], ['https:', 'http:'], ['repo1.maven.org', 'repo.maven.apache.org'], ['repo1.maven.org', 'repo1.maven.org:8443'],
      ['/1.2.0/', '//'], ['/1.2.0/', '/1+2/'], ['https:', 'HTTPS:'], ['repo1', 'REPO1'], ['acme-artifacts-1', 'acme artifacts-1'], ['/acme/', '/./acme/'],
      ['/facebook/', '/facebook/../google/'], ['/facebook/', '/facebook/%2e%2e/google/'], ['/facebook/', '/facebook/%2E%2E/google/'],
      ...['tgz', 'tar', 'tar.bz2', 'tbz', 'tar.xz', 'txz', 'jar', 'aar', 'dmg', 'TAR.GZ', 'ZIP', 'tar.gz.sha256'].map((extension) => ['.tar.gz', `.${extension}`]),
    ].map(([from, to]) => ACME_MAVEN.replace(from, to))
    const github = ['http://github.com/acme/acme/archive/refs/tags/v1.2.0.tar.gz', 'https://GitHub.com/acme/acme/archive/refs/tags/v1.2.0.tar.gz', 'https://github.com/acme/acme', 'https://github.com/acme/acme/archive/v1+2.tar.gz']
    const ended = ['?x=1', '?', '#'].flatMap((end) => [`${ACME_MAVEN}${end}`, `${ACME_ARCHIVE}${end}`])
    for (const http of [...github, 'https://gitlab.com/acme/acme/-/archive/v1.2.0/acme.tar.gz', ...maven, ...ended]) await refusesSource(httpPodspecOf({ http }), message, http)
  })

  it('refuses an :http source but one held to a sha256, of an archive `tar xf` or unzip extracts', async () => {
    for (const [source, message] of [
      [{ sha256: null }, /with no :sha256 to hold the download to is not supported/u],
      [{ sha256: null, sha1: sha1(ACME.tarball) }, /held to a :sha1 alone, which two archives can be made to share, is not supported: only one held to a :sha256 is/u],
      [{ sha256: 'A'.repeat(64) }, /its :sha256 is not one in lowercase hex/u],
      [{ headers: ['Authorization: x'] }, /with :headers, which curl sends with the request, is not supported/u],
      [{ type: 'dmg' }, /an :http source of a dmg, which hdiutil mounts, is not supported: only a zip, and tgz, tar, tbz and txz, which `tar xf` extracts, are/u],
      [{ http: 'https://github.com/acme/acme/releases/download/v1.2.0/Acme.dmg' }, /an :http source of a dmg/u],
      [{ type: 'gz' }, /its :type "gz" names no type of archive/u],
      [{ http: 'https://github.com/acme/acme/releases/download/v1.2.0/acme' }, /its URL names no type of archive/u],
      [{ shallow: true }, /its source has :shallow, which cocoapods-downloader refuses of :http/u],
      [{ http: ACME_MAVEN, type: 'tar' }, /its :type "tar" is not the tgz its URL on Maven Central names, as only a \.tar\.gz and a \.zip from there are supported/u],
      [{ http: ACME_MAVEN, type: 'zip' }, /its :type "zip" is not the tgz its URL on Maven Central names/u],
      [{ http: ACME_MAVEN_ZIP, type: 'tgz' }, /its :type "tgz" is not the zip its URL on Maven Central names/u],
      [{ http: ACME_MAVEN, sha256: null }, /with no :sha256 to hold the download to is not supported/u],
      [{ http: ACME_MAVEN, sha256: null, sha1: sha1(ACME.tarball) }, /held to a :sha1 alone/u],
      [{ http: ACME_MAVEN, headers: ['Authorization: x'] }, /with :headers, which curl sends with the request, is not supported/u],
    ]) await refusesSource(httpPodspecOf(source), message, JSON.stringify(source))
  })

  it('refuses a host it does not build for, and options of the wrong type', async () => {
    await assert.rejects(build({ host: { ...HOST, cocoapods: '1.12.1' } }), /CocoaPods "1\.12\.1" is not supported/u)
    await assert.rejects(build({ host: { ...HOST, os: 'win32' } }), /"win32" is not supported/u)
    await assert.rejects(build({ platforms: ['android'] }), TypeError)
    await assert.rejects(build({ platforms: [] }), TypeError)
    await assert.rejects(buildCocoaPodsTree({ lockfile: coreLock(), host: HOST }), /github must be a GitHub client/u)
    await assert.rejects(buildCocoaPodsTree({ host: HOST }), /lockfile must be the Podfile\.lock text/u)
  })
})

describe('installPod', () => {
  // A download of `files` by their modes and `links` by where each leads,
  // for a podspec of `spec` beside its name and version.
  const install = ({ files = { 'Foo.h': 0o644 }, links = {}, spec = { source_files: '*.h' }, folded = false, keepsGit = false }) => {
    const podspec = readPodspec(Buffer.from(JSON.stringify({ name: 'Pod', version: '1.0.0', ...spec })), 'Pod', '1.0.0', 'pod')
    const contents = { dirs: [], files: new Map(Object.entries(files).map(([path, mode]) => [path, { data: Buffer.from(''), mode }])), links: new Map(Object.entries(links)) }
    const out = installPod(contents, planPod(podspec, [podspec], undefined, 'pod'), { folded, keepsGit, where: 'pod' })
    assert.deepEqual([...contents.files.values()].map(({ mode }) => mode), Object.values(files), 'the download is left as it is')
    return Object.fromEntries([...[...out.files].map(([path, { mode }]) => [path, mode.toString(8)]), ...out.links])
  }

  it('follows a link on macOS to a name of another case, as its filesystem finds one', () => {
    const links = { 'Alias.h': 'foo.h' }
    assert.deepEqual(install({ folded: true, links }), { 'Foo.h': '444', 'Alias.h': 'foo.h' })
    assert.throws(() => install({ links }), /the source file "Alias\.h" links to nothing/u)
  })

  it('refuses on macOS a download with two names that are one there, whatever is kept of it', () => {
    const files = { 'Foo.h': 0o644, 'A.txt': 0o644, 'a.TXT': 0o644 }
    assert.throws(() => install({ folded: true, files }), /"A\.txt" and "a\.TXT" are one name on macOS/u)
    assert.deepEqual(install({ files }), { 'Foo.h': '444' })
  })

  it('takes a link to nothing at all as one that leads nowhere', () => {
    assert.throws(() => install({ links: { 'Alias.h': '' } }), /the source file "Alias\.h" links to nothing/u)
  })

  it('gives up on a chain of links where the system does: after 40 on Linux, 32 on macOS', () => {
    // c1.h to c35.h, each a link to the next, the last to Foo.h.
    const links = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`c${i + 1}.h`, i === 34 ? 'Foo.h' : `c${i + 2}.h`]))
    assert.equal(install({ links })['Foo.h'], '444')
    assert.throws(() => install({ folded: true, links }), /the source file "c1\.h" links to nothing/u)
  })

  it("refuses, before CocoaPods 1.16, a pod whose patterns keep the clone's .git", () => {
    const spec = { source_files: '*.h', preserve_paths: '.*' }
    assert.throws(() => install({ keepsGit: true, spec }), /keep the \.git of the clone/u)
    assert.deepEqual(install({ spec }), { 'Foo.h': '444' })
    assert.deepEqual(install({ keepsGit: true }), { 'Foo.h': '444' })
  })

  it('refuses a name or a path longer than the system takes, and a letter Ruby releases case otherwise', () => {
    assert.throws(() => install({ files: { [`${'a'.repeat(256)}.h`]: 0o644 } }), /longer than a path or a name can be/u)
    const deep = { [`${'d/'.repeat(600)}x.h`]: 0o644 }
    assert.deepEqual(install({ files: deep }), {})
    assert.throws(() => install({ folded: true, files: deep }), /longer than a path or a name can be/u)
    assert.throws(() => install({ files: { '\u{10D50}.h': 0o644 } }), /a letter whose case each release of Ruby maps otherwise/u)
  })

  // unzip restores the modes a zip made on Unix has; the copy into Pods/,
  // FileUtils.cp_r, makes each file under a 0o022 umask.
  it('drops write for the group and others, as its copy into Pods/ does', () => {
    const files = { 'Foo.h': 0o666, 'Bar.h': 0o640, 'run.sh': 0o777 }
    assert.deepEqual(install({ files, spec: { source_files: '*.h', preserve_paths: '*.sh' } }), { 'Foo.h': '444', 'Bar.h': '440', 'run.sh': '755' })
  })

  it('refuses a pod that takes too many matches to clean, before making them', () => {
    const files = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`f${i}.h`, 0o644]))
    const spec = { source_files: Array.from({ length: 12 }, (_, i) => `{a${i},b${i}}`).join('') }
    const started = Date.now()
    assert.throws(() => install({ files, spec }), /take more than 200000000 matches/u)
    assert.ok(Date.now() - started < 10_000)
  })
})

describe('fnmatch', () => {
  // Each as Ruby's File.fnmatch has it, with FNM_CASEFOLD | FNM_PATHNAME.
  it('matches as Ruby does, its bracket quirk with it', () => {
    for (const [pattern, path, expected] of [
      ['**/*.m', 'a/b/f.m', true], ['**/*.m', 'f.m', true], ['a/**/f.m', 'a/f.m', true], ['*', '.h', false], ['**/*', 'a/.h/x', false],
      ['**/b', '.x/b', false], ['.*', '.x', true], ['[.]x', '.x', false], ['A*', 'abc', true], ['\u00E9', '\u00C9', false],
      ['[a]', 'A', false], ['[ba]', 'A', true], ['[ab]', 'B', true], ['[a-c]', 'B', true], ['[!a]', 'A', true], ['a?b', 'a/b', false],
      ['[/]', '/', false], ['\\*', '*', true], ['*', '', true], ['[]a]', ']', false], ['[a-]', '-', true],
    ]) assert.equal(fnmatch(pattern, path), expected, `${pattern} ${path}`)
  })
})

describe('expandBraces', () => {
  it('expands as PathList does: each set by its text, values split as Ruby splits them', () => {
    assert.deepEqual(expandBraces('a/**/b'), ['a/**/b', 'a/b'])
    assert.deepEqual(expandBraces('{a,b}/{c,d}'), ['a/c', 'a/d', 'b/c', 'b/d'])
    assert.deepEqual(expandBraces('{a,b}/{a,b}'), ['a/a', 'b/b'])
    assert.deepEqual(expandBraces('x{}'), [])
    assert.deepEqual(expandBraces('x{,}'), [])
    assert.deepEqual(expandBraces('x{,a,}'), ['x', 'xa'])
    assert.deepEqual(expandBraces('{a{b}'), ['ab'])
    assert.equal(expandBraces('{a\\b,c}'), undefined)
  })
})

describe('archiveOf', () => {
  const TGZ = { archive: 'tgz', file: 'file.tgz', flatten: true }
  const ZIPPED = { archive: 'zip', file: 'file.zip', flatten: false }
  const tgz = (entries) => compress(pack(entries), 'gzip')
  const extract = async (bytes, source) => {
    const { dirs, files, links } = await archiveOf(bytes, source, 'pod')
    return { dirs: [...dirs].sort(), files: Object.fromEntries([...files].map(([path, { mode }]) => [path, mode.toString(8)])), links: Object.fromEntries(links) }
  }

  it('extracts as a user other than root, flattening one directory, and copies hard links', async () => {
    const out = await extract(await tgz([
      { name: 'Pod-1.0/', type: 'directory', mode: 0o700 },
      { name: 'Pod-1.0/a.h', data: Buffer.from('a'), mode: 0o666 },
      { name: 'Pod-1.0/b.h', type: 'hardlink', linkname: 'Pod-1.0/a.h' },
      { name: 'Pod-1.0/sub/run', data: Buffer.from('#!'), mode: 0o775 },
      { name: 'Pod-1.0/c.h', type: 'symlink', linkname: 'a.h' },
    ]), TGZ)
    assert.deepEqual(out, { dirs: [], files: { 'a.h': '644', 'b.h': '644', 'sub/run': '755' }, links: { 'c.h': 'a.h' } })
    assert.deepEqual((await extract(await tgz([{ name: 'Pod-1.0/a.h', data: Buffer.from('a') }]), { ...TGZ, flatten: false })).files, { 'Pod-1.0/a.h': '644' })
    assert.deepEqual((await extract(await tgz([{ name: 'Pod-1.0/a.h', data: Buffer.from('a') }, { name: 'README', data: Buffer.from('r') }]), TGZ)).files, { 'Pod-1.0/a.h': '644', README: '644' }, 'two things are not flattened')
    assert.deepEqual((await extract(pack([{ name: 'x/a.h', data: Buffer.from('a') }]), TGZ)).files, { 'a.h': '644' }, 'a tar not gzipped')
  })

  it('refuses what tar would make otherwise on another machine, or what the moves would meet', async () => {
    for (const [entries, message] of [
      [[{ name: 'x/run', data: Buffer.from(''), mode: 0o4755 }], /a mode of 4755, with a bit tar sets or drops/u],
      [[{ name: 'x/', type: 'directory', mode: 0o555 }, { name: 'x/a', data: Buffer.from('') }], /a directory of mode 555, which its owner cannot list and write in/u],
      [[{ name: 'x/a', data: Buffer.from(''), mode: 0o200 }], /a file of mode 200, which its owner cannot read/u],
      [[{ name: 'x/._a', data: Buffer.from('') }], /a name starting with `\._`/u],
      [[{ name: 'x/.git/config', data: Buffer.from('') }], /a path with a \.git in it/u],
      [[{ name: 'x/fifo', type: 'fifo' }], /a fifo, which a pod's download cannot hold/u],
      [[{ name: 'file.tgz', data: Buffer.from('') }], /the archive holds "file\.tgz", the name RemoteFile downloads it under/u],
      [[{ name: 'x', type: 'symlink', linkname: 'y' }], /the one thing in the archive is a link/u],
      [[{ name: 'x./a', data: Buffer.from('') }], /has a name ending in `\.`/u],
      [[{ name: 'x/x.tmp', data: Buffer.from('') }], /holds "x\.tmp", the name it is moved to/u],
      [[{ name: 'x/a.h', data: Buffer.from('') }, { name: 'x/file.tgz', data: Buffer.from('') }], /the one directory in the archive holds "file\.tgz", which flattening moves onto the download/u],
      [[{ name: 'x/a.h', data: Buffer.from('') }, { name: 'x/file.tgz/b', data: Buffer.from('') }], /the one directory in the archive holds "file\.tgz"/u],
    ]) await assert.rejects(extract(await tgz(entries), TGZ), (error) => error instanceof DeptreeError && message.test(error.message), JSON.stringify(entries))
    await assert.rejects(extract(Buffer.from('BZh91AY&SY'), TGZ), /compressed with bzip2, which is not read here/u)
    await assert.rejects(extract(Buffer.from('not a tar at all'), TGZ), /its archive cannot be read/u)
    await assert.rejects(extract(rawZip([{ name: 'a', data: '' }]), TGZ), /its archive is a zip, which bsdtar extracts for `tar xf` and GNU tar does not/u)
    await assert.rejects(extract(rawZip([]), TGZ), /its archive is a zip/u)
  })

  const U = (mode) => mode * 0x10000

  it('extracts a macOS framework\'s links, which lead through its Versions/Current, and one that leads to itself', async () => {
    const links = { 'F/B': 'Versions/Current/B', 'F/Versions/Current': 'A' }
    const entries = [...Object.entries(links).map(([name, linkname]) => ({ name, type: 'symlink', linkname })), { name: 'F/Versions/A/B', data: Buffer.from('b') }]
    const out = { dirs: [], files: { 'F/Versions/A/B': '644' }, links }
    // pack() refuses them together.
    const tar = Buffer.concat([...entries.map((entry) => pack([entry], { blocking: 1 }).subarray(0, -1024)), Buffer.alloc(1024)])
    assert.deepEqual(await extract(tar, { ...TGZ, flatten: false }), out)
    assert.deepEqual(await extract(rawZip(entries.map(({ name, linkname, data }) => ({ name, data: data ?? linkname, attributes: U(data ? 0o100644 : 0o120777) }))), ZIPPED), out)
    assert.deepEqual((await extract(await zip([{ name: 'self', type: 'symlink', linkname: 'self' }, { name: 'f', data: Buffer.from('f') }]), ZIPPED)).links, { self: 'self' })
  })

  it('extracts a zip as unzip does, a Unix maker\'s modes as they are but for the special bits, flattened only where asked', async () => {
    const made = await zip([
      { name: 'Pod-1.0/', type: 'directory', mode: 0o700 },
      { name: 'Pod-1.0/a.h', data: Buffer.from('a'), mode: 0o664 },
      { name: 'Pod-1.0/sub/run', data: Buffer.from('#!'), mode: 0o4755 },
      { name: 'Pod-1.0/c.h', type: 'symlink', linkname: 'a.h' },
    ])
    assert.deepEqual(await extract(made, ZIPPED), { dirs: ['Pod-1.0'], files: { 'Pod-1.0/a.h': '664', 'Pod-1.0/sub/run': '755' }, links: { 'Pod-1.0/c.h': 'a.h' } })
    assert.deepEqual(await extract(made, { ...ZIPPED, flatten: true }), { dirs: [], files: { 'a.h': '664', 'sub/run': '755' }, links: { 'c.h': 'a.h' } })
    assert.deepEqual((await extract(await zip([{ name: 'x/a.h', data: Buffer.from('a') }], { method: 'store' }), ZIPPED)).files, { 'x/a.h': '644' })
    await assert.rejects(extract(await tgz([{ name: 'x/a.h', data: Buffer.from('a') }]), ZIPPED), /its archive cannot be read: no end of central directory record/u)
  })

  it('reads the attributes as unzip does, by the system an entry was made on, and a directory\'s where unzip makes it', async () => {
    const out = await extract(rawZip([
      { name: 'plain', data: 'x', system: 0, attributes: 0 },
      { name: 'readonly', data: 'x', system: 0, attributes: 1 },
      { name: 'pkzip', data: 'x', system: 0, attributes: U(0o100664) },
      { name: 'pkzip-ro', data: 'x', system: 0, attributes: U(0o100400) | 1 },
      { name: 'exec-by-dos', data: 'x', system: 0, attributes: U(0o100755) },
      { name: 'ntfs', data: 'x', system: 11, attributes: U(0o100600) },
      { name: 'later', data: 'x', system: 99, attributes: U(0o100600) | 1 },
      { name: 'dos-dir/', system: 0, attributes: 0x10 },
      { name: 'dos-dir/in', data: 'x', system: 0, attributes: 0 },
      { name: 'unix', data: 'x', system: 3, attributes: U(0o100600) },
      { name: 'unix-untyped', data: 'x', system: 3, attributes: U(0o640) },
      { name: 'unix-sgid', data: 'x', system: 3, attributes: U(0o102755) },
      { name: 'beos', data: 'x', system: 16, attributes: U(0o100664) },
      { name: 'qdos-link', data: 'x', system: 12, attributes: U(0o120777) },
      { name: 'late/f', data: 'x' },
      { name: 'late/', attributes: U(0o040555) | 0x10 },
      { name: 'late/', attributes: U(0o040555) | 0x10 },
      { name: './', attributes: U(0o040755) | 0x10 },
      { name: 'x;1/', attributes: U(0o040755) | 0x10 },
      { name: 'x;1/a;1b', data: '' },
      { name: '__MACOSX/._plain', data: 'Mac OS X' },
      { name: 'pk45', data: 'x', version: 45 },
      { name: 'label', data: 'x', system: 0, attributes: U(0o100644) | 8 },
      { name: 'labelled/', system: 11, attributes: 0x18 },
      { name: 'labelled/in', data: 'x', system: 0, attributes: 0 },
      { name: 'unix-label-bit', data: 'x', system: 3, attributes: U(0o100600) | 8 },
      { name: 'controlled', data: 'x', system: 0, attributes: U(0o100664), internal: 4 },
    ]), ZIPPED)
    assert.deepEqual(out, {
      dirs: ['dos-dir', 'late', 'x;1'],
      files: { plain: '644', readonly: '444', pkzip: '664', 'pkzip-ro': '400', 'exec-by-dos': '644', ntfs: '644', later: '444', 'dos-dir/in': '644', unix: '600', 'unix-untyped': '640', 'unix-sgid': '755', beos: '664', 'qdos-link': '777', 'late/f': '644', 'x;1/a;1b': '644', '__MACOSX/._plain': '644', pk45: '644', 'labelled/in': '644', 'unix-label-bit': '600', controlled: '644' },
      links: {},
    })
  })

  it('refuses what unzip asks about or writes otherwise than it is read here, and what CocoaPods would fail on', async () => {
    for (const [entries, message] of [
      [[], /an empty archive, which unzip warns of, and CocoaPods fails on the warning/u],
      [[{ name: 'a', data: '', version: 46 }], /"a": needs PKZIP 4\.6 to extract, past the 4\.5 an unzip built without bzip2 takes/u],
      [[{ name: 'a', data: '', version: 20 | (2 << 8) }], /marked as stored in VMS format, which unzip asks before extracting/u],
      [[{ name: 'a', data: '', system: 1 }], /made on Amiga or THEOS, whose attributes unzip reads by that system/u],
      [[{ name: 'a', data: '', system: 18 }], /made on Amiga or THEOS/u],
      [[{ name: 'a', data: '', system: 3, attributes: 0, extra: ASI }], /attributes with no mode, and an extra field unzip reads one from/u],
      [[{ name: 'a', data: '', system: 3, attributes: 0 }], /a file of mode 0, which its owner cannot read/u],
      [[{ name: 'a', data: '', system: 3, attributes: U(0o100200) }], /a file of mode 200, which its owner cannot read/u],
      [[{ name: 'a', data: '', system: 3, attributes: U(0o100644), internal: 4 }], /a file of mode 0, which its owner cannot read/u],
      [[{ name: 'a', data: '', system: 0, attributes: 8, version: 46 }], /needs PKZIP 4\.6/u],
      [[{ name: 'a', data: 'x' }, { name: 'a', data: 'x', system: 0, attributes: 8 }, { name: 'a', data: 'x' }], /"a": a name again/u],
      [[{ name: 'l', data: 'a', system: 0, attributes: U(0o120600) }, { name: 'a', data: '' }], /"l": a symlink by the attributes of a maker that is not Unix, which unzip makes a link of/u],
      [[{ name: 'l', data: 'a', system: 16, attributes: U(0o120777) }, { name: 'a', data: '' }], /a symlink by the attributes of a maker that is not Unix/u],
      [[{ name: 'a', data: 'x' }, { name: 'a', data: 'x' }], /"a": a name again, which unzip asks whether to replace/u],
      [[{ name: 'a', data: 'x' }, { name: './a', data: 'x' }], /"\.\/a": a name again/u],
      [[{ name: 'l', data: 'a', attributes: U(0o120777) }, { name: 'l', data: 'a', attributes: U(0o120777) }, { name: 'a', data: '' }], /a name again/u],
      [[{ name: 'ü', data: '', flags: 0x800 }], /a name with a character outside ASCII, which unzip writes by the machine's locale and its own build/u],
      [[{ name: 'x/.', data: '' }], /a name ending in a `\.` segment, which unzip writes as `_`/u],
      [[{ name: 'x;1', data: '' }], /a name ending in `;` and digits, which unzip takes for a VMS version and drops/u],
      [[{ name: 'x;', data: '' }], /a name ending in `;` and digits/u],
      [[{ name: 'l;12', data: 'a', attributes: U(0o120777) }, { name: 'a', data: '' }], /a name ending in `;` and digits/u],
      [[{ name: 'd/', attributes: U(0o040555) | 0x10 }, { name: 'd/a', data: '' }], /"d\/": a directory of mode 555, which its owner cannot list and write in/u],
      [[{ name: 'd/', system: 0, attributes: 0x11 }], /a directory of mode 555/u],
      [[{ name: 'x/.git/config', data: '' }], /a path with a \.git in it/u],
      [[{ name: 'file.zip', data: '' }], /the archive holds "file\.zip", the name RemoteFile downloads it under/u],
      [[{ name: 'x', data: 'y', attributes: U(0o120777) }], /the one thing in the archive is a link/u],
      [[{ name: 'a', data: '', extra: Buffer.from([0x75, 0x70, 1, 0, 1]) }], /its archive cannot be read: .*Unicode path extra field/u],
    ]) await assert.rejects(extract(rawZip(entries), { ...ZIPPED, flatten: true }), (error) => error instanceof DeptreeError && message.test(error.message), JSON.stringify(entries))
  })
})
