// For a bundle esbuild builds whole: a release one, or a dev one where the app has no metro-runtime.

import { dirname } from 'node:path'

import { buildOptions, linking, loweredOf, metroGraph, settled, withDefaults } from '@preventive/rn/src/bundle.js'
import { resolutionOf } from './resolution.js'

// options.changedAt(path): the dev bundler's version of the last change its watcher saw of it or a directory it is in.
export async function createBundler(options) {
  const run = { ...withDefaults(options), assetData: assetDataKept }
  run.resolution = resolutionOf(run)
  run.kept = (path) => keptOf(run, path)
  const graph = metroGraph(run)
  const lowered = await loweredOf(run).catch(() => ({}))
  // Always through the main module, as what runs before the entry may change.
  const context = await run.esbuild.context(buildOptions(run, graph.plugin, true, lowered))
  return {
    // `changes`: a watcher's since the build before ({ path, event }), null for a full build. `at`: a dev
    // bundler's version of the build, its files read after each change of an earlier one.
    rebuild: (onProgress = null, changes = null, at = null) => {
      graph.onProgress = onProgress
      run.changes = changes
      run.at = at
      return linking(run, () => settled(run, graph, () => context.rebuild())).catch((error) => {
        throw Object.assign(error, { files: graph.files() })
      })
    },
    dispose: () => context.dispose(),
  }
}

// Only in a build after a watcher's changes, not a full one, as a change the watcher sees lets the file go from the
// cache (dev-bundler.js's changed()). Not one read before a change of it the watcher saw: a load under way as it
// changes keeps what it read before.
export function keptOf(options, path) {
  const hit = options.changes ? options.cache?.get(path) : undefined
  if (hit === undefined) return undefined
  const since = options.changedAt?.(path) ?? null
  return since !== null && !(hit.at >= since) ? undefined : hit.result
}

// newState()'s assetData: as the build before had it, in one keptOf() keeps files in, where the watcher saw no change
// in the asset's directory since: its scales are what is there. options.assets: Map<path, { data, at }>, kept across
// builds; options.changedIn(dir): the version of the last change the watcher saw in the directory, or of it.
export function assetDataKept(options, path, make, read) {
  const { assets = null, changedIn = null, changes, at = null } = options
  const hit = changes && changedIn !== null ? assets?.get(path) : undefined
  if (hit !== undefined && hit.at >= changedIn(dirname(path))) {
    for (const file of hit.data.files) read.add(file)
    return hit.data
  }
  const data = make()
  assets?.set(path, { data, at })
  return data
}
