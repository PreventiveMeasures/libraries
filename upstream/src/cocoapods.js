import { hash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { assertPod, assertSha1, assertSha256, assertion, isRepo } from './args.js'
import { verifiedDownload } from './download.js'
import { COCOAPODS_CDN, GITHUB_WEB, MAVEN_CENTRAL, buildUrl, encodeSegment } from './http.js'

// No expiry, but kept by checksum as well: trunk refuses a version it
// already has, yet rewrites a podspec it has, as `pod trunk deprecate`
// adds a field to the latest version's.
const DIR = 'cocoapods/podspecs'

// Where a spec repo keeps a version's podspec: under a directory each for
// the first three hex digits of the md5 of the name, as
// Pod::Source::Metadata shards trunk, and CocoaPods/Specs with it.
function specPath(name, version) {
  const shard = hash('md5', name).slice(0, 3)
  return ['Specs', ...shard, name, version, `${name}.podspec.json`]
}

// Trunk's CDN serves a podspec at the same path a spec repo keeps it under.
export const podspecUrl = (name, version) => buildUrl(COCOAPODS_CDN, specPath(name, version).map(encodeSegment))

// CocoaPods' spec repos, a directory each under $CP_REPOS_DIR, else $CP_HOME_DIR/repos, else ~/.cocoapods/repos:
// `trunk` with podspecs as the CDN served them, `master` a clone of CocoaPods/Specs, others a team's own.
// os.homedir() throws where there is no home directory to be found.
async function localPaths(name, version) {
  const { CP_REPOS_DIR, CP_HOME_DIR } = process.env
  let root
  try {
    root = resolve(CP_REPOS_DIR || join(CP_HOME_DIR || join(homedir(), '.cocoapods'), 'repos'))
  } catch {
    return []
  }
  return (await readdir(root).catch(() => [])).map((repo) => join(root, repo, ...specPath(name, version)))
}

// Where pod archives are kept: by their hash alone, which names them.
const ARCHIVES = 'cocoapods/archives'

// Meta's namespace on Maven Central, which React Native's archives are
// published under, and the two kinds of archive taken from it.
const MAVEN_FACEBOOK = `${MAVEN_CENTRAL}/maven2/com/facebook/`
const MAVEN_ARCHIVE = /\.(?:tar\.gz|zip)$/u

export function isPodArchiveUrl(value) {
  const parsed = typeof value === 'string' ? URL.parse(value) : null
  if (parsed === null || parsed.toString() !== value) return false
  const segments = parsed.pathname.slice(1).split('/')
  const github = parsed.origin === GITHUB_WEB && segments.length >= 3 && isRepo(`${segments[0]}/${segments[1]}`)
  const maven = value.startsWith(MAVEN_FACEBOOK) && MAVEN_ARCHIVE.test(value)
  if (!github && !maven) return false
  try {
    return buildUrl(parsed.origin, segments) === value
  } catch {
    return false
  }
}
const assertPodArchiveUrl = assertion('an https URL of a GitHub repository\'s, with a path under it, or of a .tar.gz or a .zip under Maven Central\'s com/facebook/', isPodArchiveUrl)

export async function getPodArchive(url, sha256) {
  assertPodArchiveUrl('getPodArchive', 'url', url)
  assertSha256('getPodArchive', 'sha256', sha256)
  return await verifiedDownload({
    method: 'getPodArchive', dir: ARCHIVES, what: url, entry: `sha256-${sha256}`, ext: 'archive', algorithm: 'sha256', expected: sha256,
    locate: () => url, options: { redirect: 'follow' },
  })
}

export async function getPodspec(name, version, checksum) {
  assertPod('getPodspec', name, version)
  assertSha1('getPodspec', 'checksum', checksum)
  const what = `${name}@${version}`
  const locate = () => podspecUrl(name, version)
  return await verifiedDownload({
    method: 'getPodspec', dir: DIR, what, entry: `${what}-${checksum}`, ext: 'podspec.json', algorithm: 'sha1', expected: checksum,
    local: await localPaths(name, version), locate, options: { redirect: 'follow' },
  })
}
