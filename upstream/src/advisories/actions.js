import { assertRepo, assertion, isRefName, isSha } from '../args.js'
import { GITHUB_WEB, HttpError, buildUrl, send } from '../http.js'
import { valid, validRange } from '../semver.js'
import { inRange, overlap, publicOnly } from './common.js'
import { bySemver, coversPlaceholder, repositoryAdvisories } from './github.js'
import { RECORDS_AT_ONCE, askedAsOsv, isEntryOf, packageRecords, toAdvisory } from './osv.js'

const ACTIONS = 'GitHub Actions'

// A number semver can hold: it throws on a longer one.
const isPartial = (tag) => /^\d{1,15}(?:\.\d{1,15})?$/u.test(tag)
const tagOf = (version) => version.replace(/^v/iu, '')
// OSV's `1.2` is 1.2.0, not semver's 1.2.x.
const full = (version) => (isPartial(version) ? `${version}.0.0`.split('.').slice(0, 3).join('.') : version)

// A moving tag, `v4` or `v4.1`, may be anywhere in its line, from its first release on: `v9` is past a fix in 9.0.0.
const lineOf = (tag) => `>=${full(tag)} ${tag}.x`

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
  const listed = new Set((Array.isArray(entry.versions) ? entry.versions : []).map((version) => full(tagOf(String(version)))))
  // Listed versions alone, or with neither, every version.
  if (ranges.length === 0) return { listed, range: null, open: listed.size === 0, all: listed.size === 0 }
  const range = ranges.join(' || ')
  // A range semver can't read covers every version.
  return { listed, range, open, all: validRange(range, { loose: true }) === null }
}

// A commit may be of any release. A branch, or stasis's 0.0.0, is at its
// newest, so only what no release has fixed covers it.
function covers(version, { listed, range, open, all }) {
  if (isSha(version)) return true
  const tag = tagOf(version)
  if (version === '0.0.0' || (!isPartial(tag) && valid(tag, { loose: true }) === null)) return open
  if (all) return true
  if (isPartial(tag)) return [...listed].some((listedVersion) => inRange(listedVersion, lineOf(tag))) || (range !== null && overlap(range, lineOf(tag)))
  return listed.has(tag) || (range !== null && inRange(tag, range))
}

async function actionRows(asked, { details, cache }) {
  if (asked.size === 0) return []
  const askedAs = await askedAsOsv(ACTIONS, asked, cache)
  const rows = []
  for (const { record, names } of await packageRecords(ACTIONS, [...askedAs.keys()])) {
    for (const osvName of names) {
      const name = askedAs.get(osvName)
      const entries = (record.affected ?? []).filter(isEntryOf(ACTIONS, osvName)).map(readAffected)
      const versions = asked.get(name).filter((version) => entries.some((entry) => covers(version, entry)))
      if (versions.length > 0) rows.push({ ...toAdvisory(ACTIONS, osvName, versions, record, details), name })
    }
  }
  return rows
}

// What github.com answers without credentials for a repository it serves to
// no one: a private, internal or gone one (401, 404), or a moved one's redirect.
const NOT_SERVED = new Set([301, 302, 307, 308, 401, 404])

// Asked as `git ls-remote` asks over protocol v2, whose ref advertisement is its capabilities alone: by a GET
// left unread, as a HEAD is refused (403).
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

const inRepositoryRange = (version, range) => (isPartial(tagOf(version)) ? overlap(range, lineOf(tagOf(version))) : coversPlaceholder(version, range))

// A repository's own advisories count every range they list, whichever package it names.
export const GITHUB = {
  repositoryOnly: true,
  assertName: assertRepo,
  nameKey: (repo) => repo.toLowerCase(),
  assertVersion: assertion('a version or a branch name', isRefName),
  advisories: async (asked, { github, details, cache, internal }) => {
    const external = new Map(asked)
    for (const name of internal) external.delete(name)
    return (await Promise.all([
      publicOnly(external, cache, PUBLIC).then((open) => actionRows(open, { details, cache })),
      repositoryAdvisories(github, asked, { repoOf: (repo) => repo, versionsIn: bySemver(inRepositoryRange), details, cache }),
    ])).flat()
  },
}
