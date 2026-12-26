// npm-packlist's walks over ignore-walk, kept to their steps, odd ones and all: 5.1.3 over ignore-walk 5 for
// pnpm 10, 10.0.4 over 8 for pnpm 11, and pnpm 12's port of those. A walker asks its parent of each entry by a
// path from there, and reads the ignore files among its entries in ignoreFiles' order; `view` refuses what is
// not followed here.

import { basename, dirname, join, normalize } from '@preventive/vfs/path.js'
import { quote } from '../error.js'
import { isMapping } from '../manifest.js'
import { glob } from './glob.js'
import { NO_TRAVERSAL_5, caseless, compile, fromParts, rulesOf } from './minimatch.js'

const CRUFT = ['.npmignore', '.gitignore', '/.lock-wscript', '/.wafpickle-*', '/build/config.gypi', 'npm-debug.log', '.*.swp', '.DS_Store', '**/.DS_Store/**', '._*', '**/._*/**', '*.orig']
const DEFAULTS = [...CRUFT, '**/.git', '**/.svn', '**/.hg', '**/CVS', '**/.git/**', '**/.svn/**', '**/.hg/**', '**/CVS/**', '**/.npmrc']

const BUILTIN = Symbol('built-in rules')
const NECESSARY = Symbol('necessary rules')
const STRICT = Symbol('strict rules')

const MUST_HAVE_NAMES = ['readme', 'copying', 'license', 'licence']
const MUST_HAVE_RE = caseless(String.raw`^(?:readme|copying|license|licence)(?:\..*[^~$])?$`)

// npm-packlist 5's `@(readme|copying|license|licence){,.*[^~$]}`, as glob
// and minimatch 5 read it: two patterns of one part.
const MUST_HAVES_5 = ['', String.raw`\.[^/]*?[^~$]`].map((rest) => [caseless(`^${NO_TRAVERSAL_5}(?=.)(?:${MUST_HAVE_NAMES.join('|')})${rest}$`)])

// npm-packlist 10's `!/readme{,.*[^~$]}` and the like, as minimatch 10 reads them.
const MUST_HAVES_10 = MUST_HAVE_NAMES.map((name) => fromParts(true, ['', String.raw`\.[^/]*?[^~$]`].map((rest) => ['', caseless(`^${name}${rest}$`)]), '10.2'))

const relOf = (walker, entry) => (walker.rel === '' ? entry : `${walker.rel}/${entry}`)

function readRules(view, rel, minimatch, where) {
  const here = `${where}: ${quote(rel)}`
  return rulesOf([view.text(rel, here)], minimatch, here)
}

// What ignore-walk 5 and 8 make of one rule against an entry.
function ruleMatches(rule, entry, partial, base) {
  const relative = base !== undefined && rule.globParts.some((part) => part.length <= (part.at(-1) ? 1 : 2))
  return rule.test(`/${entry}`) || rule.test(entry) || (partial && (
    rule.test(`/${entry}/`) || rule.test(`${entry}/`) || (rule.negate && (rule.test(`/${entry}`, true) || rule.test(entry, true)))
    || (relative && (rule.test(`/${base}/`) || rule.test(`${base}/`) || (rule.negate && (rule.test(`/${base}`, true) || rule.test(base, true)))))))
}

function applyRules(walker, entry, partial, included, base) {
  let kept = included
  for (const file of walker.ignoreFiles) {
    for (const rule of walker.rules.get(file) ?? []) {
      if (rule.negate !== kept && ruleMatches(rule, entry, partial, base)) kept = rule.negate
    }
  }
  return kept
}

// npm-packlist 5's pathHasPkg: a package's directory in node_modules.
function packageIn(entry) {
  if (!entry.startsWith('node_modules/')) return false
  const [first, ...rest] = entry.slice('node_modules/'.length).split('/', 2)
  return first !== '' && (!first.startsWith('@') || rest.length === 1)
}

