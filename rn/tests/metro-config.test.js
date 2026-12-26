import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

import { metroAssetExts, scanMetroAssetExts } from '../metro-config.js'

const { parseSync } = createRequire(import.meta.url)('oxc-parser')
const program = (source, file = 'metro.config.js') => parseSync(file, source, { sourceType: 'unambiguous' }).program

// [label, metro.config.js, what the AST reader reads, what the scan reads (null: a parser is needed)]
const CONFIGS = [
  ['a spread of the defaults and a string', [
    "const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config')",
    'const defaultConfig = getDefaultConfig(__dirname)',
    '/**',
    ' * Metro configuration',
    ' * https://reactnative.dev/docs/metro',
    ' *',
    " * @type {import('@react-native/metro-config').MetroConfig}",
    ' */',
    'const config = {',
    '  resolver: {',
    "    assetExts: [...defaultConfig.resolver.assetExts, 'riv'],",
    "    sourceExts: [...defaultConfig.resolver.sourceExts, 'svg'],",
    '  },',
    '}',
    'module.exports = mergeConfig(defaultConfig, config)',
  ], ['riv'], ['riv']],
  ['no assetExts', ["module.exports = { resolver: { sourceExts: ['ts'] } }"], [], []],
  ['several strings, a trailing comma', ["module.exports = { resolver: { assetExts: [ ...defaults.assetExts, 'riv', \"lottie\", ] } }"], ['riv', 'lottie'], ['riv', 'lottie']],
  ['pushed', ["config.resolver.assetExts.push('lottie')"], ['lottie'], null],
  ['a quoted key', ["module.exports = { resolver: { 'assetExts': [...defaults.assetExts, 'riv'] } }"], ['riv'], null],
  ['commented out', ["// assetExts: [...defaults.assetExts, 'svg'],", "module.exports = { assetExts: [...defaults.assetExts, 'riv'] }"], ['riv'], null],
  ['in a block comment', ['/*', "  assetExts: [...defaults.assetExts, 'svg'],", '*/', 'module.exports = {}'], [], null],
  ['in a template', ['const doc = `', "  assetExts: [...defaults.assetExts, 'svg'],", '`', 'module.exports = {}'], [], null],
  ['in a string', ['const doc = "assetExts: [...defaults.assetExts, \'svg\']"', 'module.exports = {}'], [], null],
  ['also in a comment', ['// assetExts: also lottie, below', "module.exports = { assetExts: [...defaults.assetExts, 'riv'] }"], ['riv'], null],
  ['through a variable and a branch', ["const extra = ['riv']", 'module.exports = { resolver: { assetExts: [...base, ...(web ? [] : extra)] } }'], ['riv'], null],
  ['filtered, then concatenated', ["const c = { resolver: { assetExts: base.filter((ext) => ext !== 'svg').concat(['riv']) } }"], ['riv'], null],
  ['through optional chains', ["config.resolver.assetExts = config.resolver.assetExts?.concat(['riv'])", "const c = { assetExts: config?.resolver?.assetExts?.filter((ext) => ext !== 'svg').concat('glb') }"], ['riv', 'glb'], null],
  ['of a quoted member, and a computed key', ["config.resolver['assetExts'].push('riv')", "config['resolver']['assetExts']['push']('glb')", "const c = { ['assetExts']: ['vrm'] }"], ['riv', 'glb', 'vrm'], null],
  ['of another computed member', ["config.resolver[assetExts].push('riv')"], [], null],
  ['made a set, or spliced in', ["config.resolver.assetExts = [...new Set([...config.resolver.assetExts, 'riv'])]", "config.resolver.assetExts.splice(0, 0, 'glb')"], ['riv', 'glb'], null],
]

describe('metroAssetExts and scanMetroAssetExts', () => {
  for (const [label, lines, ast, scan] of CONFIGS) {
    it(`read ${label}`, () => {
      const source = lines.join('\n')
      assert.deepEqual(metroAssetExts(program(source)), ast)
      assert.deepEqual(scanMetroAssetExts(source), scan)
    })
  }

  it("read a TypeScript config's, through its assertions", () => {
    const source = "config.resolver!.assetExts!.push('riv')\n;(config.resolver as any).assetExts = ['glb'] as string[]\nexport default { resolver: { assetExts: (['vrm'] satisfies string[]) } }\n"
    assert.deepEqual(metroAssetExts(program(source, 'metro.config.ts')), ['riv', 'glb', 'vrm'])
    assert.equal(scanMetroAssetExts(source), null)
  })
})

describe('metro-config.js', () => {
  it('is pure, of no file: it imports nothing (the files are asset-exts.js\'s)', () => {
    assert.doesNotMatch(readFileSync(new URL('../src/metro-config.js', import.meta.url), 'utf8'), /^\s*(?:import|export\s.*\sfrom)\s/mu)
  })
})
