import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LockfileError, parseFoundryLockfile } from '../../foundry.js'
import { plain, refusal, replaced } from '../helpers.js'

// One small foundry.lock of a dependency of each kind, in the form forge
// writes, and the .gitmodules of its repository; then one edit at a time,
// each of which is refused with a message that says where and why.

const C = '0123456789abcdef0123456789abcdef01234567'
const D = 'fedcba9876543210fedcba9876543210fedcba98'

const BASE = `{
  "lib/a": {
    "tag": {
      "name": "v1.0.0",
      "rev": "${C}"
    }
  },
  "lib/b": {
    "branch": {
      "name": "main",
      "rev": "${D}"
    }
  },
  "lib/c": {
    "rev": "${C}"
  }
}`

const GITMODULES = `[submodule "lib/a"]
\tpath = lib/a
\turl = https://github.com/o/a
[submodule "lib/b"]
\tpath = lib/b
\turl = git@github.com:o/b.git
\tbranch = main
[submodule "lib/c"]
\tpath = lib/c
\turl = https://example.com/c.git
`

const refuses = (text, message, where, options) => assert.throws(() => parseFoundryLockfile(text, options), refusal(message, where))
const notJson = (text) => assert.throws(() => parseFoundryLockfile(text), (error) => error instanceof LockfileError && error.message.startsWith('not JSON: '))

const edit = (from, to) => replaced(BASE, [from, to])
// BASE with these lines in place of the commit of lib/c, its last.
const editC = (lines) => edit(`"rev": "${C}"\n  }\n}`, `${lines}\n  }\n}`)

describe('foundry.lock, as forge writes it', () => {
  it('reads a dependency of each kind', () => {
    assert.deepEqual(plain(parseFoundryLockfile(BASE, { gitmodules: GITMODULES })), {
      dependencies: {
        'lib/a': { type: 'tag', name: 'v1.0.0', rev: C, url: 'https://github.com/o/a' },
        'lib/b': { type: 'branch', name: 'main', rev: D, url: 'git@github.com:o/b.git' },
        'lib/c': { type: 'rev', name: undefined, rev: C, url: 'https://example.com/c.git' },
      },
    })
  })

  it('reads no dependencies, written {}', () => {
    assert.deepEqual(plain(parseFoundryLockfile('{}')), { dependencies: {} })
    assert.deepEqual(plain(parseFoundryLockfile('{}', { gitmodules: '' })), { dependencies: {} })
  })

  it('reads line ends an editor adds, and CRLF throughout as git may check it out', () => {
    for (const text of [`${BASE}\n`, `${BASE}\n\n`, `${BASE.replaceAll('\n', '\r\n')}\r\n`]) {
      assert.deepEqual(Object.keys(parseFoundryLockfile(text).dependencies), ['lib/a', 'lib/b', 'lib/c'])
    }
    assert.deepEqual(plain(parseFoundryLockfile('{}\n')), { dependencies: {} })
  })

  it('reads a commit of sha256, and names and paths that are not ASCII', () => {
    const sha256 = C.repeat(2).slice(0, 64)
    const lock = parseFoundryLockfile(`{\n  "lib/é": {\n    "tag": {\n      "name": "v1-é",\n      "rev": "${sha256}"\n    }\n  }\n}`)
    assert.deepEqual(plain(lock.dependencies['lib/é']), { type: 'tag', name: 'v1-é', rev: sha256, url: undefined })
  })

  it('reads a submodule outside the project, from the lockfile\'s directory', () => {
    const text = edit('"lib/c"', '"../../lib/c"')
    const gitmodules = GITMODULES.replaceAll('lib/a', 'p/q/lib/a').replaceAll('lib/b', 'p/q/lib/b')
    assert.deepEqual(Object.keys(parseFoundryLockfile(text, { gitmodules, directory: 'p/q' }).dependencies), ['lib/a', 'lib/b', '../../lib/c'])
  })
})

