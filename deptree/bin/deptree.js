#!/usr/bin/env node
// The deptree command: `compare` sets what a package manager installed
// beside the tree deptree builds; see USAGE.

import { resolve } from 'node:path'
import process from 'node:process'
import { parseArgs, styleText } from 'node:util'
import { CompareError, formatPatch } from '@preventive/compare'
import { diffLineStyles } from '@preventive/diff/color.js'
import { LockfileError, TomlError } from '@preventive/lockfile/soldeer.js'
import { createClient } from '@preventive/upstream/github.js'
import { defaultCacheDir, setCacheDir } from '@preventive/upstream/npm.js'
import { join } from '@preventive/vfs/path.js'
import { DeptreeError, escaped } from '../src/error.js'
import { readText, typeOf } from '../src/project.js'
import { difference, leftBehind, leftOut, projectView, readSide } from './compare.js'
import { userToken } from './npmrc.js'

const USAGE = `Usage: deptree compare [options] [<dir>]

Builds the tree the lockfile in <dir> (by default .) installs, from
pnpm-lock.yaml, package-lock.json, yarn.lock, soldeer.lock, Cargo.lock or
Podfile.lock, and lists where it differs from what is on disk, every
node_modules of the project, Soldeer's dependencies, cargo's vendor or the
pods' directories and Manifest.lock in CocoaPods' Pods:

  + <path>   only in the tree
  - <path>   only on disk
  ~ <path>   in both, but of another type, content, mode or link target

A directory one side has alone is one line, ending in /. Left out unless
--all: .bin directories, state files, Soldeer's .git, what CocoaPods
generates in Pods but Manifest.lock, and directories on disk holding
nothing else. Exits 0 where the two are the same, 1 where they differ, 2
on trouble.

A pod by :podspec is built by its podspec in Pods/Local Podspecs, which
SPEC CHECKSUMS holds, and an archive by :http by the podspec's sha256 of
it. A pod by a git tag, which the lockfile holds no commit for, is not
built.

Tarballs, zips, crates, podspecs and archives are kept in ${defaultCacheDir ?? 'no cache, as no home directory is known'}.
A scoped package is fetched with its scope's token where it is set, as
ACME_CORP_NPM_TOKEN, else NPM_TOKEN_ACME_CORP, for @acme-corp/x, else with
PREVENTIVE_MEASURES_NPM_TOKEN, STASIS_NPM_TOKEN or NPM_TOKEN, else with a
~/.npmrc line of nothing but //registry.npmjs.org/:_authToken=npm_\u2026; a
Soldeer git dependency or a pod with GITHUB_TOKEN or GH_TOKEN, else
anonymously.

  --pnpm, --yarn, --npm, --soldeer, --cargo, --cocoapods <version>
                     the one that installed: by default the one
                     packageManager pins, Soldeer 0.12.0, or the
                     CocoaPods Podfile.lock names; npm's and cargo's are
                     needed
  --platform <name>  a platform the Podfile's targets are for, ios, osx,
                     tvos, visionos or watchos, once for each; needed
                     where a pod names other files on another
  --partial          compare the pods deptree downloads alone, leaving
                     out each it does not for where it is from -- a spec
                     repo but trunk, an external source but :path and
                     :podspec, a source but git by a commit and :http
                     from GitHub or Maven Central's com/facebook/, a
                     prepare_command -- and saying why
  --node <version>   the Node it installed with; by default this one
  --production       devDependencies were left out, as by pnpm install
                     --prod, npm ci --omit=dev or yarn install --production
  --metadata         fetch each package's version document from npm's
                     registry too, and hold its tarball's dist to it
  --all              list what is left out too
  --diff             follow each text file of other content with its patch,
                     as git diff writes it, for patch -p1 or git apply in
                     <dir>
  -h, --help         show this message
`

const OPTIONS = {
  pnpm: { type: 'string' },
  yarn: { type: 'string' },
  npm: { type: 'string' },
  soldeer: { type: 'string' },
  cargo: { type: 'string' },
  cocoapods: { type: 'string' },
  platform: { type: 'string', multiple: true },
  partial: { type: 'boolean' },
  node: { type: 'string' },
  metadata: { type: 'boolean', default: false },
  production: { type: 'boolean', default: false },
  all: { type: 'boolean' },
  diff: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
}

const github = () => createClient({ token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null })

