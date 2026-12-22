#!/usr/bin/env node
// Installs a project's dependencies with deptree: builds the tree its lockfile installs in memory, whole and
// checked before anything on disk changes, then writes it out. Not part of the published package; see USAGE.

import { lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { defaultCacheDir, setCacheDir } from '@preventive/upstream/npm.js'
import { projectView } from '../bin/compare.js'
import { userToken } from '../bin/npmrc.js'
import { DeptreeError } from '../src/error.js'
import { typeOf } from '../src/project.js'

const USAGE = `Usage: node deptree/scripts/install.js [options] [<dir>]

Writes the node_modules the lockfile in <dir> (by default .) installs, from
package-lock.json, pnpm-lock.yaml or yarn.lock, as the manager itself would
with --ignore-scripts, but for what deptree builds none of: the .bin
directories, so no command is on a script's PATH, and the manager's record of
the install. Tarballs are cached as the deptree command caches them.

  --npm <version>    install as this npm: by default 11.21.0
  --pnpm <version>   as this pnpm: by default the one packageManager pins
  --yarn <version>   as this yarn 1: by default the one packageManager pins
  --production       leave devDependencies out
  --clean            remove each node_modules there is, once the tree is
                     built; without it, one is refused
  -h, --help         show this message
`

const OPTIONS = {
  npm: { type: 'string' },
  pnpm: { type: 'string' },
  yarn: { type: 'string' },
  production: { type: 'boolean', default: false },
  clean: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h' },
}

// Loaded once chosen, as loading all three takes longer than a small install.
const MANAGERS = {
  npm: {
    lockfile: 'package-lock.json',
    version: '11.21.0',
    load: async () => {
      const { buildNpmTree, findNpmWorkspaces } = await import('../npm.js')
      return { build: buildNpmTree, projects: findNpmWorkspaces }
    },
  },
  pnpm: {
    lockfile: 'pnpm-lock.yaml',
    load: async () => {
      const { buildPnpmTree, findPnpmProjects } = await import('../pnpm.js')
      return { build: buildPnpmTree, projects: findPnpmProjects }
    },
  },
  yarn: {
    lockfile: 'yarn.lock',
    load: async () => {
      const { buildYarn1Tree, findYarn1Workspaces } = await import('../yarn1.js')
      return { build: buildYarn1Tree, projects: findYarn1Workspaces }
    },
  },
}

class UsageError extends Error {}

function managerOf(project, values) {
  const names = Object.keys(MANAGERS)
  const named = names.filter((name) => values[name] !== undefined)
  const found = named.length > 0 ? named : names.filter((name) => typeOf(project, `/${MANAGERS[name].lockfile}`) === 'file')
  if (found.length === 0) throw new UsageError(`no ${names.map((name) => MANAGERS[name].lockfile).join(', ')}`)
  if (found.length > 1) throw new UsageError(`give one of --${found.join(', --')}`)
  return found[0]
}

// npm takes no libc but on Linux, where pnpm takes `unknown`.
function hostOf(name, version) {
  const host = { [name]: version, node: process.versions.node, os: process.platform, cpu: process.arch }
  if (process.platform !== 'linux') return name === 'npm' ? host : { ...host, libc: 'unknown' }
  process.report.excludeNetwork = true // whose reverse DNS can stall
  return { ...host, libc: process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl' }
}

// What is under `dir` in the tree, into a directory made here: each parent comes before what is in it, and `wx`
// and mkdir take nothing that is there already, so nothing is written over or through a link.
function writeDir(vfs, dir, root) {
  const base = join(root, dir)
  for (const { name, type, mode, data, linkname } of vfs.entries(`/${dir}`)) {
    const path = join(base, name)
    if (type === 'directory') mkdirSync(path, { mode })
    else if (type === 'file') writeFileSync(path, data, { mode, flag: 'wx' })
    else if (type === 'symlink') symlinkSync(linkname, path)
    else throw new Error(`a ${type} in the tree: ${path}`)
  }
}

const isThere = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined
const seconds = (from, to) => `${((to - from) / 1000).toFixed(2)} s`

async function main() {
  const { values, positionals: [dir = '.', ...rest] } = parseArgs({ options: OPTIONS, allowPositionals: true })
  if (values.help) return process.stdout.write(USAGE)
  if (rest.length > 0) throw new UsageError('give one directory')
  const root = resolve(dir)
  const project = projectView(root)
  const name = managerOf(project, values)
  const { lockfile, version, load } = MANAGERS[name]
  if (defaultCacheDir !== undefined) setCacheDir()
  process.env.NPM_TOKEN ||= userToken() ?? '' // upstream reads it for each request, and sends it for a scoped package
  const host = hostOf(name, values[name] ?? version)

  const start = performance.now()
  const { build, projects } = await load()
  const dirs = projects({ project, host, os: host.os }).map((at) => join(at, 'node_modules'))
  const there = dirs.filter((at) => isThere(join(root, at)))
  if (there.length > 0 && !values.clean) throw new UsageError(`${there.join(', ')} already there: give --clean to remove`)
  const { vfs, stats } = await build({ project, host, metadata: false, production: values.production })
  const built = performance.now()
  for (const at of there) rmSync(join(root, at), { recursive: true })
  const removed = performance.now()
  process.umask(0) // so that each mode is the tree's, which has the manager's umask in it
  for (const at of dirs) if (typeOf(vfs, `/${at}`, false) !== undefined) writeDir(vfs, at, root)
  const written = performance.now()

  const removal = there.length > 0 ? `, the old removed in ${seconds(built, removed)}` : ''
  process.stderr.write(`${lockfile}: ${stats.installed} packages, ${stats.files} files, ${(stats.bytes / 2 ** 20).toFixed(1)} MiB: built in ${seconds(start, built)}${removal}, written in ${seconds(removed, written)}\n`)
}

try {
  await main()
} catch (error) {
  // `host.` is of a version deptree cannot take, or was not told.
  const said = error instanceof UsageError || error instanceof DeptreeError || error?.name === 'LockfileError' || error?.message.startsWith('host.')
  process.stderr.write(`install: ${said ? error.message.replace(/^host\./u, '--') : error?.stack ?? error}\n`)
  process.exitCode = 2
}
