// metroGraph()'s onResolve and onLoad, without its graph, polyfills or prelude.

import { isAbsolute, join, resolve } from 'node:path'

import { assetModule } from './assets.js'
import { ASSET, EMPTY, assetDataOf, importResolution, resolvedModule } from './build-host.js'
import { TS_AS_JS, assetLoaded, loadCached, loweredAt, notResolved, resolvedAs, supportedOf, withDefaults } from './bundle.js'
import { esbuildPath, realPath } from './esbuild-names.js'
import { TRANSFORM_PROFILES, bigBuild, buildEnvOf, defines, flowStripper, peers, projectBabel } from './cli.js'
import { diskHost } from './defaults.js'
import { createMetroResolver } from './resolve.js'
import { reactNativeOf } from './serializer.js'

const refuse = (message) => {
  throw new TypeError(`createMetroLoader: ${message}`)
}
const fail = (message) => {
  throw new Error(`createMetroLoader: ${message}`)
}

export function createMetroLoader(options) {
  if (options === null || typeof options !== 'object') refuse('takes an options object')
  const { projectRoot, platform, esbuild, dev = false, sourcemap = false, transformProfile = 'default', resolver = {}, aliases = null, assetSource = null } = options
  if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) refuse('projectRoot is an absolute path')
  if (typeof platform !== 'string' || platform.length === 0) refuse('platform is a platform name, e.g. ios')
  if (typeof esbuild?.transform !== 'function') refuse('esbuild is the esbuild module the build is made with')
  if (typeof dev !== 'boolean' || typeof sourcemap !== 'boolean') refuse('dev and sourcemap are booleans')
  if (!TRANSFORM_PROFILES.includes(transformProfile)) refuse(`transformProfile is one of ${TRANSFORM_PROFILES.join(', ')}`)
  if (resolver === null || typeof resolver !== 'object') refuse("resolver is Metro's resolver options")
  if (aliases !== null && typeof aliases !== 'function') refuse("aliases is babel-aliases.js's createAliases() of the aliases")
  if (assetSource !== null && typeof assetSource !== 'function') refuse("assetSource is a function of an asset's path to its module's source")
  const project = peers(projectRoot, fail)
  const define = defines(dev, [], fail)
  const shellBabelEnv = process.env.BABEL_ENV
  const envFor = (forDev) => buildEnvOf(forDev, defines(forDev, [], fail), shellBabelEnv)
  const target = projectBabel(projectRoot, project, fail, { sourceMaps: sourcemap, transformProfile, oneBuild: true, warm: aliases === null && bigBuild(project), envFor })?.({ platform, dev }) ?? null
  if (target !== null && aliases !== null) {
    target.babel.close()
    fail("aliases map the imports where no Babel runs: the project's Babel config has its aliases")
  }
  const run = withDefaults({ projectRoot, esbuild, stripFlow: flowStripper(project, target !== null), babel: target?.babel, babelPlugins: target?.babelPlugins, sourcemap, cache: new Map() })
  const resolveModule = createMetroResolver({ ...resolver, host: diskHost, dev })
  const resolution = importResolution(resolveModule, { platform, aliases })
  const assetOf = assetSource ?? metroAssets(resolveModule, projectRoot, platform)
  const resolved = new Set()
  const file = (path) => {
    resolved.add(path)
    return { path: esbuildPath(path) }
  }
  let supported = null
  return {
    define,
    tsconfigRaw: target === null ? undefined : TS_AS_JS,
    supported: () => (supported ??= loweredAt(run.babelPlugins, join(projectRoot, 'index.js')).then((lowered) => supportedOf(run.babel, lowered))),
    resolve({ path, importer, namespace, resolveDir, kind, pluginData }) {
      const dir = resolveDir || projectRoot
      if (kind === 'entry-point') {
        try {
          return file(diskHost.realpath(resolve(dir, path)))
        } catch {
          return undefined
        }
      }
      const from = namespace === 'file' ? realPath(importer) : namespace === ASSET ? resolve(projectRoot, importer) : join(dir, 'index.js')
      const imported = { path, kind, pluginData: namespace === 'file' ? pluginData : undefined }
      return resolvedAs(projectRoot, resolvedModule(resolution(from, path, kind, imported.pluginData)), file, imported)
    },
    async load({ path, namespace = 'file' }) {
      if (namespace === EMPTY) return { contents: '', loader: 'js' }
      if (namespace === ASSET) return assetLoaded(projectRoot, path, assetOf)
      const real = realPath(path)
      if (!resolved.has(real)) return notResolved(projectRoot, real)
      return await loadCached(run, real, await diskHost.readFileAsync(real))
    },
    realPath,
    close: async () => {
      await target?.babel.close()
    },
  }
}

function metroAssets(resolveModule, projectRoot, platform) {
  let registry = null
  return (path) => {
    registry ??= reactNativeOf(resolveModule, diskHost, join(projectRoot, 'package.json'), platform).assetRegistryPath
    return assetModule(assetDataOf({ projectRoot, platform, host: diskHost }, path), registry)
  }
}