// Each manager by its version flag: its lockfile, the folder it installs into, and the version where the
// flag is left out: `pinned` takes what the project pins, `unpinned` needs the flag. `development` is a
// manager that installs every dependency, there being no other kind. Its modules are loaded once a run
// gets to it, as loading every manager's takes longer than a refusal, or most compares, do.
const MANAGERS = {
  pnpm: {
    lockfile: 'pnpm-lock.yaml',
    folder: 'node_modules',
    projects: async (options) => (await import('../pnpm.js')).findPnpmProjects(options),
    build: async (options) => (await import('../pnpm.js')).buildPnpmTree(options),
  },
  yarn: {
    lockfile: 'yarn.lock',
    folder: 'node_modules',
    projects: async (options) => (await import('../yarn1.js')).findYarn1Workspaces(options),
    build: async (options) => (await import('../yarn1.js')).buildYarn1Tree(options),
  },
  npm: {
    lockfile: 'package-lock.json',
    folder: 'node_modules',
    unpinned: true,
    projects: async (options) => (await import('../npm.js')).findNpmWorkspaces(options),
    build: async (options) => (await import('../npm.js')).buildNpmTree(options),
  },
  soldeer: {
    lockfile: 'soldeer.lock',
    folder: 'dependencies',
    version: '0.12.0',
    development: true,
    projects: () => ['.'],
    build: async (options) => (await import('../soldeer.js')).buildSoldeerTree({ ...options, github: github() }),
  },
  cargo: {
    lockfile: 'Cargo.lock',
    folder: 'vendor',
    unpinned: true,
    development: true,
    projects: () => ['.'],
    build: async (options) => (await import('../cargo.js')).buildCargoTree(options),
  },
  // The pods' directories and Manifest.lock, a copy of the lockfile: what
  // else is in Pods, CocoaPods generates.
  cocoapods: {
    lockfile: 'Podfile.lock',
    folder: 'Pods',
    pinned: (project) => /^COCOAPODS: (\S+)$/mu.exec(readText(project, '/Podfile.lock', 'Podfile.lock') ?? '')?.[1],
    development: true,
    projects: () => ['.'],
    build: async (options) => (await import('../cocoapods.js')).buildCocoaPodsTree({ ...options, github: github(), manifest: true }),
  },
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  if (values.help) {
    process.stdout.write(USAGE)
    return 0
  }
  const [command, dir = '.', ...rest] = positionals
  if (command !== 'compare' || rest.length > 0) return fail(USAGE)
  const project = projectView(resolve(dir))
  const name = managerOf(project, dir, values)
  const manager = MANAGERS[name]
  if (values.production && manager.development) fail(`deptree: ${manager.lockfile}: --production is not taken: ${DEVELOPMENT[name]}\n`)
  for (const flag of ['platform', 'partial']) if (values[flag] !== undefined && name !== 'cocoapods') fail(`deptree: ${manager.lockfile}: --${flag} is taken for CocoaPods alone\n`)
  if (defaultCacheDir !== undefined) setCacheDir()
  // upstream reads it for each request, and sends it for a scoped package.
  process.env.NPM_TOKEN ||= userToken() ?? ''
  // This machine, which installed what is on disk; npm takes no libc where
  // there is none to find.
  const libc = libcOf()
  const host = { [name]: values[name] ?? manager.version ?? manager.pinned?.(project), node: values.node ?? process.versions.node, os: process.platform, cpu: process.arch, ...(name === 'npm' && libc === 'unknown' ? {} : { libc }) }
  // The disk first, as it is before anything is fetched.
  const dirs = (await manager.projects({ project, host, os: host.os })).map((at) => join(at, manager.folder))
  const disk = readSide(project, dirs)
  const files = [...disk.values()].filter((entry) => entry.type === 'file')
  note(`${manager.folder} on disk: ${files.length} files, ${size(files.reduce((sum, file) => sum + file.data.length, 0))}`)
  const tree = await manager.build({ project, host, metadata: values.metadata, platforms: values.platform, partial: values.partial, ...values.production ? { production: true } : {} })
  note(`${manager.lockfile}: ${tree.stats.files} files, ${size(tree.stats.bytes)} built`)
  // A pod --partial skips is CocoaPods' to download: its directory on disk
  // is not compared. The reason quotes what it names, as a refusal does.
  for (const { name: pod, reason } of tree.skipped ?? []) {
    note(`not compared: ${reason}`)
    for (const path of disk.keys()) if (path === `Pods/${pod}` || path.startsWith(`Pods/${pod}/`)) disk.delete(path)
  }
  const built = readSide(tree.vfs, dirs)
  const changes = difference(disk, built)
  const left = values.all ? new Set() : leftOut(changes, disk)
  const listed = changes.filter((change) => !left.has(change.path))
  // A file of other content, with its mode lines where those differ too, as
  // patch -p1 carries out no link's. One with no hunk is a binary file's, for
  // which git apply refuses the others with it. A name that ends in a space
  // git apply reads, and patch does not.
  const patch = ({ content, status }) => {
    const text = values.diff && content ? formatPatch([status]) : ''
    return text.includes('\n@@ ') ? painted(text) : ''
  }
  process.stdout.write(listed.map((change) => line(change) + patch(change)).join(''))
  note(summary(listed, left.size))
  if (name === 'pnpm') pruneHint(listed)
  return listed.length === 0 ? 0 : 1
}

