import { requireOfNpm } from '../yarn1/semver.js'

// npm's own packages, from the npm beside node, as the reference to hold
// this reader to: npm-package-arg, which reads a spec, and Arborist, which
// loads a lockfile into a tree.
export const npa = requireOfNpm('node_modules/npm-package-arg')
export const Arborist = requireOfNpm('node_modules/@npmcli/arborist')
export const calcDepFlags = requireOfNpm('node_modules/@npmcli/arborist/lib/calc-dep-flags.js')
export const resetDepFlags = requireOfNpm('node_modules/@npmcli/arborist/lib/reset-dep-flags.js')
export const { version: npmVersion } = requireOfNpm('package.json')
