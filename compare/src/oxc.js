// Off Node, oxc's own WASM builds, by their `browser` condition, loaded with names.js.
import { minifySync } from 'oxc-minify'
import { parseSync } from 'oxc-parser'

export const getOxc = () => ({ parseSync, minifySync })
export const getParser = () => parseSync
