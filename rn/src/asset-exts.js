// Nothing here runs the project's Metro config: this is for tools that must not (stasis).

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'

import { defaults } from './defaults.js'
import { metroAssetExts, scanMetroAssetExts } from './metro-config.js'
import { added, metroConfigOf, readRnConfig } from './rn-config.js'

function locateOxc(projectRoot) {
  const fromHere = createRequire(import.meta.url)
  let path
  try {
    path = fromHere.resolve('oxc-parser', { paths: [projectRoot, import.meta.dirname] })
  } catch {
    return null
  }
  return fromHere(path)
}

// Null where only a parser could tell.
function listedIn(config, source, parser) {
  if (config.endsWith('.json')) {
    // With no byte order mark, as Node's require has it.
    const json = JSON.parse(source.replace(/^\uFEFF/u, ''))
    return (basename(config) === 'package.json' ? json.metro : json)?.resolver?.assetExts ?? []
  }
  if (parser === null) return scanMetroAssetExts(source)
  const { program, errors = [] } = parser.parseSync(config, source, { sourceType: 'unambiguous' })
  // Where it can't go on; past an error Node has none of in CommonJS (a top-level return), it reads the rest.
  if (errors.length > 0 && program.body.length === 0) throw new SyntaxError(errors[0].message)
  return metroAssetExts(program)
}

export function readMetroAssetExts(projectRoot, { file = null, oxc } = {}) {
  const rnConfig = readRnConfig(projectRoot, (message) => {
    throw new Error(message)
  })
  if (rnConfig.assetExts !== undefined) return added(defaults.assetExts, rnConfig.assetExts)
  const given = metroConfigOf(file, rnConfig)
  if (given === false) return [...defaults.assetExts]
  const config = resolve(projectRoot, given ?? 'metro.config.js')
  if (!existsSync(config)) {
    if (given === null) return [...defaults.assetExts]
    throw new Error(`no such Metro config: ${given}`)
  }
  const source = readFileSync(config, 'utf8')
  const parser = oxc === undefined ? locateOxc(projectRoot) : oxc
  const name = given ?? 'metro.config.js'
  let listed
  try {
    listed = listedIn(config, source, parser)
  } catch (error) {
    throw new Error(`cannot read the assetExts of ${name}: ${error.message}`, { cause: error })
  }
  if (listed === null) throw new Error(`reading the assetExts of ${name} needs oxc-parser: npm i -D oxc-parser`)
  return [...defaults.assetExts, ...listed]
}
