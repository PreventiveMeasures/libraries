import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseGitmodules } from '../../foundry.js'
import { plain, refusal } from '../helpers.js'

// .gitmodules as git writes it, and as people write it by hand in the forms
// git reads alike; then each thing git refuses, ignores, reads two ways, or
// reads to a path or a URL nothing can be installed from, refused with a
// message that says where and why.

const BASE = `[submodule "lib/a"]
\tpath = lib/a
\turl = https://github.com/o/a
[submodule "lib/b"]
\tpath = lib/b
\turl = git@github.com:o/b.git
\tbranch = main
`

const LOOSE = { checkUrls: false }

const refuses = (text, message, where, options) => assert.throws(() => parseGitmodules(text, options), refusal(message, where))

const add = (lines) => `${BASE}${lines}\n`
// BASE and a submodule `c` of these lines.
const addC = (...lines) => add(['[submodule "c"]', ...lines].join('\n\t'))
const addFrom = (url) => addC('path = c', `url = ${url}`)

describe('.gitmodules, as git reads it', () => {
  it('reads each submodule by name: its path, url and branch', () => {
    assert.deepEqual(plain(parseGitmodules(BASE)), {
      'lib/a': { path: 'lib/a', url: 'https://github.com/o/a', branch: undefined },
      'lib/b': { path: 'lib/b', url: 'git@github.com:o/b.git', branch: 'main' },
    })
  })

  it('reads a name other than the path, as git does', () => {
    const submodules = parseGitmodules('[submodule "registry"]\n\tpath = superchain-registry\n\turl = https://github.com/o/r\n')
    assert.deepEqual(plain(submodules), { registry: { path: 'superchain-registry', url: 'https://github.com/o/r', branch: undefined } })
  })

  it('reads what people write by hand, as git does', () => {
    const text = [
      '# dependencies', '[Submodule "lib/a"] ; the first', '    PATH=lib/a', '  Url = "https://github.com/o/a" # pinned',
      '', '[submodule  "lib/b"]path = lib/b', '\turl = git@github.com:o/b.git\\', '', '\tbranch = "ma"in',
      '[submodule "c"]', 'path = "lib/c d"', 'url = ssh://git@example.com:2222/c.git', 'shallow', 'ignore = dirty',
      'update = rebase', 'fetchRecurseSubmodules = on-demand',
    ].join('\r\n')
    assert.deepEqual(plain(parseGitmodules(text)), {
      'lib/a': { path: 'lib/a', url: 'https://github.com/o/a', branch: undefined },
      'lib/b': { path: 'lib/b', url: 'git@github.com:o/b.git', branch: 'main' },
      c: { path: 'lib/c d', url: 'ssh://git@example.com:2222/c.git', branch: undefined },
    })
  })

  it('reads URLs of every kind git fetches from a host', () => {
    for (const url of ['https://github.com/o/a.git', 'http://example.com/a', 'ssh://git@github.com/o/a', 'git://example.com/a', 'git+ssh://git@example.com/a', 'github.com:o/a', 'user@host.example:/srv/a.git', 'git@x:o/a', 'xy:o/a', 'git@[2001:db8::1]:o/a.git', '[2001:db8::1]:o/a', 'git@[::1]:a', 'ssh://git@[2001:db8::1]/o/a', 'git@corp_git:o/a.git', 'corp_git:o/a', 'git@a+b:o/a']) {
      assert.equal(parseGitmodules(`[submodule "a"]\n\tpath = a\n\turl = ${url}\n`).a.url, url)
    }
  })

  it('reads any url, and none, with checkUrls false', () => {
    for (const url of ['../c.git', './c', '/srv/c.git', 'file:///srv/c.git', 'c', 'x:o/a', 'https://x.example/c']) assert.equal(parseGitmodules(addFrom(url), LOOSE).c.url, url)
    assert.deepEqual(plain(parseGitmodules(addC('path = c'), LOOSE).c), { path: 'c', url: undefined, branch: undefined })
  })

  it('reads every boolean git reads, its integers among them', () => {
    for (const value of ['', 'TRUE', 'Off', '0', '+1', '-1', '0x1F', '010', '1k', '1G', '2147483647', '-2147483647', '" 1"', '"2097151k"']) {
      assert.equal(parseGitmodules(add(`\tshallow = ${value}\n\tfetchRecurseSubmodules = ${value}`))['lib/b'].branch, 'main', value)
    }
  })

  it('reads `.` for a branch, git\'s for the superproject\'s own', () => {
    assert.equal(parseGitmodules(addC('path = c', 'url = https://x.example/c', 'branch = .')).c.branch, '.')
  })

  it('reads nothing, and a byte order mark git skips', () => {
    assert.deepEqual(plain(parseGitmodules('')), {})
    assert.deepEqual(plain(parseGitmodules('# none\n')), {})
    assert.deepEqual(Object.keys(parseGitmodules(`\uFEFF${BASE}`)), ['lib/a', 'lib/b'])
  })
})

