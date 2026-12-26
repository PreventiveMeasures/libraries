import { parseVersion } from '../crate/semver.js'
import { checker, string } from '../toml/shape.js'

export { array, boolean, checkListedOnce, checker, entries, kind, refuse, string, strings, stringsOf, table, tableOf } from '../toml/shape.js'

// As cargo takes names, less what is not ASCII.
export const checkCrateName = checker((text) => /^[A-Z_a-z][\w-]*$/u.test(text), 'a package name')
export const checkCrateVersion = checker((text) => parseVersion(text) !== undefined, 'a version')
export const checkFeature = checker((text) => /^\w[\w+.-]*$/u.test(text), 'a feature name')

// Cargo trims the version of [package], and no other.
const PADDED = /^\p{White_Space}*([\w+.-]+)\p{White_Space}*$/u
export const readVersion = (value, where) => checkCrateVersion(PADDED.exec(string(value, where))?.[1] ?? value, where)

export const isStrings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