// npm-packlist 5's filterEntry over ignore-walk 5's.
function filter5(walker, entry, partial) {
  const { isProject } = walker
  if (!isProject && /^node_modules(?:$|\/)/iu.test(walker.rel)) return filter5(walker.parent, `${walker.basename}/${entry}`, partial)
  if (isProject && (entry === 'node_modules' || packageIn(entry))) return false
  if ((isProject && entry === 'package.json') || MUST_HAVE_RE.test(entry) || (isProject && entry === 'npm-shrinkwrap.json')) return true
  if (isProject && entry === 'package-lock.json') return false
  const included = isProject ? true : filter5(walker.parent, `${walker.basename}/${entry}`, partial)
  return applyRules(walker, entry, partial, included)
}

// ignore-walk 8's filterEntry, which npm-packlist 10 keeps.
function filter10(walker, entry, partial, base) {
  let included = true
  if (walker.parent !== undefined) {
    included = filter10(walker.parent, `${walker.basename}/${entry}`, partial, base ?? entry)
    if (!included && !walker.exact) return false
  }
  return applyRules(walker, entry, partial, included, base)
}

// `entries` are the directory's own, or, for npm-packlist 5's root where package.json has `files`, what
// those take.
function visit(view, walker, entries, engine, result = new Set()) {
  if (entries.length === 0) return result
  for (const entry of entries) {
    if (walker.ignoreFiles.includes(entry)) engine.readIgnore(walker, entry)
  }
  if (engine.major >= 11 && walker.rules.has('package.json')) walker.rules.delete('.npmignore')
  if (walker.rules.has('.npmignore') || (engine.major >= 11 && walker.rules.has('package.json'))) walker.rules.delete('.gitignore')
  for (const entry of entries) {
    // The partial match, for a directory, is the costlier, and only a
    // directory needs it where the whole one keeps the entry.
    const file = engine.filter(walker, entry, false)
    const dir = file ? undefined : engine.filter(walker, entry, true)
    if ((!file && !dir) || (engine.major < 12 && entry.includes('*'))) continue
    const rel = relOf(walker, entry)
    if (view.type(rel) !== 'directory') {
      if (file) result.add(rel)
    } else if (dir ?? engine.filter(walker, entry, true)) visit(view, engine.child(walker, entry, rel, file), view.entries(rel), engine, result)
  }
  return result
}

// npm-normalize-package-bin 2's bin: an object, or nothing.
function normalizeBin(pkg) {
  const { bin } = pkg
  const named = typeof bin === 'string' ? (pkg.name ? { [pkg.name]: bin } : {})
    : Array.isArray(bin) ? Object.fromEntries(bin.map((path) => [basename(String(path)), path]))
      : isMapping(bin) ? bin : {}
  const clean = Object.entries(named).map(([key, path]) => [
    join('/', basename(key.replaceAll(/[:\\]/gu, '/'))).slice(1),
    typeof path === 'string' ? join('/', path).replaceAll('\\', '/').slice(1) : '',
  ]).filter(([key, path]) => key !== '' && path !== '')
  return clean.length > 0 ? Object.fromEntries(clean) : undefined
}

// The paths a package.json's browser, main and bin name, which both npm-packlists keep.
const fieldPaths = (pkg) => [pkg.browser, pkg.main, ...Object.values(pkg.bin ?? {})].filter(Boolean)

// npm-packlist 5's mustHaveFilesFromPackage, of `pkg` with its bin normalized.
const mustHaves5 = (pkg) => [
  ...fieldPaths(pkg).map((path) => `/${path}`),
  '/package.json', '/npm-shrinkwrap.json', '!/package-lock.json', MUST_HAVES_5,
]

