import { cut, quoted } from './excerpt.js'

export class LockfileError extends Error {
  constructor(detail, where) {
    super(where === undefined ? detail : `${where}: ${detail}`)
    this.name = 'LockfileError'
    this.detail = detail
    this.where = where
  }
}

export const raise = (detail, where) => {
  throw new LockfileError(detail, where)
}

export function attempt(run, otherwise) {
  try {
    return run()
  } catch (error) {
    return otherwise(error)
  }
}

export const placed = (run, where) => attempt(run, (error) => {
  if (error instanceof LockfileError && error.where === undefined) throw new LockfileError(error.message, where)
  throw error
})

export function quote(text) {
  const short = cut(text, 200)
  return quoted(short === text ? text : `${short}\u2026`)
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u
export function at(where, key) {
  if (!IDENTIFIER.test(key)) return `${where}[${quote(key)}]`
  return where === '' ? key : `${where}.${key}`
}
