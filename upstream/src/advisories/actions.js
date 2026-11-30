import { assertRepo, assertion, isRefName, isSha } from '../args.js'
import { GITHUB_WEB, HttpError, buildUrl, send } from '../http.js'
import { valid, validRange } from '../semver.js'
import { inRange, overlap, publicOnly } from './common.js'
import { bySemver, coversPlaceholder, repositoryAdvisories } from './github.js'
import { RECORDS_AT_ONCE, isEntryOf, packageRecords, toAdvisory } from './osv.js'

const ACTIONS = 'GitHub Actions'

const isPartial = (tag) => /^\d+(?:\.\d+)?$/u.test(tag)
// OSV's `1.2` is 1.2.0, not semver's 1.2.x.
const full = (version) => (isPartial(version) ? `${version}.0.0`.split('.').slice(0, 3).join('.') : version)

// OSV can't match these versions itself: its records' ECOSYSTEM ranges, as
// semver's, and whether one is still open, no release having fixed it.
function readAffected(entry) {
  const ranges = []
  let open = false
  for (const { type, events } of entry.ranges ?? []) {
    if (type !== 'ECOSYSTEM' || !Array.isArray(events)) continue
    let from
    for (const event of events) {
      if (typeof event?.introduced === 'string') from = full(event.introduced)
      else if (from !== undefined && (typeof event?.fixed === 'string' || typeof event?.last_affected === 'string')) {
        ranges.push(event.fixed === undefined ? `>=${from} <=${full(event.last_affected)}` : `>=${from} <${full(event.fixed)}`)
        from = undefined
      }
    }
    if (from !== undefined) ranges.push(`>=${from}`)
    open ||= from !== undefined
  }
  const listed = new Set((Array.isArray(entry.versions) ? entry.versions : []).map((version) => full(String(version).replace(/^v/iu, ''))))
  // Listed versions alone, or with neither, every version.
  if (ranges.length === 0) return { listed, range: null, open: listed.size === 0, all: listed.size === 0 }
  const range = ranges.join(' || ')
  // A range semver can't read covers every version.
  return { listed, range, open, all: validRange(range, { loose: true }) === null }
}

// A commit may be of any release. A branch, or stasis's 0.0.0, is at its
// newest, so only what no release has fixed covers it. A moving tag, `v4`
// or `v4.1`, may be anywhere in its line.
function covers(version, { listed, range, open, all }) {
  if (isSha(version)) return true
  const tag = version.replace(/^v/iu, '')
  if (version === '0.0.0' || (!isPartial(tag) && valid(tag, { loose: true }) === null)) return open
  if (all) return true
  if (isPartial(tag)) return [...listed].some((listedVersion) => inRange(listedVersion, `${tag}.x`)) || (range !== null && overlap(range, `${tag}.x`))
  return listed.has(tag) || (range !== null && inRange(tag, range))
}

async function actionRows(asked, details) {
  const rows = []
  for (const { record, names } of await packageRecords(ACTIONS, [...asked.keys()])) {
    for (const name of names) {
      const entries = (record.affected ?? []).filter(isEntryOf(ACTIONS, name)).map(readAffected)
      const versions = asked.get(name).filter((version) => entries.some((entry) => covers(version, entry)))
      if (versions.length > 0) rows.push(toAdvisory(ACTIONS, name, versions, record, details))
    }
  }
  return rows
}

// What github.com answers without credentials for a repository it serves to
// no one: a private, internal or gone one (401, 404), or a moved one's redirect.
const NOT_SERVED = new Set([301, 302, 307, 308, 401, 404])

// Whether github.com serves `repo` to anyone, asked as `git ls-remote` asks over protocol v2, whose ref
// advertisement is its capabilities alone: by a GET left unread, as a HEAD is refused (403). Any other answer
// (a 403 or 429 of a rate limit, a 5xx) or a failure throws, before OSV is asked anything.
async function servesAnyone(repo) {
  const [owner, name] = repo.split('/')
  const url = buildUrl(GITHUB_WEB, [owner, `${name}.git`, 'info', 'refs'], { service: 'git-upload-pack' })
  const res = await send(url, { as: 'text', headers: { 'Git-Protocol': 'version=2' } })
  await res.body?.cancel()
  if (res.status === 200) return true
  if (NOT_SERVED.has(res.status)) return false
  throw new HttpError(res.status, `GET ${url} ${res.status}`, res.headers)
}

// Kept by the name in lowercase, as GitHub takes it in any case.
const PUBLIC = { dir: 'github/public', atOnce: RECORDS_AT_ONCE, serves: servesAnyone, key: (name) => name.toLowerCase() }

// GitHub repositories as dependencies: OSV's records of them as Actions, of those github.com serves to anyone
// but those `internal`, which OSV is not asked of either; and every range their own advisories list, whichever
// package it names.
export const GITHUB = {
  repositoryOnly: true,
  assertName: assertRepo,
  nameKey: (repo) => repo.toLowerCase(),
  assertVersion: assertion('a version or a branch name', isRefName),
  advisories: async (asked, { github, details, cache, internal }) => {
    const external = new Map(asked)
    for (const name of internal) external.delete(name)
    return (await Promise.all([
      publicOnly(external, cache, PUBLIC).then((open) => actionRows(open, details)),
      repositoryAdvisories(github, asked, { repoOf: (repo) => repo, versionsIn: bySemver(coversPlaceholder), details, cache }),
    ])).flat()
  },
}