describe('foundry.lock, laid out otherwise than forge does', () => {
  it('refuses JSON of another layout', () => {
    const compact = JSON.stringify({ 'lib/c': { rev: C } })
    refuses(compact, `expected "{", or "{}" for no dependencies, found ${JSON.stringify(compact)} at line 1`)
    refuses(JSON.stringify(JSON.parse(BASE), null, 4), 'expected "  \\"lib/a\\": {", as forge writes it, found "    \\"lib/a\\": {" at line 2')
    refuses(BASE.replaceAll('  ', '\t'), 'U+0009 is not allowed at line 2')
    refuses(edit('{\n  "lib/a"', '{ \n  "lib/a"'), 'expected "{", or "{}" for no dependencies, found "{ " at line 1')
    refuses(edit('"lib/a": {', '"lib/a" : {'), 'expected "  \\"lib/a\\": {", as forge writes it, found "  \\"lib/a\\" : {" at line 2')
    refuses(edit('"lib/a": {', '"lib/a":{'), 'expected "  \\"lib/a\\": {", as forge writes it, found "  \\"lib/a\\":{" at line 2')
    refuses(edit(`"rev": "${D}"`, `"rev": "${D}" `), `expected "      \\"rev\\": \\"${D}\\"", as forge writes it, found "      \\"rev\\": \\"${D}\\" " at line 11`)
    refuses(edit('\n  },\n  "lib/b"', '\n  }\n  ,"lib/b"'), 'expected "  },", as forge writes it, found "  }" at line 7')
    refuses('{\n}', 'expected "{}", as forge writes it, found "{" at line 1')
    refuses('', 'expected "{", or "{}" for no dependencies, found nothing at line 1')
    refuses('{}{}', 'expected "{", or "{}" for no dependencies, found "{}{}" at line 1')
  })

  it('refuses a comma missing, or one too many', () => {
    notJson(edit('  },\n  "lib/b"', '  }\n  "lib/b"'))
    notJson(editC(`"rev": "${C}",`))
    notJson(edit(`"${C}"\n  }\n}`, `"${C}"\n  },\n}`))
    notJson(`${BASE.slice(0, -1)}},`)
  })

  it('refuses a line longer than 2^20 characters, as forge writes none', () => {
    refuses(BASE.replace(/"rev": "\w+"/u, `"rev": "${'a'.repeat(2 ** 20)}"`), 'a line longer than 1048576 characters at line 5')
  })

  it('refuses what follows the last }, but for line ends', () => {
    refuses(`${BASE}\n \n`, 'expected the end of the file after the last "}", found " " at line 18')
    notJson(`${BASE}\n{}`)
    refuses(`${BASE}\r\n`, 'a CRLF line end, after LF ones at line 17')
    notJson(BASE.slice(0, -2))
  })

  it('refuses a string written otherwise than serde_json writes it', () => {
    refuses(edit('"lib/a"', '"lib\\/a"'), 'expected "  \\"lib/a\\": {", as forge writes it, found "  \\"lib\\\\/a\\": {" at line 2')
    refuses(edit('"main"', '"\\u006dain"'), 'expected "      \\"name\\": \\"main\\",", as forge writes it, found "      \\"name\\": \\"\\\\u006dain\\"," at line 10')
    refuses(edit('"main"', '"ma\\ud800in"'), '"\\"ma\\\\ud800in\\"" escapes a lone surrogate, which forge does not read at line 10')
    notJson(edit('"main"', '"ma\\xin"'))
    notJson(edit('"main"', '"main'))
    notJson(edit('"main"', "'main'"))
    refuses(edit('"main"', '"ma\tin"'), 'U+0009 is not allowed at line 10')
    refuses(`\uFEFF${BASE}`, 'U+FEFF is not allowed at line 1')
  })

  it('refuses a key given twice, which forge and JSON.parse read as the last', () => {
    refuses(edit('"lib/c"', '"lib/a"'), `expected "    \\"rev\\": \\"${C}\\"", as forge writes it, found "    \\"tag\\": {" at line 3`)
    refuses(edit('"name": "main",', '"rev": "main",'), `expected "      \\"rev\\": \\"${D}\\"", as forge writes it, found "      \\"rev\\": \\"main\\"," at line 10`)
  })

  it('refuses a value of another kind, or nested deeper', () => {
    refuses(editC('"rev": 1'), 'expected a string, found the number 1', '["lib/c"].rev')
    refuses(editC('"rev": null'), 'expected a string, found null', '["lib/c"].rev')
    refuses(edit('"name": "main",', '"name": {},'), 'expected a string, found a mapping', '["lib/b"].branch.name')
    refuses(edit('"name": "main",', '"name": {"x": {}},'), 'nested more than 3 deep, as forge writes nothing')
    notJson(edit('"lib/c": {\n    "rev"', '"lib/c": [\n    "rev"'))
  })
})

