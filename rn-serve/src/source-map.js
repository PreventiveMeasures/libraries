// A bundle's source map as Metro's dev server serves it (MIT, Copyright (c) Meta Platforms, Inc. and
// affiliates).

import { resolve, sep } from 'node:path'

import { remapped, remappedSources } from '@preventive/rn/src/source-map.js'
import { inside } from './dev-bundler.js'
import { attempt } from './fingerprint.js'

// As Metro's dev server serves sources with sourcePaths=url-server, the project root first.
export const sourceRoutes = (projectRoot, watchFolders) => [['/[metro-project]/', projectRoot], ...watchFolders.map((folder, i) => [`/[metro-watchFolders]/${i}/`, folder])]

// Each segment encoded, as Metro's RootUrlMap has it: a `#` or `?` in a file's name is no fragment or query.
const encoded = (path) => path.split(sep).map(encodeURIComponent).join('/')
const urlPathOf = (path, routes) => {
  for (const [prefix, root] of routes) if (path.startsWith(root + sep)) return prefix + encoded(path.slice(root.length + 1))
  const posix = encoded(path)
  return posix.startsWith('/') ? posix : `/${posix}`
}

// Server's _getModuleSourceUrl; RN DevTools ask for url-server and excludeSource.
const servedPath = ({ routes, urlServer = false }) => (path) => (urlServer ? urlPathOf(path, routes) : path)

// `text`'s sources are relative to the project root (esbuild's cwd) or absolute.
export function servedSourceMap(text, { projectRoot, excludeSource = false, ...options }) {
  return remapped(text, { outDir: projectRoot, projectRoot, excludeSource }, servedPath(options))
}

// The same of a build's outcome (dev-bundler.js): of the module format, made of its modules' own maps, where the
// bundle's whole map would be made to be parsed and made again.
export function outcomeSourceMap(outcome, options) {
  if (outcome.mapWith === undefined) return servedSourceMap(outcome.map, options)
  const { projectRoot, excludeSource = false } = options
  return outcome.mapWith({ excludeSource, remap: (sources) => remappedSources(sources, { outDir: projectRoot, projectRoot }, servedPath(options)) })
}

export function sourceOfRequest(pathname, routes) {
  const route = routes.find(([prefix]) => pathname.startsWith(prefix))
  if (route === undefined) return undefined
  const [prefix, root] = route
  const path = attempt(() => resolve(root, ...pathname.slice(prefix.length).split('/').map(decodeURIComponent)))
  return path !== null && inside(root, path) ? path : null
}
