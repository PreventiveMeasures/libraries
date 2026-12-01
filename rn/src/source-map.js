// As `react-native bundle --sourcemap-output` writes a source map: absolute source paths, with node_modules on
// the ignore list (MIT, Copyright (c) Meta Platforms, Inc. and affiliates).

import { relative, resolve } from 'node:path'

// bundle()'s namespaces.
const NAMESPACED = /^metro-([a-z]+):(.*)$/su
const THIRD_PARTY = /(?:^|[/\\])node_modules[/\\]/u

// `text` is esbuild's map of a bundle written to `outDir`.
export function remapped(text, { outDir, projectRoot, excludeSource = false }, sourceOf) {
  const map = JSON.parse(text)
  const ignored = []
  const sources = map.sources.map((source, i) => {
    const namespaced = NAMESPACED.exec(source)
    if (namespaced !== null && namespaced[1] !== 'polyfill' && namespaced[1] !== 'asset') return source
    const path = namespaced === null ? resolve(outDir, source) : resolve(projectRoot, namespaced[2])
    if (THIRD_PARTY.test(path)) ignored.push(i)
    return sourceOf(path)
  })
  return JSON.stringify({ version: map.version, sources, ...(!excludeSource && { sourcesContent: map.sourcesContent }), names: map.names, mappings: map.mappings, ...(ignored.length > 0 && { x_google_ignoreList: ignored }) })
}

export function metroSourceMap(text, { outDir, projectRoot, sourcesRoot = null }) {
  return remapped(text, { outDir, projectRoot }, (path) => (sourcesRoot === null ? path : relative(sourcesRoot, path)))
}
