import { createRequire } from 'node:module'

// A missing peer is thrown as the environment's error, not taken for a text that won't parse.
const require = createRequire(import.meta.url)
let oxc, parser

function load(name) {
  try {
    return require(name)
  } catch (cause) {
    throw new Error(`@preventive/compare/names.js needs the optional '${name}' peer dependency; install it (e.g. \`npm i ${name}\`)`, { cause })
  }
}

export const getOxc = () => (oxc ??= { parseSync: load('oxc-parser').parseSync, minifySync: load('oxc-minify').minifySync })
// The parser alone, as proving types alone (types.node.js) needs no minifier.
export const getParser = () => (parser ??= load('oxc-parser').parseSync)