describe('foundry.lock, of entries forge does not write', () => {
  it('refuses a dependency but of a rev, a tag or a branch alone', () => {
    refuses(edit(`"lib/c": {\n    "rev": "${C}"\n  }`, '"lib/c": {}'), 'expected one of "rev", "tag" and "branch", found none', '["lib/c"]')
    refuses(editC(`"rev": "${C}",\n    "tag": {}`), 'expected one of "rev", "tag" and "branch", found "rev" and "tag"', '["lib/c"]')
    refuses(editC(`"commit": "${C}"`), 'unsupported field "commit"', '["lib/c"]')
    refuses(edit(`"lib/c": {\n    "rev": "${C}"\n  }`, `"lib/c": "${C}"`), `expected a mapping, found the string "${C}"`, '["lib/c"]')
    refuses(edit('"tag": {\n      "name": "v1.0.0",\n', '"tag": {\n'), 'expected a string, found nothing', '["lib/a"].tag.name')
    refuses(edit(`"name": "main",\n      "rev": "${D}"`, '"name": "main"'), 'expected a string, found nothing', '["lib/b"].branch.rev')
    refuses(edit('"name": "main",', '"name": "main",\n      "url": "x",'), 'unsupported field "url"', '["lib/b"].branch')
    refuses(edit('"name": "main",', '"name": {\n      },'), 'expected "      \\"name\\": {},", as forge writes it, found "      \\"name\\": {" at line 10')
  })

  it('refuses a commit but in full, as forge build --locked compares it', () => {
    for (const rev of ['c93f771', C.toUpperCase(), 'origin/main', `${C}0`, '']) {
      refuses(editC(`"rev": "${rev}"`), `"${rev}" is not a full commit hash, which forge build --locked compares the submodule's with`, '["lib/c"].rev')
    }
    refuses(edit(`"rev": "${D}"`, '"rev": "HEAD"'), '"HEAD" is not a full commit hash, which forge build --locked compares the submodule\'s with', '["lib/b"].branch.rev')
  })

  it('refuses a tag or branch name git does not take', () => {
    for (const name of ['v1..0', '.', '-x', 'a b', 'a:b', 'x.lock', 'a//b', '/a', 'a/', 'a.', '@', 'a@{1}', 'a\\b', 'a~1', 'a^', 'a?', 'a*', 'a[b']) {
      refuses(edit('"v1.0.0"', JSON.stringify(name)), `${JSON.stringify(name)} is not a branch or tag name git takes`, '["lib/a"].tag.name')
    }
    refuses(edit('"v1.0.0"', '"\u202Ev1"'), '"\\u202ev1" is not a branch or tag name git takes', '["lib/a"].tag.name')
    refuses(edit('"v1.0.0"', '""'), 'expected a non-empty string', '["lib/a"].tag.name')
  })

  it('refuses a path but of a submodule, in normal form', () => {
    const refused = {
      'lib//c': 'is not a relative path in normal form',
      './lib/c': 'is not a relative path in normal form',
      'lib/c/': 'is not a relative path in normal form',
      'lib\\c': 'is not a relative path in normal form',
      '/lib/c': 'is not a relative path in normal form',
      'C:/lib': 'starts with a drive letter',
      '.': 'is no submodule\'s path, but a directory it would be in',
      '../..': 'is no submodule\'s path, but a directory it would be in',
      'lib/.git/c': 'is in a ".git", where git writes no submodule',
      '-c': 'starts with "-", which git ignores the path for',
    }
    for (const [path, why] of Object.entries(refused)) {
      const quoted = JSON.stringify(path)
      refuses(edit('"lib/c"', quoted), `${quoted} ${why}`, `[${quoted}]`)
    }
  })

  it('refuses a dependency inside another, whose submodules forge does not record', () => {
    refuses(edit('"lib/c"', '"lib/a/lib/c"'), 'inside the dependency "lib/a", whose submodules foundry.lock does not record', '["lib/a/lib/c"]')
    refuses(replaced(BASE, ['"lib/a"', '"../x"'], ['"lib/c"', '"../x/c"']), 'inside the dependency "../x", whose submodules foundry.lock does not record', '["../x/c"]')
  })
})