// Why --production means nothing to each manager that installs everything.
const DEVELOPMENT = {
  soldeer: 'Soldeer has no devDependencies to leave out',
  cargo: 'cargo vendor vendors dev-dependencies too',
  cocoapods: 'CocoaPods installs every pod the Podfile asks for',
}

// The one a version flag names, or else the one whose lockfile is there.
function managerOf(project, dir, values) {
  const names = Object.keys(MANAGERS)
  const named = names.filter((name) => values[name] !== undefined)
  const [name, ...others] = named.length > 0 ? named : names.filter((n) => typeOf(project, MANAGERS[n].lockfile) === 'file')
  if (name === undefined) fail(`deptree: ${dir}: no ${names.map((n) => MANAGERS[n].lockfile).join(', ')}\n`)
  if (others.length > 0) fail(`deptree: ${dir}: give one of --${[name, ...others].join(', --')}, for the package manager that installed\n`)
  if (MANAGERS[name].unpinned && values[name] === undefined) fail(`deptree: ${MANAGERS[name].lockfile}: give --${name} <version>, the ${name} that installed, which no file pins\n`)
  return name
}

// As pnpm's detect-libc tells it, from Node's report, which leaves out the
// network, whose reverse DNS can stall.
function libcOf() {
  if (process.platform !== 'linux') return 'unknown'
  process.report.excludeNetwork = true
  const { header, sharedObjects } = process.report.getReport()
  if (header.glibcVersionRuntime) return 'glibc'
  return sharedObjects.some((file) => file.includes('libc.musl-') || file.includes('ld-musl-')) ? 'musl' : 'unknown'
}

const MARKS = { '+': 'green', '-': 'red', '~': 'yellow' }

// A path is whatever a tarball spells: escaped, so that no name can act on a
// terminal or break a line, a backslash doubled first so an escape reads as one.
const shown = (text) => escaped(text.replaceAll('\\', '\\\\'))

function line({ mark, path, type, what }) {
  const slash = mark !== '~' && type === 'directory' ? '/' : ''
  const why = what === undefined ? '' : `  (${shown(what)})`
  return `${styleText(MARKS[mark], `${mark} ${shown(path)}${slash}`, { stream: process.stdout })}${why}\n`
}

// On a terminal, a diff's lines escaped as names are, but for tabs and
// backslashes, and painted; elsewhere byte for byte, for patch to apply.
function painted(patch) {
  if (!process.stdout.isTTY) return patch
  const styles = diffLineStyles(patch)
  return patch.split('\n').map((text, i) => {
    const plain = text.split('\t').map(escaped).join('\t')
    return styles?.[i] ? styleText(styles[i], plain, { stream: process.stdout }) : plain
  }).join('\n')
}

function summary(changes, left) {
  const count = (mark) => changes.filter((change) => change.mark === mark).length
  const counts = changes.length === 0 ? 'the same' : `${count('+')} only in the tree, ${count('-')} only on disk, ${count('~')} different`
  return left === 0 ? counts : `${counts}; ${left} left out (--all lists them)`
}

function pruneHint(changes) {
  const count = changes.filter(leftBehind).length
  if (count === 0) return
  const [what, them] = count === 1 ? ['a package', 'it'] : [`${count} packages`, 'them']
  note(`${what} in node_modules/.pnpm that the lockfile no longer installs, as pnpm keeps for a while: \`pnpm prune\` removes ${them}, and so does every install with modulesCacheMaxAge: 0 in pnpm-workspace.yaml`)
}

const UNITS = ['B', 'KiB', 'MiB', 'GiB']
function size(bytes) {
  const unit = Math.max(0, UNITS.findLastIndex((_, i) => bytes >= 1024 ** i))
  return unit === 0 ? `${bytes} B` : `${(bytes / 1024 ** unit).toFixed(1)} ${UNITS[unit]}`
}

// A refusal says what and where: deptree's, its readers', compare's, the system's on a call it names,
// parseArgs's, or of a host version deptree cannot take. Anything else is a bug, and shows its stack.
const REFUSALS = [DeptreeError, LockfileError, TomlError, CompareError]
const refused = (error) => REFUSALS.some((type) => error instanceof type) || typeof error?.syscall === 'string' || String(error?.code).startsWith('ERR_PARSE_ARGS_') || (error instanceof TypeError && error.message.startsWith('host.'))
function describe(error) {
  if (!refused(error)) return error?.stack ?? String(error)
  const lines = [error.message]
  for (let cause = error.cause; cause instanceof Error; cause = cause.cause) {
    if (!lines.some((text) => text.includes(cause.message))) lines.push(`  ${cause.message}`)
  }
  return lines.join('\n')
}

const note = (text) => process.stderr.write(`${text}\n`)
const fail = (message) => {
  process.stderr.write(message)
  process.exit(2)
}

// A reader that has read enough, as `head` or a pager quit, is no trouble.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error) => {
    if (error.code !== 'EPIPE') throw error
  })
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  note(`deptree: ${describe(error)}`)
  process.exitCode = 2
}