// npm-packlist 5's root entries where package.json has `files`: what glob
// takes of each pattern in turn, a `!` one's taken back out.
function filesEntries5(view, pkg, where) {
  const taken = new Set()
  const negates = new Set()
  for (const pattern of new Set([...pkg.files, ...mustHaves5(pkg)])) {
    const negate = typeof pattern === 'string' && pattern.match(/^!*/u)[0].length % 2 === 1
    const body = typeof pattern === 'string' ? pattern.replace(/^!+/u, '').replace(/^\.?\/+/u, '') : pattern
    for (const found of glob(view, body, where)) {
      const path = found.replace(/\/+$/u, '')
      ;(negate ? taken : negates).delete(path)
      ;(negate ? negates : taken).add(path)
    }
  }
  pkg.files = [...taken, ...[...negates].map((path) => `!${path}`)]
  return [...new Set([...taken].map((path) => path.replace(/^\/+/u, '')))]
}

// `manifest` is undefined where npm-packlist fails to parse package.json,
// which it then reads no rules of. `minimatch` is the version pnpm bundles.
export function pack10(view, manifest, where, minimatch) {
  const pkg = manifest === undefined ? undefined : { ...manifest, bin: normalizeBin(manifest) }
  const files = Array.isArray(pkg?.files)
  const rules = new Map([[BUILTIN, rulesOf([...DEFAULTS, '/package-lock.json', '/yarn.lock', '/pnpm-lock.yaml', '/archived-packages/**'], minimatch, where)]])
  const root = { rel: '', isProject: true, rules, ignoreFiles: [BUILTIN, 'package.json', '.npmignore', '.gitignore', NECESSARY] }
  const own = view.entries('').filter((entry) => entry !== '.git' && entry !== 'node_modules')
  const engine = {
    major: 10,
    filter: filter5,
    readIgnore(walker, entry) {
      if (entry !== 'package.json') walker.rules.set(entry, readRules(view, relOf(walker, entry), minimatch, where))
      else if (walker.isProject && files) walker.rules.set(entry, rulesOf(pkg.files.map((path) => `!${path}`), minimatch, where))
      else if (walker.isProject && pkg !== undefined) walker.rules.set(NECESSARY, rulesOf(mustHaves5(pkg).map((path) => (Array.isArray(path) ? fromParts(true, path, minimatch) : `!${path}`)), minimatch, where))
    },
    child: (walker, entry, rel) => ({ rel, parent: walker, basename: basename(rel), isProject: false, rules: new Map(), ignoreFiles: walker.ignoreFiles }),
  }
  return visit(view, root, files && own.includes('package.json') ? filesEntries5(view, pkg, where) : own, engine)
}

// npm-packlist 10's processPackage: package.json's rules, and the strict ones.
// pnpm from 11.28 keeps a package.yaml and a package.json5 too, by `alternates`.
function processPackage(view, walker, pkg, where, alternates) {
  const ignores = []
  const strict = ['/.git', '!/package.json', ...MUST_HAVES_10, '/.git', '/node_modules', '.npmrc', '/package-lock.json', '/yarn.lock', '/pnpm-lock.yaml', '/bun.lockb']
  for (const entry of pkg.files ?? []) {
    let file = entry.startsWith('./') ? entry.slice(1) : entry
    if (file.endsWith('/*')) file += '*'
    const type = view.type(file.replace(/^!+/u, ''))
    if (type === 'file') {
      strict.unshift(`!${file}`)
      walker.requiredFiles.push(file.startsWith('/') ? file.slice(1) : file)
    } else if (type === 'directory') ignores.push(`!${file}`, `!${file}/**`)
    else ignores.push(`!${file}`)
  }
  if (pkg.files) walker.rules.set('package.json', rulesOf(['*', ...ignores], '10.2', where))
  const fields = fieldPaths(pkg).map((path) => `!/${path}`)
  walker.rules.set(STRICT, rulesOf([...strict, ...fields, ...alternates ? ['!/package.yaml', '!/package.json5'] : []], '10.2', where))
}

// The name pnpm writes a lockfile under, before it renames it.
const STAGED_LOCKFILE = /^\.pnpm-lock\.yaml\.\d+\.[^.]+\.tmp$/u

