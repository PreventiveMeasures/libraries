// The run meta at the top of a report. Triage's report view (ui/view/ingest.js) and OPFS index
// (client/bundle-finding-index.js) project it onto the findings, so one run and a deduplicated dump read alike.
export const META_FIELDS = ['type', 'model', 'think', 'effort', 'exportsMode']

// Each run-meta field the finding lacks (null or absent, which JSON can't tell apart) from the report, field by
// field, as `deduplicate` stamps only `model` per finding. A source-marked report gives none: it is one analyzer,
// and its `type` is a category, not a run.
export function inheritReportMeta(finding, data) {
  if (data.source) return
  for (const key of META_FIELDS) {
    if (finding[key] == null && data[key] != null) finding[key] = data[key]
  }
}

// A github.com URL, with or without scheme, `www.`, `.git` or a path after the name (`/tree/main`); and a slug.
const GITHUB_URL_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/iu
const SLUG_RE = /^[\w.-]+\/[\w.-]+$/u

// Whether `s` is an `owner/name` slug, asked wherever a report hands over something that may be one: `repo.github`,
// a Piolium preamble's `**Target:**`, a finding's repo on its way to a link.
export function isRepoSlug(s) {
  return SLUG_RE.test(s)
}

// A native dump's `repo.github`, the repository the run covered, as a slug, or null where a link would break on it.
// Findings don't inherit it: theirs names the repo of the file they sit in, a dependency's under `node_modules/`.
export function reportRepoGithub(data) {
  const raw = data?.repo?.github
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/u, '')
  if (!trimmed) return null
  const url = GITHUB_URL_RE.exec(trimmed)
  const slug = (url ? `${url[1]}/${url[2]}` : trimmed).replace(/\.git$/u, '')
  return isRepoSlug(slug) ? slug : null
}

// `repo.directory`, where in the repository the report's paths are rooted (as in npm's `repository`), read off
// whichever `repo` answered. A bare relative path, '' for the root and for anything a link would break on: a
// non-string, a `?` or `#`, or a `..`.
export function repoDirectory(repo) {
  const raw = typeof repo?.directory === 'string' ? repo.directory.trim() : ''
  const path = raw.replace(/^(?:\.\/)+/u, '').replaceAll(/^\/+|\/+$/gu, '').replaceAll(/\/{2,}/gu, '/')
  if (!path || path === '.') return ''
  if (/[?#]/u.test(path) || path.split('/').includes('..')) return ''
  return path
}
