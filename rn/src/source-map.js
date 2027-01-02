// As `react-native bundle --sourcemap-output` writes a source map: absolute source paths, with node_modules on
// the ignore list (MIT, Copyright (c) Meta Platforms, Inc. and affiliates).

import { relative, resolve } from 'node:path'

// bundle()'s namespaces.
const NAMESPACED = /^metro-([a-z]+):(.*)$/su
const THIRD_PARTY = /(?:^|[/\\])node_modules[/\\]/u

// esbuild writes a path in a map as a URL, but for transform()'s, and reads one so in a map it is given.
export const withUrl = (map, path) => map.replace(JSON.stringify(path), () => JSON.stringify(path.replaceAll(/[%#?]/gu, encodeURIComponent)))
export const sourcePath = (source) => {
  try {
    return decodeURIComponent(source)
  } catch {
    // Of a map a package has, not one esbuild wrote.
    return source
  }
}

// A map's `sources` written so, with the indices of those to ignore. They are relative to `outDir`.
export function remappedSources(given, { outDir, projectRoot }, sourceOf) {
  const ignored = []
  const sources = given.map((source, i) => {
    const namespaced = NAMESPACED.exec(source)
    if (namespaced !== null && namespaced[1] !== 'polyfill' && namespaced[1] !== 'asset') return source
    const path = namespaced === null ? resolve(outDir, sourcePath(source)) : resolve(projectRoot, namespaced[2])
    if (THIRD_PARTY.test(path)) ignored.push(i)
    return sourceOf(path)
  })
  return { sources, ignored }
}

// `text` is esbuild's map of a bundle written to `outDir`.
export function remapped(text, { outDir, projectRoot, excludeSource = false }, sourceOf) {
  const map = JSON.parse(text)
  const { sources, ignored } = remappedSources(map.sources, { outDir, projectRoot }, sourceOf)
  return JSON.stringify({ version: map.version, sources, ...(!excludeSource && { sourcesContent: map.sourcesContent }), names: map.names, mappings: map.mappings, ...(ignored.length > 0 && { x_google_ignoreList: ignored }) })
}

export function metroSourceMap(text, { outDir, projectRoot, sourcesRoot = null }) {
  return remapped(text, { outDir, projectRoot }, (path) => (sourcesRoot === null ? path : relative(sourcesRoot, path)))
}