// pnpm's normalizePackage: `./` taken off main, browser and each bin. From 11.28.10, `namesBin`, it gives a bin
// that is a string a name; before, npm-packlist takes the string's characters for the paths of its bins.
// From 11.28.11, `skipsStaged`, a lockfile being written at the top is none of the package's.
const stripDotSlash = (path) => (typeof path === 'string' ? path.replace(/^\.[/\\]/u, '') : path)

export function pack11(view, manifest, where, { alternates, namesBin, skipsStaged }) {
  const bin = namesBin && typeof manifest.bin === 'string' ? { bin: manifest.bin } : manifest.bin
  const pkg = {
    ...manifest,
    main: stripDotSlash(manifest.main),
    browser: stripDotSlash(manifest.browser),
    bin: bin !== null && typeof bin === 'object' ? Object.fromEntries(Object.entries(bin).map(([key, path]) => [key, stripDotSlash(path)])) : stripDotSlash(bin),
  }
  const defaults = rulesOf([...DEFAULTS, '/archived-packages/**'], '10.2', where)
  const walkerOf = (fields) => {
    const made = { rules: new Map([[BUILTIN, defaults]]), requiredFiles: [], ...fields }
    if (!made.isPackage) made.rules.set(STRICT, rulesOf(['/.git', ...made.requiredFiles.map((file) => `!${file}`)], '10.2', where))
    return made
  }
  const root = walkerOf({ rel: '', isPackage: true, ignoreFiles: [BUILTIN, 'package.json', '.npmignore', '.gitignore', STRICT] })
  const engine = {
    major: 11,
    filter: filter10,
    readIgnore(walker, entry) {
      if (entry === 'package.json' && walker.isPackage) processPackage(view, walker, pkg, where, alternates)
      else walker.rules.set(entry, readRules(view, relOf(walker, entry), '10.2', where))
    },
    child: (parent, entry, rel, file) => walkerOf({
      rel,
      parent,
      basename: entry,
      exact: file || filter10(parent, `${entry}/`, false),
      ignoreFiles: [BUILTIN, '.npmignore', '.gitignore', STRICT],
      requiredFiles: parent.requiredFiles.map(normalize).filter((path) => dirname(path) === entry).map((path) => basename(path)),
    }),
  }
  return visit(view, root, view.entries('').filter((entry) => !(skipsStaged && STAGED_LOCKFILE.test(entry))), engine)
}

