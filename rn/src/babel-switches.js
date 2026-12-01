// rn.config.json's `babel`: a plugin switched on runs on every file, even where rn would skip it or have
// esbuild lower its syntax, after the config's plugins if they lack it.

import { createRequire } from 'node:module'
import { join } from 'node:path'

export const FORCED = Symbol('rn: switched on in rn.config.json')

// `entries` is [[name, on]], each named by its plugin key, package or path.
export function switchesOf(core, entries, options, config) {
  const load = (plugin) => core.loadOptionsSync({ ...options, babelrc: false, configFile: false, plugins: [plugin] }).plugins[0] ?? null
  let items = null
  const errors = []
  const loaded = (name) => {
    try {
      return load(name)
    } catch (error) {
      // No module of that name: it is a plugin key.
      if (error.code === 'MODULE_NOT_FOUND') return null
      let resolved = null
      try {
        resolved = createRequire(join(options.cwd, 'package.json')).resolve(name)
      } catch {}
      items ??= core.loadPartialConfigSync(config)?.options.plugins ?? []
      const item = items.find(({ file }) => file !== undefined && (file.request === name || file.resolved === resolved))
      try {
        if (item !== undefined) return load([item.value, item.options])
      } catch {}
      const why = error.message.replace(/^\[BABEL\][^:]*: /u, '').replace(/\s*\(While processing:[^)]*\)\s*$/u, '')
      errors.push(`rn.config.json's babel names ${name}, which Babel can't load without its options (${why}), and the Babel config has no plugin of it to take them from: name it by its key, as --profile shows it`)
      return null
    }
  }
  const byKey = new Map()
  for (const [name, on] of entries) {
    const plugin = loaded(name)
    const key = plugin?.key ?? name
    byKey.delete(key)
    byKey.set(key, { key, name, on, plugin })
  }
  const all = [...byKey.values()]
  const keys = (on) => new Set(all.filter((each) => each.on === on).map(({ key }) => key))
  return { off: keys(false), on: keys(true), added: all.filter(({ on }) => on), errors }
}
