import { LockfileError, quote } from '../error.js'
import { checkNormalName } from '../python/pep508.js'
import { isDateTime } from '../toml/datetime.js'
import { checker, string, stringsOf, tableOf } from '../toml/shape.js'

// The url crate leaves a `^` in a path as it is, where the URL standard escapes it; neither takes one in a host.
const whatwg = (value) => value.replace(/^[^?#]*/u, (path) => path.replaceAll('^', '%5E'))

// As the url crate writes it, as uv writes one: an archive's or a file's with the credentials it was given.
export function checkUrl(value, where, schemes = ['https:', 'http:', 'file:']) {
  const url = URL.parse(string(value, where))
  if (url === null || url.href !== whatwg(value) || !schemes.includes(url.protocol)) {
    throw new LockfileError(`${quote(value)} is not a URL in normal form, of ${schemes.map((scheme) => scheme.slice(0, -1)).join(', ')}`, where)
  }
  return url
}

// Of an index or a repository, whose credentials uv leaves out, but for the user of `ssh://git@host`.
export function checkBareUrl(value, where, schemes) {
  const url = checkUrl(value, where, schemes)
  const user = url.protocol === 'ssh:' && url.username === 'git' ? '' : url.username
  if (user !== '' || url.password !== '') throw new LockfileError(`${quote(value)} has credentials in it, which uv does not write`, where)
  return url
}

// As jiff writes a timestamp.
export const checkTime = checker((text) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(text) && isDateTime(text), 'a UTC timestamp')

export const names = stringsOf(checkNormalName)

export const byName = (value, where, read) => tableOf(value, where, checkNormalName, read)
