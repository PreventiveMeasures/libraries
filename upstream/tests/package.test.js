import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'

import { getRepo } from '../package.js'

// Milliseconds of CPU spent since `start`: what the work cost, which a
// machine busy with other tests stretches on the clock and not here.
const cpuMs = (start) => { const { user, system } = cpuUsage(start); return (user + system) / 1000 }

// getRepo over a package.json as it sits on disk, rather than the
// registry's document for one: the npm lookup's own tests cover the
// sources in depth, through getGitHub.

const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

describe('getRepo', () => {
  it("reads this package's own package.json", () => {
    assert.deepEqual(getRepo(own), { github: 'PreventiveMeasures/libraries', directory: 'upstream', url: 'https://github.com/PreventiveMeasures/libraries' })
  })

  it('takes `bugs` as the URL itself, as a package.json may carry it', () => {
    assert.deepEqual(getRepo({ bugs: 'https://github.com/acme/app/issues' }), { github: 'acme/app', url: 'https://github.com/acme/app' })
    assert.deepEqual(getRepo({ bugs: 'bugs@acme.example' }), {})
  })

  it('reads a repo name with dots off a tracker, and GitHub\'s host and the scheme in any case', () => {
    assert.deepEqual(getRepo({ bugs: { url: 'https://github.com/socketio/socket.io/issues' } }), { github: 'socketio/socket.io', url: 'https://github.com/socketio/socket.io' })
    assert.deepEqual(getRepo({ bugs: 'https://github.com/acme/app/issues/' }), { github: 'acme/app', url: 'https://github.com/acme/app' })
    assert.deepEqual(getRepo({ bugs: 'https://github.com/acme/app/issues//' }), {})
    for (const pkg of [
      { bugs: 'https://GitHub.com/acme/app/issues' },
      { bugs: 'HTTPS://github.com/acme/app/issues' },
      { repository: 'https://GitHub.com/acme/app.git' },
      { repository: 'HTTPS://github.com/acme/app.git' },
      { repository: 'GIT+HTTPS://github.com/acme/app.git' },
      { repository: 'Git+Ssh://git@github.com:acme/app.git' },
      { repository: 'SSH://git@github.com/acme/app.git' },
      { repository: 'github:acme/app#main' },
      { repository: 'acme/app#semver:^1.0.0' },
      { repository: { url: 'git+https://github.com/acme/app.git#v1.0.0' } },
      { repository: 'git@github.com:acme/app.git#main' },
      { repository: 'git+ssh://git@GITHUB.COM/acme/app.git' },
      { repository: 'git@GitHub.com:acme/app.git' },
      { repository: 'ssh://git@github.com:22/acme/app.git' },
      { repository: 'https://github.com:443/acme/app.git' },
      // The shorthand drops `.git` as the URLs do.
      { repository: 'github:acme/app.git' },
      { repository: 'acme/app.git' },
      { repository: { url: 'acme/app.git#v1.2.3' } },
      // Every trailing `.git`, so no answer ends in one.
      { repository: 'acme/app.git.git' },
      { repository: 'https://github.com/acme/app.git.git' },
      { repository: 'git@github.com:acme/app.git.git' },
      { homepage: 'https://github.com/acme/app.git.git' },
      { bugs: 'https://github.com/acme/app.git/issues' },
      // A URL is read past the whitespace around it, as `homepage` is.
      { repository: '  https://github.com/acme/app.git  ' },
      { repository: { url: ' acme/app\n' } },
      { bugs: '\thttps://github.com/acme/app/issues ' },
      { bugs: 'https://github.com:443/acme/app/issues' },
      { homepage: 'https://github.com:443/acme/app#readme' },
      { homepage: 'https://GitHub.com/acme/app#readme' },
      { homepage: 'https://github.com/acme/app/tree/main' },
      { homepage: 'https://github.com/acme/app/tree/main/' },
    ]) {
      assert.deepEqual(getRepo(pkg), { github: 'acme/app', url: 'https://github.com/acme/app' }, JSON.stringify(pkg))
    }
    assert.deepEqual(getRepo({ homepage: 'https://github.com/acme/app/tree/main/packages/x/' }), { github: 'acme/app', directory: 'packages/x', url: 'https://github.com/acme/app' })
    assert.deepEqual(getRepo({ homepage: 'https://github.com:443/acme/app/tree/main/packages/x' }), { github: 'acme/app', directory: 'packages/x', url: 'https://github.com/acme/app' })
    // A URL's path is percent-encoded; the directory is the tree path it spells.
    assert.deepEqual(getRepo({ homepage: 'https://github.com/acme/app/tree/main/my%20dir/caf%C3%A9%23x' }), { github: 'acme/app', directory: 'my dir/café#x', url: 'https://github.com/acme/app' })
    for (const directory of ['%2e%2e/x', 'a/%2E/b', 'a%2F%2Fb', '%00x', 'caf%C3', 'a%zz']) {
      assert.deepEqual(getRepo({ homepage: `https://github.com/acme/app/tree/main/${directory}` }), { github: 'acme/app', url: 'https://github.com/acme/app' }, directory)
    }
    for (const pkg of [{ homepage: 'https://github.com/acme/app/tree' }, { homepage: 'https://github.com/acme/app/blob/main/README.md' }, { bugs: 'https://github.com/acme/../issues' }, { repository: 'https://GitHub.com.evil.example/acme/app' }, { repository: 'git@GitHub.com.evil.example:acme/app' }, { repository: 'https://github.com:443@evil.example/acme/app' }, { bugs: 'https://github.com:443@evil.example/acme/app/issues' }, { homepage: 'https://github.com:443@evil.example/acme/app' }, { homepage: 'https://github.com:x/acme/app' }, { bugs: 'https://github.com:x/acme/app/issues' }, { repository: 'https://github.com:x/acme/app' }]) {
      assert.deepEqual(getRepo(pkg), {}, JSON.stringify(pkg))
    }
  })

  // js-video-url-parser's, and one of an Enterprise Managed User.
  it('takes an owner whose login ends in `-` or in `_` and a shortcode, wherever it is named', () => {
    for (const github of ['Zod-/jsVideoUrlParser', 'mona_octo/app']) {
      const url = `https://github.com/${github}`
      for (const pkg of [{ repository: `git+${url}.git` }, { repository: github }, { bugs: `${url}/issues` }, { homepage: `${url}#readme` }]) assert.deepEqual(getRepo(pkg), { github, url }, JSON.stringify(pkg))
    }
  })

  it('takes any directory git could have, but no traversal', () => {
    const at = (directory) => getRepo({ repository: { url: 'https://github.com/acme/mono', directory } }).directory
    for (const directory of ['packages/@scope/pkg', 'packages/café', 'my dir/pkg', '.github/actions/x', 'a+b/c~d', ' packages/pkg', 'packages/pkg ']) assert.equal(at(directory), directory)
    assert.equal(at('./packages/pkg/'), 'packages/pkg')
    // `repository.directory` is a path its author may write with Windows' `\`; a homepage's tree path
    // is the one place a `\` (`%5C`) is a name's own.
    for (const directory of ['packages\\pkg', '.\\packages\\pkg\\', 'packages/sub\\pkg']) {
      assert.equal(at(directory), directory.includes('sub') ? 'packages/sub/pkg' : 'packages/pkg', JSON.stringify(directory))
    }
    assert.equal(at('..\\x'), undefined)
    assert.equal(getRepo({ homepage: 'https://github.com/acme/app/tree/main/a%5Cb' }).directory, 'a\\b')
    // Empty and `.` parts are dropped; a `..` part names no directory, whatever it would come to.
    for (const directory of ['a//b', 'a/./b', './a//b/.', 'a\\.\\b']) assert.equal(at(directory), 'a/b', JSON.stringify(directory))
    for (const directory of ['../x', 'a/../b', 'a/..', 'a/../', '..', '.git/x', 'a/.GIT', 'a\u0000b', 'a\u0007b']) assert.equal(at(directory), undefined, JSON.stringify(directory))
  })

  it("reads a `repository` that is a page in a repo's tree, its directory where none is declared", () => {
    const page = 'https://github.com/acme/app/tree/main/packages/x'
    const link = { github: 'acme/app', directory: 'packages/x', url: 'https://github.com/acme/app' }
    for (const url of [page, `git+${page}`, `${page}/`, `${page}#readme`, ' HTTPS://GitHub.com:443/acme/app.git/tree/v1.0.0/packages/x']) assert.deepEqual(getRepo({ repository: { url } }), link, url)
    for (const at of ['git://', 'git+ssh://git@', 'ssh://git@', 'https://user:token@']) assert.deepEqual(getRepo({ repository: page.replace('https://', at) }), link, at)
    assert.deepEqual(getRepo({ repository: page, bugs: 'https://github.com/other/app/issues', homepage: 'https://github.com/acme/app/tree/main/packages/y' }), link)
    assert.equal(getRepo({ repository: { url: page, directory: 'packages/z' } }).directory, 'packages/z')
    assert.equal(getRepo({ repository: { url: page, directory: '' } }).directory, '')
    assert.deepEqual(getRepo({ repository: 'https://github.com/acme/app/tree/main' }), { github: 'acme/app', url: 'https://github.com/acme/app' })
    for (const url of ['https://github.com.evil.example/acme/app/tree/main/x', 'https://evil.example#@github.com/acme/app/tree/main/x', 'https://evil.example\\@github.com/acme/app/tree/main/x', 'https://github.com@evil.example/acme/app/tree/main/x', 'https://github.com/acme/../tree/main/x', 'https://github.com/-acme/app/tree/main/x']) assert.deepEqual(getRepo({ repository: url }), {}, url)
  })

  it("answers a declared root as `''`, and leaves the directory out where none is declared", () => {
    const at = (directory) => getRepo({ repository: { url: 'https://github.com/acme/app', directory } }).directory
    for (const directory of ['', '.', './', '/', '/.', './.', '//', '.\\']) assert.equal(at(directory), '', JSON.stringify(directory))
    for (const directory of [undefined, null, 42]) assert.equal(at(directory), undefined, `${directory}: unknown, not the root`)
    assert.deepEqual(getRepo({ repository: 'github:acme/app' }), { github: 'acme/app', url: 'https://github.com/acme/app' })
    // Declared, the root holds over a homepage naming a subdirectory.
    const homepage = 'https://github.com/acme/app/tree/main/packages/x'
    assert.equal(getRepo({ repository: { url: 'https://github.com/acme/app', directory: './' }, homepage }).directory, '')
    assert.equal(getRepo({ repository: { url: 'https://github.com/acme/app' }, homepage }).directory, 'packages/x')
  })

  it('answers the directory with the repo, never without it', () => {
    assert.deepEqual(getRepo({ repository: { type: 'git', url: 'git+https://github.com/babel/babel.git', directory: 'packages/babel-core' } }), { github: 'babel/babel', directory: 'packages/babel-core', url: 'https://github.com/babel/babel' })
    assert.deepEqual(getRepo({ repository: { url: 'https://gitlab.com/acme/app.git', directory: 'packages/x' } }), {})
    const tracker = { bugs: 'https://github.com/acme/app/issues' }
    for (const repository of [{ url: 'https://gitlab.com/other/mono.git', directory: 'packages/x' }, { url: 'not a url', directory: 'packages/x' }, { directory: 'packages/x' }]) {
      assert.deepEqual(getRepo({ ...tracker, repository }), { github: 'acme/app', url: 'https://github.com/acme/app' }, JSON.stringify(repository))
    }
    // `repository` decides, down to its letter case.
    assert.deepEqual(getRepo({ ...tracker, repository: { url: 'git+https://github.com/Acme/App.git', directory: 'packages/x' } }), { github: 'Acme/App', directory: 'packages/x', url: 'https://github.com/Acme/App' })
    // Where it names no GitHub repo, a homepage into the tracker's repo still gives the directory.
    assert.deepEqual(getRepo({ ...tracker, repository: 'gitlab:acme/app', homepage: 'https://github.com/Acme/App/tree/main/packages/y' }), { github: 'acme/app', directory: 'packages/y', url: 'https://github.com/acme/app' })
  })

  it('answers nothing, rather than throwing, where nothing names a GitHub repo', () => {
    for (const pkg of [{}, { name: 'x' }, { homepage: 'https://example.com' }, { repository: 'gitlab:acme/app' }, { repository: 42 }, { bugs: null, homepage: [], repository: {} }]) {
      assert.deepEqual(getRepo(pkg), {}, JSON.stringify(pkg))
    }
  })

  it('answers a url only for a GitHub repo it parsed, and only as that repo\'s GitHub page', () => {
    const pkgs = [
      { repository: 'gitlab:acme/app' },
      { repository: 'bitbucket:acme/app' },
      { repository: 'https://gitlab.com/acme/app.git' },
      { repository: 'https://git.internal.example/acme/app.git' },
      { repository: 'https://token@github.com.evil.example/acme/app' },
      { repository: 'https://evil.example#@github.com/acme/app' },
      { repository: 'https://evil.example?@github.com/acme/app' },
      { repository: 'https://evil.example\\@github.com/acme/app' },
      { homepage: 'https://acme.example/docs' },
      { bugs: 'https://tracker.example/acme/issues' },
      { repository: 'git+https://user:secret@github.com/acme/app.git' },
      { repository: 'git@github.com:acme/app.git', homepage: 'https://acme.example' },
      { bugs: { url: 'http://github.com/acme/app/issues' } },
      { homepage: 'https://www.github.com/Acme/App/tree/main/pkg#readme' },
    ]
    for (const pkg of pkgs) {
      const link = getRepo(pkg)
      if (link.github === undefined) {
        assert.deepEqual(link, {}, JSON.stringify(pkg))
      } else {
        assert.equal(link.url, `https://github.com/${link.github}`, JSON.stringify(pkg))
        assert.doesNotMatch(JSON.stringify(link), /secret|token|www\.|http:|\.git\b|git@|#/u, JSON.stringify(pkg))
      }
    }
  })

  it('reads a long run of `.git` in linear time', { timeout: 10_000 }, () => {
    // A registry document is the publisher's: a regex backtracking over the run would take minutes.
    for (const repository of ['acme/app' + '.git'.repeat(200_000), 'https://github.com/acme/app' + '.git'.repeat(200_000) + '!']) {
      const started = cpuUsage()
      getRepo({ repository })
      assert.ok(cpuMs(started) < 1000, repository.slice(0, 27))
    }
  })

  it("reads a long run of slashes in a homepage's tree path in linear time", { timeout: 10_000 }, () => {
    const started = cpuUsage()
    assert.deepEqual(getRepo({ homepage: `https://github.com/acme/app/tree/main/x${'/'.repeat(100_000)}y` }), { github: 'acme/app', url: 'https://github.com/acme/app' })
    assert.equal(getRepo({ homepage: `https://github.com/acme/app/tree/main/x${'/'.repeat(100_000)}` }).directory, 'x')
    assert.ok(cpuMs(started) < 1000)
  })

  it('throws only for what is not a package.json object', () => {
    for (const value of [null, undefined, 'package.json', ['a'], 42]) {
      assert.throws(() => getRepo(value), /getRepo: expected a package.json object/u, String(value))
    }
  })
})