// pnpm 12's lists of names, which no rule takes back: at any depth, and at the top.
export const VCS = new Set(['.git', '.svn', '.hg', 'CVS'])
const TOP_12 = new Set(['node_modules', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb'])

// The path of a field or of `files` as pnpm 12 reads it, and whether that stays inside.
export const fieldPath = (path) => path.replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')
export const staysInside = (path) => path !== '' && !path.includes('\\') && !path.split('/').includes('..') && path.split('/')[0] !== '.'

export function fieldPaths12({ main, browser, bin }, readsBrowser = true) {
  const bins = typeof bin === 'string' ? [bin] : isMapping(bin) ? Object.values(bin) : []
  return [main, ...readsBrowser ? [browser] : [], ...bins].filter((path) => typeof path === 'string').map(fieldPath)
}

// `!/<path>`, of that path alone, case and all.
export const reincluded = (path) => fromParts(true, [`/${path}`.split(/\/+/u).map((part) => (part === '' ? part : { test: (name) => name === part }))], '12')

// ignore-walk 8's walk as pnpm 12 has it. `reads` tells whether it reads the ignore files at the top and those
// below; `rules` are the top's own, after those. An entry `prunes` takes is left out whatever they say, and a file
// of `named` kept: of a directory they leave out, only the way to one is walked. A line with a byte order mark at
// an end matches nothing but where `trimsMark` has it taken off.
export function walkPorted(view, { defaults = [], reads, rules, named = new Set(), prunes, trimsMark }, where) {
  const includes = (walker, entry, partial) => !walker.isWay && filter10(walker, entry, partial)
  const walkerOf = (fields, readsHere, own = []) => ({
    rules: new Map([[BUILTIN, defaults], [STRICT, own]]),
    ignoreFiles: [BUILTIN, ...readsHere ? ['.npmignore', '.gitignore'] : [], STRICT],
    ...fields,
  })
  const engine = {
    major: 12,
    filter(walker, entry, partial) {
      if (prunes(entry, walker.rel === '')) return false
      const rel = relOf(walker, entry)
      return includes(walker, entry, partial) || (partial ? named.values().some((path) => path.startsWith(`${rel}/`)) : named.has(rel))
    },
    readIgnore(walker, entry) {
      const rel = relOf(walker, entry)
      if (walker.isWay || view.type(rel) !== 'file') return
      const here = `${where}: ${quote(rel)}`
      const lines = view.text(rel, here).split('\n').filter((line) => trimsMark || !/^\s*\uFEFF|\uFEFF\s*$/u.test(line))
      walker.rules.set(entry, rulesOf(lines, '12', here))
    },
    child: (parent, entry, rel) => walkerOf({
      rel,
      parent,
      basename: entry,
      isWay: !includes(parent, entry, true),
      exact: includes(parent, entry, false) || includes(parent, `${entry}/`, false),
    }, reads.below),
  }
  return visit(view, walkerOf({ rel: '' }, reads.top, rules), view.entries(''), engine)
}

// The rules pnpm 12 makes of `files`, and the files it names outright, but those a later rule leaves out. Rules
// that name a file come after the rest with `sorts`, those that leave one out last.
function filesRules12(view, files, sorts, where) {
  const rules = [compile('*', '12', where)]
  const [kept, left] = sorts ? [[], []] : [rules, rules]
  const named = new Set()
  const takes = (rule, path) => rule.test(`/${path}`) || rule.test(path)
  for (const given of files) {
    const entry = `${given.startsWith('./') ? given.slice(1) : given}${given.endsWith('/*') ? '*' : ''}`
    const here = `${where}: files[${quote(given)}]`
    const rule = compile(`!${entry}`, '12', here)
    const path = entry.replace(/^!+/u, '').replace(/^\/+/u, '')
    const type = path === '' ? 'directory' : staysInside(path) ? view.type(path) : undefined
    if (type === 'file') {
      (rule.negate ? kept : left).push(rule)
      if (!entry.startsWith('!') && takes(rule, fieldPath(entry))) named.add(fieldPath(entry))
    } else rules.push(rule, ...type === 'directory' ? [compile(`!${entry}/**`, '12', here)] : [])
  }
  if (sorts) rules.push(...kept, ...left)
  for (const path of named) if (!rules.findLast((rule) => takes(rule, path)).negate) named.delete(path)
  return { rules, named }
}

// pnpm 12's port from 12.15, `since` telling what the version that installs has.
export function pack12(view, manifest, where, since) {
  const lists = Array.isArray(manifest.files)
  const { rules, named } = lists ? filesRules12(view, manifest.files, since('12.17.0'), where) : { rules: [], named: new Set() }
  const inside = (paths) => paths.filter(staysInside).map((path) => (since('12.16.0') ? path.split('/').filter((part) => part !== '' && part !== '.').join('/') : path))
  const config = isMapping(manifest.pnpm) && typeof manifest.pnpm.config === 'string' ? [fieldPath(manifest.pnpm.config)] : []
  if (since('12.16.0')) for (const path of inside(config)) named.add(path)
  const required = [...rulesOf(['!/package.json', '!/package.yaml', '!/package.json5'], '10.2', where), ...MUST_HAVES_10, ...inside(fieldPaths12(manifest)).map(reincluded)]
  return walkPorted(view, {
    defaults: rulesOf([...CRUFT, '/archived-packages/**'], '10.2', where),
    reads: { top: !lists, below: true },
    rules: [...rules, ...required],
    named,
    prunes: (name, top) => name === '.npmrc' || VCS.has(name) || (top && (TOP_12.has(name) || (since('12.19.0') && STAGED_LOCKFILE.test(name)))),
    trimsMark: since('12.19.0'),
  }, where)
}
