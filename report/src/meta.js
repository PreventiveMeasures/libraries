// Triage's report view (ui/view/ingest.js) and OPFS index (client/bundle-finding-index.js) project these onto the
// findings, so one run and a deduplicated dump read alike.
export const META_FIELDS = ['type', 'model', 'think', 'effort', 'exportsMode']

// Field by field, as `deduplicate` stamps only `model` per finding; null counts as absent, as JSON can't tell them
// apart. A source-marked report gives none: it is one analyzer, and its `type` is a category, not a run.
export function inheritReportMeta(finding, data) {
  if (data.source) return
  for (const key of META_FIELDS) {
    if (finding[key] == null && data[key] != null) finding[key] = data[key]
  }
}

const GITHUB_URL_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/iu
const SLUG_RE = /^[\w.-]+\/[\w.-]+$/u

export function isRepoSlug(s) {
  return SLUG_RE.test(s)
}

// Not by `/\/+$/u`, which reads a run of slashes again from each of them.
function trimSlashes(s) {
  let end = s.length
  while (s[end - 1] === '/') end--
  return s.slice(0, end)
}

// Findings don't inherit it: theirs names the repo of the file they sit in, a dependency's under `node_modules/`.
export function reportRepoGithub(data) {
  const raw = data?.repo?.github
  if (typeof raw !== 'string') return null
  const trimmed = trimSlashes(raw.trim())
  if (!trimmed) return null
  const url = GITHUB_URL_RE.exec(trimmed)
  const slug = (url ? `${url[1]}/${url[2]}` : trimmed).replace(/\.git$/u, '')
  return isRepoSlug(slug) ? slug : null
}

// Where in the repository the report's paths are rooted, as in npm's `repository.directory`; '' for the root and
// for anything a link would break on.
export function repoDirectory(repo) {
  const raw = typeof repo?.directory === 'string' ? repo.directory.trim() : ''
  const path = trimSlashes(raw.replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')).replaceAll(/\/{2,}/gu, '/')
  if (!path || path === '.') return ''
  if (/[?#]/u.test(path) || path.split('/').includes('..')) return ''
  return path
}