describe('foundry.lock, against .gitmodules', () => {
  it('refuses a dependency that is no submodule', () => {
    refuses(BASE, 'no submodule in .gitmodules is at "lib/c"', '["lib/c"]', { gitmodules: GITMODULES.replace(/\[submodule "lib\/c"\][^[]*/u, '') })
  })

  it('reads a submodule the lockfile does not record, as a section whose gitlink is gone may be', () => {
    const stale = `${GITMODULES}[submodule "lib/d"]\n\tpath = lib/d\n\turl = https://x.example/d\n`
    assert.deepEqual(Object.keys(parseFoundryLockfile(BASE, { gitmodules: stale }).dependencies), ['lib/a', 'lib/b', 'lib/c'])
    const elsewhere = `${GITMODULES.replaceAll('= lib/', '= p/lib/')}[submodule "d"]\n\tpath = x/lib/d\n\turl = https://x.example/d\n`
    assert.deepEqual(Object.keys(parseFoundryLockfile(BASE, { gitmodules: elsewhere, directory: 'p' }).dependencies), ['lib/a', 'lib/b', 'lib/c'])
  })

  it('refuses a path out of the repository, or up and back into the project', () => {
    refuses(edit('"lib/c"', '"../lib/c"'), 'outside the repository, from the lockfile\'s directory "." in it', '["../lib/c"]', { gitmodules: GITMODULES })
    refuses(edit('"lib/c"', '"../p/lib/c"'), 'not as forge writes the path, "lib/c"', '["../p/lib/c"]', { gitmodules: GITMODULES.replaceAll('lib/', 'p/lib/'), directory: 'p' })
  })

  it('names .gitmodules in what it refuses there', () => {
    refuses(BASE, 'a section of [core] where .gitmodules has [submodule "name"] alone, at line 1', 'gitmodules', { gitmodules: `[core]\n\tbare = false\n${GITMODULES}` })
    refuses(BASE, 'a value with no closing quote at line 3', 'gitmodules', { gitmodules: GITMODULES.replace('url = https://github.com/o/a', 'url = "https://github.com/o/a') })
    refuses(BASE, '"../b.git" is relative to the superproject\'s remote, which only a clone of it knows', 'gitmodules["lib/b"].url', { gitmodules: GITMODULES.replace('git@github.com:o/b.git', '../b.git') })
  })

  it('takes a url as written, and a submodule without one, with checkUrls false', () => {
    const gitmodules = GITMODULES.replace('git@github.com:o/b.git', '../b.git').replace('\turl = https://example.com/c.git\n', '')
    const { dependencies } = parseFoundryLockfile(BASE, { gitmodules, checkUrls: false })
    assert.deepEqual(Object.values(dependencies).map((dependency) => dependency.url), ['https://github.com/o/a', '../b.git', undefined])
    refuses(BASE, '"../b.git" is relative to the superproject\'s remote, which only a clone of it knows', 'gitmodules["lib/b"].url', { gitmodules })
    refuses(BASE, '"../b.git" is relative to the superproject\'s remote, which only a clone of it knows', 'gitmodules["lib/b"].url', { gitmodules, checkUrls: true })
  })

  it('refuses options it does not take', () => {
    const type = (options, message) => assert.throws(() => parseFoundryLockfile(BASE, options), { name: 'TypeError', message })
    type(null, 'expected an options object')
    type({ manifests: {} }, 'unknown option "manifests", of gitmodules, directory, checkUrls')
    type({ gitmodules: {} }, 'gitmodules: expected the text of .gitmodules')
    type({ directory: 'p' }, 'directory needs gitmodules, whose paths it is for')
    type({ checkUrls: false }, 'checkUrls needs gitmodules, whose urls it is for')
    type({ gitmodules: GITMODULES, checkUrls: 'no' }, 'checkUrls: expected a boolean')
    for (const directory of ['', '/p', 'p/', '../p', 'p/../q', './p', 1]) {
      type({ gitmodules: GITMODULES, directory }, 'directory: expected a path in the repository, from its root, as "." or "packages/contracts"')
    }
    assert.throws(() => parseFoundryLockfile(Buffer.from(BASE)), { name: 'TypeError', message: 'expected a string' })
  })
})