describe('.gitmodules, of what git does not read alike', () => {
  it('refuses what git refuses, with its line', () => {
    refuses(`${BASE}[submodule`, 'a section with no closing "]" at line 8')
    refuses(add('[submodule "c"'), 'expected "]" after the subsection at line 8')
    refuses(add('[core'), 'a section header that runs past its line at line 8')
    refuses(add('[submodule c]'), 'expected a quoted subsection after the name of the section, found "c" at line 8')
    refuses(add('[]'), 'a section with no name at line 8')
    refuses(add('\turl = "x'), 'a value with no closing quote at line 8')
    refuses(add('\turl = a\\x'), '"\\\\x", an escape git does not read at line 8')
    refuses(add('\turl x'), 'expected "=" and a value after "url", found "x" at line 8')
    refuses(add('\t-url = x'), '"-", where git reads a key, a section or a comment at line 8')
    refuses(add('[submodule "c\nd"]'), 'a subsection with no closing quote at line 8')
  })

  it('refuses a NUL, where git ends a name or a value early', () => {
    refuses(add('[submodule "c\0d"]\n\tpath = c\n\turl = https://x.example/c'), 'a NUL, where git ends the name or value it is in, at line 8')
    refuses(BASE.replace('path = lib/a', 'path = lib/a\0b'), 'a NUL, where git ends the name or value it is in, at line 2')
  })

  it('refuses space within a value, which git reads one way before 2.45 and another since', () => {
    refuses(BASE.replace('url = https://github.com/o/a', 'url = https://github.com/o/a\tb'), '"\\t" within a value, which git reads as a space before 2.45 and as itself since at line 3')
  })

  it('refuses a key given twice, of which git config reads the last and git submodule the first', () => {
    refuses(add('\turl = https://x.example/b'), 'twice, of which git\'s submodule commands read the first and git config the last, at line 8', '["lib/b"].url')
    refuses(add('\tURL = https://x.example/b'), 'twice, of which git\'s submodule commands read the first and git config the last, at line 8', '["lib/b"].url')
    refuses(add('[submodule "lib/a"]\n\tbranch = main'), 'a second section, at line 8, where git writes one', '["lib/a"]')
  })

  it('refuses sections and keys but of submodules', () => {
    refuses(`\tpath = x\n${BASE}`, 'a key outside any section, at line 1')
    refuses(add('[core]\n\tbare = false'), 'a section of [core] where .gitmodules has [submodule "name"] alone, at line 8')
    refuses(add('[submodule.c]\n\tpath = c'), 'a section of the form [submodule.name], whose name git lowercases, where .gitmodules has [submodule "name"] alone, at line 8')
    refuses(add('[submodule]\n\tpath = c'), 'a section of [submodule] where .gitmodules has [submodule "name"] alone, at line 8')
    refuses(add('[remote "origin"]\n\turl = x'), 'a section of [remote "origin"] where .gitmodules has [submodule "name"] alone, at line 8')
    refuses(add('\tdepth = 1'), 'unsupported field "depth"', '["lib/b"]')
  })

  it('refuses a name git ignores the submodule for', () => {
    for (const name of ['../c', 'a\\\\..\\\\c', '']) {
      refuses(add(`[submodule "${name}"]\n\tpath = c\n\turl = https://x.example/c`), 'a name git ignores the submodule for, empty or with a ".." in it', `["${name}"]`)
    }
  })

  it('refuses a value git does not read, or dies on', () => {
    refuses(addC('url = https://x.example/c', 'path'), 'a key alone, where git expects a value', 'c.path')
    refuses(add('\tupdate = none'), '"none" is not a value git reads here', '["lib/b"].update')
    refuses(add('\tupdate = !rm -rf x'), '"!rm -rf x" is not a value git reads here', '["lib/b"].update')
    refuses(add('\tshallow = maybe'), '"maybe" is not a value git reads here', '["lib/b"].shallow')
    // git's case is ASCII's: `ſ` is no `s` to it.
    refuses(add('\tshallow = ye\u017F'), '"ye\u017F" is not a value git reads here', '["lib/b"].shallow')
    for (const value of ['2147483648', '-2147483648', '08', '0x', '2g', '1.0', '1kk', '0b1']) {
      refuses(add(`\tshallow = ${value}`), `"${value}" is not a value git reads here`, '["lib/b"].shallow')
    }
    refuses(add('\tignore = everything'), '"everything" is not a value git reads here', '["lib/b"].ignore')
    refuses(add('\tfetchRecurseSubmodules = sometimes'), '"sometimes" is not a value git reads here', '["lib/b"].fetchrecursesubmodules')
  })

  it('refuses a submodule without a path or a url', () => {
    refuses(addC('url = https://x.example/c'), 'expected a path, without which git has no submodule', 'c.path')
    refuses(addC('path = c'), 'expected a url, without which git cannot clone the submodule', 'c.url')
  })

  it('refuses a path but below the repository\'s root, in normal form', () => {
    const at = (path) => addC(`path = ${path}`, 'url = https://x.example/c')
    refuses(at('../c'), '"../c" is outside the repository, where git writes no submodule', 'c.path')
    refuses(at('.'), '"." is no submodule\'s path, but a directory it would be in', 'c.path')
    refuses(at('lib//c'), '"lib//c" is not a relative path in normal form', 'c.path')
    refuses(at('lib/c/'), '"lib/c/" is not a relative path in normal form', 'c.path')
    refuses(at('/c'), '"/c" is not a relative path in normal form', 'c.path')
    refuses(at('.GIT/c'), '".GIT/c" is in a ".git", where git writes no submodule', 'c.path')
    // As NTFS and HFS+ read a name, which git refuses wherever it runs.
    for (const path of ['.git./c', 'lib/.GIT  /c', 'GIT~1/c', 'lib/.g\u200Cit/c', '\uFEFF.git']) {
      refuses(at(JSON.stringify(path)), `${JSON.stringify(path)} is in a ".git", where git writes no submodule`, 'c.path')
    }
    refuses(at('-c'), '"-c" starts with "-", which git ignores the path for', 'c.path')
    refuses(at('"lib/c\\n"'), '"lib/c\\n" is not a relative path in normal form', 'c.path')
  })

  it('refuses two submodules at one path, or one inside another', () => {
    refuses(addC('path = lib/a', 'url = https://x.example/c'), 'the path of the submodule "lib/a" too', 'c.path')
    refuses(addC('path = lib/a/lib/c', 'url = https://x.example/c'), 'inside the submodule "lib/a", at "lib/a"', 'c.path')
  })

  it('refuses a URL but of a host', () => {
    refuses(addFrom('../c.git'), '"../c.git" is relative to the superproject\'s remote, which only a clone of it knows', 'c.url')
    refuses(addFrom('./c'), '"./c" is relative to the superproject\'s remote, which only a clone of it knows', 'c.url')
    for (const url of ['/srv/c.git', 'file:///srv/c.git', 'c', 'ftp://x.example/c', '[a/b]:c', 'git@[]:c', 'a/b:c']) {
      refuses(addFrom(url), `"${url}" is not a URL of a host that git fetches from: http(s), ssh, git, or user@host:path`, 'c.url')
    }
    refuses(addFrom('"ext::sh -c x"'), '"ext::sh -c x" is not a repository URL', 'c.url')
    refuses(addFrom('"https://x.example/c "'), '"https://x.example/c " is not a repository URL', 'c.url')
    for (const url of ['-uhttps://x.example/c', '-x:o/a']) refuses(addFrom(url), `"${url}" starts with "-", which git ignores the url for`, 'c.url')
    for (const url of ['x:o/a', 'C:\\\\c', '1:/srv/a', '_:o/a', '\u00E9:o/a']) {
      refuses(addFrom(url), `"${url}" is a path on a drive to git on Windows, and a host's to git elsewhere`, 'c.url')
    }
  })

  it('refuses a url git ignores, or does not take, with checkUrls false too', () => {
    refuses(addFrom('-x:o/a'), '"-x:o/a" starts with "-", which git ignores the url for', 'c.url', LOOSE)
    refuses(addFrom('"../c d.git"'), '"../c d.git" is not a repository URL', 'c.url', LOOSE)
    for (const options of [{}, LOOSE]) {
      for (const url of ['fd::17', 'x::y', 'ext::sh%20-c%20x']) refuses(addFrom(url), `"${url}" names a remote helper of git's, which is not supported`, 'c.url', options)
      for (const url of ['ssh://-oProxyCommand=x/c', 'ssh://u@-oProxyCommand=x/c', 'git@-oProxyCommand=x:c']) refuses(addFrom(url), `"${url}" has a "-" where git or ssh would read an option`, 'c.url', options)
    }
    refuses(addC('path = c', 'url'), 'a key alone, where git expects a value', 'c.url', LOOSE)
  })

  it('refuses a branch name git does not take', () => {
    refuses(addC('path = c', 'url = https://x.example/c', 'branch = a..b'), '"a..b" is not a branch or tag name git takes', 'c.branch')
    refuses(addC('path = c', 'url = https://x.example/c', 'branch = ""'), 'expected a non-empty string', 'c.branch')
  })

  it('refuses what is not a string, and options it does not take', () => {
    const type = (text, options, message) => assert.throws(() => parseGitmodules(text, options), { name: 'TypeError', message })
    type(undefined, undefined, 'expected a string')
    type(BASE, null, 'expected an options object')
    type(BASE, { directory: '.' }, 'unknown option "directory", of checkUrls')
    type(BASE, { checkUrls: 'no' }, 'checkUrls: expected a boolean')
  })
})
