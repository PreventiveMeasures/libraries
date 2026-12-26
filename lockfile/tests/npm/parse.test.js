import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LockfileError, parseNpmLockfile } from '../../npm.js'
import { at } from '../../src/error.js'
import { random } from '../random.js'
import { semver } from '../yarn1/semver.js'
import { BASE, BASE_V2, C, I, S1, edit, legacyEntries, parse, plain, published, registry, write } from './base.js'

// The small lockfile of base.js, and then one edit at a time, each refused
// with a message that says where and why.

const refuses = (text, message, where, options) => assert.throws(() => parse(text, options), (error) => {
  assert.ok(error instanceof LockfileError, error.stack)
  assert.equal(error.message, where === undefined ? message : `${where}: ${message}`)
  assert.equal(error.where, where)
  return true
})

const P = (location) => at('packages', location)
// Where an entry of the tree for npm 6 is: `dependencies.t.dependencies.x`.
const D = (...names) => names.reduce((where, name, index) => at(index === 0 ? where : at(where, 'dependencies'), name), 'dependencies')

// BASE as a lockfile of version 1: the tree for npm 6 alone.
const V1 = { name: 'base', version: '1.0.0', lockfileVersion: 1, requires: true, dependencies: BASE_V2.dependencies }

describe('the base lockfile', () => {
  const lock = parse(write(BASE))

  it('reads to the project, its packages and its links', () => {
    assert.deepEqual([lock.lockfileVersion, lock.name, lock.version], [3, 'base', '1.0.0'])
    assert.deepEqual(Object.keys(lock.importers), ['.', 'd', 'packages/ws'])
    assert.deepEqual(Object.keys(lock.packages), [
      'node_modules/@s/o', 'node_modules/a', 'node_modules/b', 'node_modules/c', 'node_modules/dv', 'node_modules/e',
      'node_modules/f', 'node_modules/my-q', 'node_modules/t', 'node_modules/t/node_modules/x', 'packages/ws/node_modules/b',
    ])
    assert.deepEqual(plain(lock.links), { 'node_modules/d': 'd', 'node_modules/ws': 'packages/ws' })
  })

  it('each edge of the project, of its kind, where npm finds it', () => {
    const edges = Object.fromEntries(Object.entries(lock.importers['.'].edges).map(([name, { type, target }]) => [name, `${type} ${target}`]))
    assert.deepEqual(edges, {
      ws: 'workspace link:packages/ws',
      a: 'prod node_modules/a',
      c: 'prod node_modules/c',
      d: 'prod link:d',
      e: 'prod node_modules/e',
      f: 'prod node_modules/f',
      'my-q': 'prod node_modules/my-q',
      t: 'prod node_modules/t',
      '@s/o': 'optional node_modules/@s/o',
      dv: 'dev node_modules/dv',
    })
    assert.deepEqual(lock.importers['.'].edges.e, { type: 'prod', spec: 'github:user/e#semver:^3.0.0', accept: undefined, target: 'node_modules/e' })
  })

  it('a dependency where Node.js finds it, nested or up the tree', () => {
    assert.equal(lock.importers['packages/ws'].edges.b.target, 'packages/ws/node_modules/b')
    assert.equal(lock.importers.d.edges.b.target, 'node_modules/b')
    assert.deepEqual(plain(lock.packages['node_modules/a'].edges), {
      b: { type: 'prod', spec: '^1.0.0', accept: undefined, target: 'node_modules/b' },
      c: { type: 'peer', spec: '^2.0.0', accept: undefined, target: 'node_modules/c' },
    })
  })

  it('the workspace, and the directory linked as a dependency', () => {
    assert.deepEqual([lock.importers['packages/ws'].workspace, lock.importers.d.workspace, lock.importers['.'].workspace], [true, false, false])
    assert.deepEqual([lock.importers['packages/ws'].name, lock.importers.d.name, lock.importers['.'].name], ['ws', 'd', 'base'])
    assert.deepEqual(lock.importers['.'].workspaces, ['packages/*'])
  })

  it('where each package comes from', () => {
    assert.deepEqual(lock.packages['node_modules/b'].resolution, { type: 'tarball', tarball: registry('b', '1.0.0'), integrity: I })
    assert.deepEqual(lock.packages['node_modules/e'].resolution, { type: 'git', repo: 'git+ssh://git@github.com/user/e.git', commit: C })
    assert.deepEqual(lock.packages['node_modules/t'].resolution, { type: 'tarball', tarball: 'file:vendor/t-1.0.0.tgz', integrity: I })
    assert.equal(lock.packages['node_modules/t/node_modules/x'].resolution, undefined)
    assert.equal(lock.packages['node_modules/t/node_modules/x'].inBundle, true)
  })

  it('the name a package is published under, beside its folder\'s', () => {
    assert.deepEqual([lock.packages['node_modules/my-q'].name, lock.packages['node_modules/f'].name, lock.packages['node_modules/a'].name], ['q', 'f-pkg', 'a'])
  })

  it('the flags, devOptional set where either other is', () => {
    const flags = (pkg) => ['dev', 'optional', 'devOptional', 'peer'].filter((flag) => pkg[flag])
    assert.deepEqual(flags(lock.packages['node_modules/dv']), ['dev', 'devOptional'])
    assert.deepEqual(flags(lock.packages['node_modules/@s/o']), ['optional', 'devOptional'])
    assert.deepEqual(flags(lock.packages['node_modules/a']), [])
  })

  it('the manifest fields', () => {
    const dv = lock.packages['node_modules/dv']
    assert.deepEqual([plain(dv.bin), plain(dv.engines), dv.os, dv.license, dv.hasInstallScript], [{ dv: 'cli.js' }, {}, undefined, undefined, false])
    assert.deepEqual(lock.packages['node_modules/@s/o'].os, ['darwin'])
  })

  it('records have no prototype', () => {
    for (const record of [lock.importers, lock.packages, lock.links, lock.importers['.'].edges, lock.packages['node_modules/dv'].bin]) {
      assert.equal(Object.getPrototypeOf(record), null)
    }
  })

  it('indented with a tab, or four spaces, and with CRLF line ends', () => {
    for (const indent of ['\t', '    ']) {
      assert.deepEqual(plain(parse(write(BASE, indent))), plain(lock))
      assert.deepEqual(plain(parse(write(BASE, indent).replaceAll('\n', '\r\n'))), plain(lock))
    }
  })

  // As npm 10 to 12 write it where package.json has an empty line after its "{".
  it('with an empty line after every line', () => {
    for (const eol of ['\n\n', '\r\n\r\n']) assert.deepEqual(plain(parse(write(BASE).replaceAll('\n', eol))), plain(lock))
    refuses(write(BASE).replace('\n', '\n\n'), 'expected a blank line, as npm writes it, found "  \\"version\\": \\"1.0.0\\"," at line 4')
    refuses(write(BASE).replace('\n', '\n\n\n'), 'expected "{" alone on the first line and an indented key on the next, as npm writes the file at line 1')
  })

  it('without semver, versions unchecked', () => {
    assert.deepEqual(plain(parse(write(BASE), { checkVersions: false })), plain(lock))
  })
})

describe('what else npm writes is read', () => {
  it('a registry package with no URL, as npm writes it when set to', () => {
    const lock = parse(edit((l) => delete l.packages['node_modules/b'].resolved))
    assert.deepEqual(lock.packages['node_modules/b'].resolution, { type: 'tarball', tarball: undefined, integrity: I })
  })

  it('a peer npm installs, and an optional one it does not', () => {
    const lock = parse(edit((l) => {
      delete l.packages[''].dependencies.c
      l.packages['node_modules/c'].peer = true
      l.packages['node_modules/a'].peerDependencies.z = '1.0.0'
      l.packages['node_modules/a'].peerDependenciesMeta = { z: { optional: true } }
    }))
    assert.equal(lock.packages['node_modules/c'].peer, true)
    assert.deepEqual(lock.packages['node_modules/a'].edges.z, { type: 'peerOptional', spec: '1.0.0', accept: undefined, target: undefined })
  })

  it('what else a package.json says of a peer, which npm passes over', () => {
    const meta = (peersMeta) => parse(edit((l) => (l.packages['node_modules/a'].peerDependenciesMeta = peersMeta))).packages['node_modules/a'].edges.c.type
    assert.equal(meta({ c: { custom: 'yes', optional: true } }), 'peerOptional')
    assert.equal(meta({ c: { custom: { deep: [1] } }, z: { optional: true } }), 'peer')
    refuses(edit((l) => (l.packages['node_modules/a'].peerDependenciesMeta = { c: { optional: 'yes' } })), 'expected true or false, found the string "yes"', `${P('node_modules/a')}.peerDependenciesMeta.c.optional`)
  })

  it('a name both in dependencies and in devDependencies, as dev alone', () => {
    const lock = parse(edit((l) => (l.packages[''].dependencies.dv = '1.0.0')))
    assert.equal(lock.importers['.'].edges.dv.type, 'dev')
    assert.equal(lock.packages['node_modules/dv'].dev, true)
  })

  it('a package both dev and optional', () => {
    const lock = parse(edit((l) => {
      l.packages['node_modules/dv'].dependencies = { '@s/o': '1.0.0' }
      l.packages['node_modules/@s/o'].devOptional = true
      delete l.packages['node_modules/@s/o'].optional
    }))
    assert.deepEqual(['dev', 'optional', 'devOptional'].map((flag) => lock.packages['node_modules/@s/o'][flag]), [false, false, true])
  })

  it('a dependency of a directory out of the project, which npm leaves to it', () => {
    const lock = parse(edit((l) => {
      l.packages[''].dependencies.d = 'file:../d'
      l.packages['node_modules/d'].resolved = '../d'
      l.packages['../d'] = l.packages.d
      delete l.packages.d
      l.packages['../d'].dependencies = { missing: '^9.0.0' }
    }))
    assert.deepEqual(lock.importers['../d'].edges.missing.target, undefined)
  })

  it('every manifest field', () => {
    const lock = parse(edit((l) => Object.assign(l.packages['node_modules/b'], {
      license: 'MIT',
      engines: { node: '>=18' },
      cpu: ['x64'],
      libc: ['glibc'],
      deprecated: 'use c',
      hasInstallScript: true,
      funding: [{ type: 'github', url: 'https://github.com/sponsors/b' }, 'https://b.example'],
      acceptDependencies: { c: '^2.0.0' },
      workspaces: ['lib/*'],
    })))
    const b = lock.packages['node_modules/b']
    assert.deepEqual([b.license, plain(b.engines), b.cpu, b.libc, b.deprecated, b.hasInstallScript], ['MIT', { node: '>=18' }, ['x64'], ['glibc'], 'use c', true])
    assert.deepEqual(plain(b.funding), [{ type: 'github', url: 'https://github.com/sponsors/b' }, 'https://b.example'])
  })

  // npm 11 and 12 write sass-embedded-linux-x64's `"libc": "glibc"` so.
  it('an os, a cpu or a libc as one string, which npm reads as a list of it', () => {
    const b = parse(edit((l) => Object.assign(l.packages['node_modules/b'], { os: '!win32', cpu: 'x64', libc: 'glibc' }))).packages['node_modules/b']
    assert.deepEqual([b.os, b.cpu, b.libc], [['!win32'], ['x64'], ['glibc']])
    refuses(edit((l) => (l.packages['node_modules/b'].libc = '')), 'expected a non-empty string', `${P('node_modules/b')}.libc`)
    refuses(edit((l) => (l.packages['node_modules/b'].libc = true)), 'expected a sequence, found the boolean true', `${P('node_modules/b')}.libc`)
  })

  // As intl-relativeformat 6.4.3 is, of which npm prints "true".
  it('a package deprecated with `true` for the message', () => {
    assert.equal(parse(edit((l) => (l.packages['node_modules/b'].deprecated = true))).packages['node_modules/b'].deprecated, 'true')
    refuses(edit((l) => (l.packages['node_modules/b'].deprecated = 1)), 'expected a string, found the number 1', `${P('node_modules/b')}.deprecated`)
  })

  it('of funding, the type and URL npm reads', () => {
    const funding = (value) => plain(parse(edit((l) => (l.packages['node_modules/b'].funding = value))).packages['node_modules/b'].funding)
    assert.deepEqual(funding({ url: 'https://b.example', custom: { a: 1 } }), { type: undefined, url: 'https://b.example' })
    assert.deepEqual(funding([{ type: 'github', url: 'https://github.com/sponsors/b', note: null }]), [{ type: 'github', url: 'https://github.com/sponsors/b' }])
    refuses(edit((l) => (l.packages['node_modules/b'].funding = { url: 1 })), 'expected a string, found the number 1', `${P('node_modules/b')}.funding.url`)
  })

  it('a link to the project, which npm writes as resolved to ""', () => {
    // npm 11.6.3 to 11.17 give the project the flags of a link to it, which
    // npm writes above the packages too.
    const self = (list, flags = {}, above = flags) => edit((l) => {
      l.packages[''][list] = { ...l.packages[''][list], self: 'file:.' }
      l.packages['node_modules/self'] = { resolved: '', link: true }
      Object.assign(l.packages[''], flags)
      Object.assign(l, above)
    })
    const lock = parse(self('dependencies'))
    assert.equal(lock.links['node_modules/self'], '.')
    assert.equal(lock.importers['.'].edges.self.target, 'link:.')
    assert.equal(parse(self('devDependencies')).importers['.'].dev, false)
    assert.equal(parse(self('devDependencies', { dev: true })).importers['.'].dev, true)
    refuses(self('dependencies', { dev: true }), 'expected none, as npm sets it from what depends on it', `${P('')}.dev`)
    refuses(self('devDependencies', { dev: true }, {}), 'expected true, as the project\'s in packages', 'dev')
    // A later npm takes the flag out of packages alone.
    assert.equal(parse(self('devDependencies', {}, { dev: true })).importers['.'].dev, false)
    refuses(self('devDependencies', {}, { dev: false }), 'expected true, found the boolean false', 'dev')
  })

  it('the version of the lockfile before, which npm leaves above the packages of a project with none anymore', () => {
    const lock = parse(edit((l) => delete l.packages[''].version))
    assert.deepEqual([lock.version, lock.importers['.'].version], [undefined, undefined])
    refuses(edit((l) => (delete l.packages[''].version, l.version = 1)), 'expected a string, found the number 1', 'version')
  })

  // As npm 7 to 12 write a new link's directory; an install after leaves the name out.
  it('a directory linked under another name than its own, with the name of its folder', () => {
    const lock = parse(edit((l) => {
      l.packages[''].dependencies.bar = 'file:./foo'
      l.packages.foo = { name: 'foo', version: '1.0.0' }
      l.packages['node_modules/bar'] = { resolved: 'foo', link: true }
    }))
    assert.deepEqual([lock.links['node_modules/bar'], lock.importers.foo.name], ['foo', 'foo'])
  })

  it('a name no package has, of the project and of a directory, which npm installs neither by', () => {
    for (const name of ['My App', '@slack', '_app', 'app!']) {
      const lock = parse(edit((l) => (l.name = name, l.packages[''].name = name, l.packages.d.name = name)))
      assert.deepEqual([lock.name, lock.importers['.'].name, lock.importers.d.name], [name, name, name])
    }
    refuses(edit((l) => (l.packages['packages/ws'].name = 'My App')), '"My App" is not a package name', `${P('packages/ws')}.name`)
  })

  it('more than one integrity, a space apart', () => {
    assert.equal(parse(edit((l) => (l.packages['node_modules/b'].integrity = `${S1} ${I}`))).packages['node_modules/b'].resolution.integrity, `${S1} ${I}`)
  })

  it('licenses in a sequence, as old packages have them', () => {
    assert.deepEqual(parse(edit((l) => (l.packages['node_modules/b'].license = ['MIT', 'Apache2']))).packages['node_modules/b'].license, ['MIT', 'Apache2'])
    // Of a type and a URL each, as npm 10 and 11 write tv4 1.3.0's.
    const licenses = [{ type: 'Public Domain', url: 'http://geraintluff.github.io/tv4/LICENSE.txt' }, { type: 'MIT', url: 'http://jsonary.com/LICENSE.txt' }]
    assert.deepEqual(plain(parse(edit((l) => (l.packages['node_modules/b'].license = licenses))).packages['node_modules/b'].license), licenses)
  })

  it('a link to a package of another node_modules', () => {
    const lock = parse(edit((l) => (l.packages['node_modules/a/node_modules/b'] = { resolved: 'node_modules/b', link: true })))
    assert.equal(lock.links['node_modules/a/node_modules/b'], 'node_modules/b')
    assert.equal(lock.packages['node_modules/a'].edges.b.target, 'link:node_modules/b')
  })

  it('an optional peer not met, which npm ci takes as it is', () => {
    const lock = parse(edit((l) => {
      l.packages['node_modules/a'].peerDependencies.c = '^9.0.0'
      l.packages['node_modules/a'].peerDependenciesMeta = { c: { optional: true } }
    }))
    assert.equal(lock.packages['node_modules/a'].edges.c.target, 'node_modules/c')
  })

  it('a range met by an alias in the folder of its name', () => {
    assert.equal(parse(edit((l) => (l.packages['node_modules/a'].dependencies['my-q'] = '^1.0.0'))).packages['node_modules/a'].edges['my-q'].target, 'node_modules/my-q')
  })

  // As qs 5.2.0 has them in one string.
  it('engines in a sequence, or in one string, as old packages have them', () => {
    for (const engines of [['node >=0.6.0'], 'node >=0.6.0']) assert.deepEqual(parse(edit((l) => (l.packages['node_modules/b'].engines = engines))).packages['node_modules/b'].engines, ['node >=0.6.0'])
  })

  it('a version a spec accepts besides, by acceptDependencies', () => {
    const lock = parse(edit((l) => {
      l.packages['node_modules/a'].dependencies.b = '^3.0.0'
      l.packages['node_modules/a'].acceptDependencies = { b: '^1.0.0' }
    }))
    assert.equal(lock.packages['node_modules/a'].edges.b.accept, '^1.0.0')
  })

  it('with legacy-peer-deps, no peer', () => {
    const text = edit((l) => {
      l.packages['node_modules/a'].peerDependencies.c = '^9.0.0'
    })
    assert.equal(parse(text, { semver, legacyPeerDeps: true }).packages['node_modules/a'].edges.c, undefined)
  })

  it('a tag, met by a package from a URL', () => {
    assert.equal(parse(edit((l) => (l.packages['node_modules/a'].dependencies.b = 'latest'))).packages['node_modules/a'].edges.b.target, 'node_modules/b')
  })

  it('a workspace by an object of globs', () => {
    assert.equal(parse(edit((l) => (l.packages[''].workspaces = { packages: ['packages/*'] }))).importers['packages/ws'].workspace, true)
  })

  it('a workspace by a glob that ends in a "/", which npm takes as without', () => {
    for (const glob of ['packages/*/', './packages/ws//']) {
      const lock = parse(edit((l) => (l.packages[''].workspaces = [glob])))
      assert.deepEqual([lock.importers['packages/ws'].workspace, lock.importers['.'].edges.ws.target, lock.importers['.'].workspaces], [true, 'link:packages/ws', [glob]])
    }
  })

  it('the project as a workspace of its own, by "."', () => {
    const own = (name, change = () => {}) => (l) => {
      l.packages[''].workspaces = ['.', 'packages/*']
      l.packages[`node_modules/${name}`] = { resolved: '', link: true }
      change(l)
    }
    const lock = parse(edit(own('base')))
    assert.deepEqual([lock.importers['.'].workspace, plain(lock.importers['.'].edges.base)], [true, { type: 'workspace', spec: 'file:.', accept: undefined, target: 'link:.' }])
    // Of no name, by its directory's, which npm writes above the packages.
    assert.equal(parse(edit(own('base', (l) => delete l.packages[''].name))).importers['.'].edges.base.target, 'link:.')
    refuses(edit((l) => (l.packages[''].workspaces = ['.', 'packages/*'])), '"file:." is met by nothing where npm looks for "base", so npm would install it', `${P('')}.workspaces`)
    refuses(edit(own('base', (l) => (l.packages['packages/ws'].name = 'base'))), 'the name of the workspace "." too, of which npm keeps one', P('packages/ws'))
    // By "./" too, but where it is the one glob, by which npm 9 links the project, and npm 10 and later do not.
    for (const glob of ['./', '/', './/']) assert.deepEqual(plain(parse(edit(own('base', (l) => (l.packages[''].workspaces[0] = glob)))).importers['.'].edges), plain(lock.importers['.'].edges))
    refuses(edit(own('base', (l) => (l.packages[''].workspaces = ['./']))), '"" is a glob not read here', `${P('')}.workspaces[0]`)
    // npm 10 and later take no "." by a wildcard.
    refuses(edit(own('base', (l) => (l.packages[''].workspaces[0] = '**'))), 'nothing installed leads to it, so npm takes it as extraneous, and prunes it', P('node_modules/base'))
  })
})

describe('the syntax is npm\'s', () => {
  const text = write(BASE)

  it('JSON as JSON.stringify writes it', () => {
    refuses(text.replace('"version": "1.0.0"', '"version":"1.0.0"'), 'expected "  \\"version\\": \\"1.0.0\\",", as npm writes it, found "  \\"version\\":\\"1.0.0\\"," at line 3')
    refuses(text.replace('"name": "base"', '"name": "b\\u0061se"'), 'expected "  \\"name\\": \\"base\\",", as npm writes it, found "  \\"name\\": \\"b\\\\u0061se\\"," at line 2')
    refuses(text.replace('"lockfileVersion": 3', '"lockfileVersion": 3.0'), 'expected "  \\"lockfileVersion\\": 3,", as npm writes it, found "  \\"lockfileVersion\\": 3.0," at line 4')
  })

  it('a key once', () => {
    refuses(text.replace('"requires": true,', '"requires": true,\n  "requires": true,'), 'expected "  \\"packages\\": {", as npm writes it, found "  \\"requires\\": true," at line 6')
  })

  it('a line end after the last "}", and nothing after it', () => {
    refuses(text.slice(0, -1), `expected a line end at the end of the file, as npm writes it at line ${text.split('\n').length - 1}`)
    refuses(`${text}\n`, `expected the end of the file, as npm writes it, found a blank line at line ${text.split('\n').length}`)
  })

  it('one line end throughout', () => {
    refuses(text.replace('\n', '\r\n'), 'expected "  \\"name\\": \\"base\\",\\r", as npm writes it, found "  \\"name\\": \\"base\\"," at line 2')
  })

  it('no byte order mark, which npm does not write', () => {
    refuses(`﻿${text}`, 'expected "{" alone on the first line and an indented key on the next, as npm writes the file at line 1')
  })

  it('what npm reads as a merge conflict', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].deprecated = '<<<<<<< ======= >>>>>>>')), 'npm reads a file with "<<<<<<<", "=======", ">>>>>>>" in it as a merge conflict')
  })

  it('JSON at all', () => {
    assert.throws(() => parse(text.replace('"requires": true,', '"requires": true')), (error) => error instanceof LockfileError && error.message.startsWith('not JSON: '))
  })
})

describe('the lockfile npm writes, and no other', () => {
  it('lockfileVersion 1, 2 or 3 alone', () => {
    refuses(edit((l) => (l.lockfileVersion = 4)), 'unsupported version: expected 1, 2 or 3, found the number 4', 'lockfileVersion')
    refuses(edit((l) => (l.lockfileVersion = '3')), 'unsupported version: expected 1, 2 or 3, found the string "3"', 'lockfileVersion')
    refuses(edit((l) => (l.lockfileVersion = 1)), 'unsupported field "packages"')
  })

  it('no other field above the packages', () => {
    refuses(edit((l) => (l.dependencies = {})), 'unsupported field "dependencies"')
    refuses(edit((l) => (l.requires = false)), 'expected true, found the boolean false', 'requires')
  })

  it('the project\'s name and version above', () => {
    refuses(edit((l) => (l.name = 'other')), 'expected the project\'s, "base"', 'name')
    refuses(edit((l) => (l.version = '2.0.0')), 'expected the project\'s, "1.0.0"', 'version')
    refuses(edit((l) => delete l.version), 'expected the project\'s, "1.0.0"', 'version')
  })

  it('a package with a shrinkwrap of its own', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].hasShrinkwrap = true)), 'a shrinkwrap of its own, which is not supported', `${P('node_modules/b')}.hasShrinkwrap`)
  })

  it('a package npm prunes', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].extraneous = true)), 'nothing leads to it, and npm prunes it rather than install it', `${P('node_modules/b')}.extraneous`)
    refuses(edit((l) => (l.packages['node_modules/z'] = { version: '1.0.0', resolved: registry('z', '1.0.0'), integrity: I })), 'nothing installed leads to it, so npm takes it as extraneous, and prunes it', P('node_modules/z'))
  })

  it('no field npm does not write, nor an empty one', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].requires = { c: '1' })), 'unsupported field "requires"', P('node_modules/b'))
    refuses(edit((l) => (l.packages['node_modules/b'].devDependencies = {})), 'unsupported field "devDependencies"', P('node_modules/b'))
    refuses(edit((l) => (l.packages['node_modules/b'].dependencies = {})), 'expected what npm writes, which leaves an empty mapping out', `${P('node_modules/b')}.dependencies`)
    refuses(edit((l) => (l.packages['node_modules/b'].os = [])), 'expected what npm writes, which leaves an empty sequence out', `${P('node_modules/b')}.os`)
    refuses(edit((l) => (l.packages['node_modules/b'].dev = false)), 'expected true, found the boolean false', `${P('node_modules/b')}.dev`)
    refuses(edit((l) => (l.packages['node_modules/b'].license = '')), 'expected a non-empty string', `${P('node_modules/b')}.license`)
    refuses(edit((l) => (l.packages['node_modules/b'].license = null)), 'expected a string, found null', `${P('node_modules/b')}.license`)
  })

  it('names npm writes, of packages, folders and dependencies', () => {
    refuses(edit((l) => (l.packages['node_modules/my-q'].name = 'Q!')), '"Q!" is not a package name', `${P('node_modules/my-q')}.name`)
    refuses(edit((l) => (l.packages['node_modules/a'].name = 'a')), 'the name of its folder, which npm leaves out', `${P('node_modules/a')}.name`)
    refuses(edit((l) => (l.packages['node_modules/a'].dependencies = { '.b': '1' })), '".b" is not a package name', `${P('node_modules/a')}.dependencies[".b"]`)
    // ASCII alone: to a case-insensitive Unicode match, `ſ` is `s` and the
    // Kelvin sign `k`, which a file system that normalizes names reads as `K`.
    for (const name of ['\u017Fafe', '\u212Aoa', '@\u017F/x']) {
      refuses(edit((l) => (l.packages['node_modules/a'].dependencies = { [name]: '1' })), `${JSON.stringify(name)} is not a package name`, at(`${P('node_modules/a')}.dependencies`, name))
    }
  })

  it('bins as npm normalizes them: a name, and a path within the package', () => {
    const bin = (value) => edit((l) => (l.packages['node_modules/dv'].bin = value))
    const where = (name) => at(`${P('node_modules/dv')}.bin`, name)
    for (const name of ['../dv', 'a/dv', 'dv:x', 'd\\v', '.', '..', 'd\nv']) {
      refuses(bin({ [name]: 'cli.js' }), `${JSON.stringify(name)} is not the name of a bin, as npm writes one`, where(name))
    }
    // A drive Windows reads `C:/x` and `C:x` from, out of the package.
    for (const target of ['../cli.js', '/cli.js', './cli.js', 'bin//cli.js', 'bin\\cli.js', 'bin/../../cli.js', 'bin/./cli.js', 'C:/Windows/System32/cmd.exe', 'D:tool.js', 'z:/']) {
      refuses(bin({ dv: target }), `${JSON.stringify(target)} is not a path within the package, as npm writes a bin's`, where('dv'))
    }
    assert.deepEqual(plain(parse(bin({ dv: 'bin/', 'dv-2': 'lib/cli.js' })).packages['node_modules/dv'].bin), { dv: 'bin/', 'dv-2': 'lib/cli.js' })
  })

  it('a version of a package', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].version = 'v1.0.0')), '"v1.0.0" is not a version', `${P('node_modules/b')}.version`)
    refuses(edit((l) => delete l.packages['node_modules/b'].version), 'expected a version, which only a package from a git repository is read without', `${P('node_modules/b')}.version`)
    refuses(edit((l) => delete l.packages['node_modules/f'].version), 'expected a version, which only a package from a git repository is read without', `${P('node_modules/f')}.version`)
    for (const [resolved, found] of [[{}, 'a mapping'], [[{}], 'a sequence'], [1, 'the number 1'], [null, 'null']]) {
      refuses(edit((l) => (l.packages['node_modules/b'] = { resolved })), `expected a string, found ${found}`, `${P('node_modules/b')}.resolved`)
    }
  })

  it('devOptional where neither dev nor optional is', () => {
    refuses(edit((l) => (l.packages['node_modules/dv'].devOptional = true)), 'set beside dev or optional, where npm leaves it out', `${P('node_modules/dv')}.devOptional`)
  })
})

describe('where a package comes from', () => {
  const b = (field) => `${P('node_modules/b')}.${field}`

  it('a tarball with its integrity', () => {
    refuses(edit((l) => delete l.packages['node_modules/b'].integrity), 'expected an integrity, which npm checks the tarball with', P('node_modules/b'))
    refuses(edit((l) => (l.packages['node_modules/b'].integrity = 'sha512-abc')), '"sha512-abc" is not a sha1, sha256, sha384 or sha512 integrity', b('integrity'))
    refuses(edit((l) => (l.packages['node_modules/b'].integrity = `${I} ${I}`)), 'two sha512 integrities', b('integrity'))
    refuses(edit((l) => (l.packages['node_modules/b'].integrity = `${I}  ${S1}`)), 'expected a non-empty string', b('integrity'))
  })

  it('the registry\'s tarball of its name and version', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].resolved = registry('c', '1.0.0'))), `"${registry('c', '1.0.0')}" is not the registry's tarball of b@1.0.0`, b('resolved'))
    const scoped = parse(edit((l) => (l.packages['node_modules/@s/o'].resolved = 'https://registry.npmjs.org/@s%2fo/-/o-1.0.0.tgz')))
    assert.equal(scoped.packages['node_modules/@s/o'].resolution.tarball, 'https://registry.npmjs.org/@s%2fo/-/o-1.0.0.tgz')
  })

  it('the registry\'s, named after the version as it was published', () => {
    const named = (name, version, file) => edit((l) => {
      l.packages[''].dependencies[name] = version
      l.packages[`node_modules/${name}`] = { version, resolved: `https://registry.npmjs.org/${name}/-/${file}`, integrity: I }
    })
    for (const [name, version, file] of [
      ['esprima-fb', '3001.1.0-dev-harmony-fb', 'esprima-fb-3001.0001.0000-dev-harmony-fb.tgz'],
      ['express', '3.0.0-rc5', 'express-3.0.0rc5.tgz'],
      ['atropa-toolbox', '2013.8.11-518', 'atropa-toolbox-2013.08.11-0518.tgz'],
      ['watch', '0.3.0', 'watch@0.3.0.tgz'],
    ]) assert.equal(parse(named(name, version, file)).packages[`node_modules/${name}`].version, version)
    for (const [version, file] of [['1.0.0-1', 'z-1.0.01.tgz'], ['1.0.1', 'z-1.0.10.tgz'], ['1.0.0-rc.1', 'z-1.0.0-rc.10.tgz'], ['1.0.0', 'z-1.0.0'], ['1.0.0', 'zz-1.0.0.tgz']]) {
      refuses(named('z', version, file), `"https://registry.npmjs.org/z/-/${file}" is not the registry's tarball of z@${version}`, `${P('node_modules/z')}.resolved`)
    }
  })

  it('the registry\'s by its other name, or by a name a dot ends, which DNS and TLS take for the same host', () => {
    for (const host of ['registry.npmjs.com', 'registry.npmjs.org.', 'REGISTRY.NPMJS.ORG.', 'registry.yarnpkg.com..']) {
      const url = `https://${host}/c/-/c-1.0.0.tgz`
      refuses(edit((l) => (l.packages['node_modules/b'].resolved = url)), `"${url}" is not the registry's tarball of b@1.0.0`, b('resolved'))
    }
    assert.equal(parse(edit((l) => (l.packages['node_modules/b'].resolved = 'https://registry.npmjs.org./b/-/b-1.0.0.tgz'))).packages['node_modules/b'].resolution.tarball, 'https://registry.npmjs.org./b/-/b-1.0.0.tgz')
  })

  it('a URL, a file: tarball or a git URL alone', () => {
    refuses(edit((l) => (l.packages['node_modules/b'].resolved = 'ftp://example.com/b.tgz')), '"ftp://example.com/b.tgz" is not an http(s) URL, a file: tarball or a git URL', b('resolved'))
    refuses(edit((l) => (l.packages['node_modules/b'].resolved = 'file:/abs/b.tgz')), '"/abs/b.tgz" is not a relative path in normal form', b('resolved'))
    refuses(edit((l) => (l.packages['node_modules/b'].resolved = 'file:vendor/b')), '"file:vendor/b" is a directory, which npm packs again at every install: not supported', b('resolved'))
    refuses(edit((l) => (l.packages['node_modules/f'].resolved = 'https://github.com/user/f')), '"https://github.com/user/f" is a repository to npm, which it reads as one on a git host', `${P('node_modules/f')}.resolved`)
  })

  it('a git repository at a full commit', () => {
    const e = `${P('node_modules/e')}.resolved`
    refuses(edit((l) => (l.packages['node_modules/e'].resolved = 'git+ssh://git@github.com/user/e.git#main')), 'expected a full commit hash after the "#" of "git+ssh://git@github.com/user/e.git#main"', e)
  })

  // As npm 7 to 12 write it of a repository asked for by its commit.
  it('a git repository with an integrity, which npm does not check', () => {
    const pinned = (lock, integrity, legacy = integrity) => edit((l) => {
      if (l.packages !== undefined) {
        l.packages[''].dependencies.e = `github:user/e#${C}`
        l.packages['node_modules/e'].integrity = integrity
      }
      if (l.dependencies !== undefined) Object.assign(l.dependencies.e, { integrity: legacy, from: `e@github:user/e#${C}` })
    }, lock)
    for (const lock of [BASE, BASE_V2, V1]) assert.deepEqual(plain(parse(pinned(lock, I)).packages['node_modules/e'].resolution), { type: 'git', repo: 'git+ssh://git@github.com/user/e.git', commit: C })
    refuses(pinned(BASE, 'sha512-abc'), '"sha512-abc" is not a sha1, sha256, sha384 or sha512 integrity', `${P('node_modules/e')}.integrity`)
    refuses(pinned(V1, 'sha512-abc'), '"sha512-abc" is not a sha1, sha256, sha384 or sha512 integrity', `${D('e')}.integrity`)
    refuses(pinned(BASE_V2, I, S1), `expected "${I}", found the string "${S1}", as npm writes it of "node_modules/e"`, `${D('e')}.integrity`)
  })

  it('a git repository git reads as a place alone, by a protocol npm reads as git\'s', () => {
    const e = `${P('node_modules/e')}.resolved`
    for (const repo of ['git+ssh://-oProxyCommand=x/e.git', 'git+ssh://git@-oProxyCommand=x/e.git']) {
      refuses(edit((l) => (l.packages['node_modules/e'].resolved = `${repo}#${C}`)), `"${repo}" has a "-" where git or ssh would read an option`, e)
    }
    for (const resolved of [`git+ext::sh%20-c%20x#${C}`, `git+file:///srv/e.git#${C}`, `git+fd::17#${C}`]) {
      refuses(edit((l) => (l.packages['node_modules/e'].resolved = resolved)), `"${resolved}" is not an http(s) URL, a file: tarball or a git URL`, e)
    }
  })

  it('something, but for a package another bundles', () => {
    refuses(edit((l) => {
      delete l.packages['node_modules/b'].resolved
      delete l.packages['node_modules/b'].integrity
    }), 'expected where it comes from, resolved or an integrity', P('node_modules/b'))
    refuses(edit((l) => (l.packages['node_modules/t/node_modules/x'].integrity = I)), 'npm takes it from the tarball of "node_modules/t", and from nothing else', `${P('node_modules/t/node_modules/x')}.integrity`)
  })

  it('inBundle where it is bundled alone', () => {
    refuses(edit((l) => delete l.packages['node_modules/t/node_modules/x'].inBundle), 'expected true, as "node_modules/t" bundles it', `${P('node_modules/t/node_modules/x')}.inBundle`)
    refuses(edit((l) => (l.packages['node_modules/b'].inBundle = true)), 'set, where nothing bundles it', `${P('node_modules/b')}.inBundle`)
  })
})

describe('the tree is npm\'s', () => {
  it('locations npm writes', () => {
    refuses(edit((l) => (l.packages['node_modules/a/lib'] = {})), 'in a node_modules, but none of its packages', P('node_modules/a/lib'))
    refuses(edit((l) => (l.packages['node_modules/./b'] = {})), '"node_modules/./b" is not a relative path in normal form', P('node_modules/./b'))
    refuses(edit((l) => (l.packages['node_modules/@s'] = {})), '"@s" is not a package name', P('node_modules/@s'))
    refuses(edit((l) => (l.packages['node_modules/node_modules'] = {})), 'a folder named "node_modules", which no package is', P('node_modules/node_modules'))
    refuses(edit((l) => (l.packages['..'] = {})), 'a directory the project is in, which is not supported', P('..'))
  })

  it('a package in the node_modules of one the lockfile has', () => {
    refuses(edit((l) => (l.packages['node_modules/z/node_modules/b'] = l.packages['node_modules/b'])), 'in the node_modules of "node_modules/z", which the lockfile does not have', P('node_modules/z/node_modules/b'))
    refuses(edit((l) => (l.packages['node_modules/d/node_modules/b'] = l.packages['node_modules/b'])), 'in the node_modules of "node_modules/d", a link, in which npm installs nothing', P('node_modules/d/node_modules/b'))
  })

  it('no two folders npm takes for one', () => {
    refuses(edit((l) => (l.packages['node_modules/B'] = { ...l.packages['node_modules/b'], resolved: registry('B', '1.0.0') })), 'in the folder of "node_modules/b" to npm, which takes names in one case', P('node_modules/B'))
  })

  it('a link to a directory of the lockfile\'s', () => {
    refuses(edit((l) => (l.packages['node_modules/d'].resolved = 'e')), '"e" is not in the lockfile, where npm looks for what a link leads to', `${P('node_modules/d')}.resolved`)
    refuses(edit((l) => (l.packages['node_modules/a/node_modules/x'] = { resolved: 'node_modules/d', link: true })), '"node_modules/d" is a link, where npm links the project, a directory or a package', `${P('node_modules/a/node_modules/x')}.resolved`)
    refuses(edit((l) => (l.packages['node_modules/d'].link = 'yes')), 'expected true, found the string "yes"', `${P('node_modules/d')}.link`)
    refuses(edit((l) => (l.packages['node_modules/d'].version = '1.0.0')), 'unsupported field "version"', P('node_modules/d'))
    refuses(edit((l) => (l.packages.e = { resolved: 'd', link: true })), 'a link outside a node_modules, where npm writes none', P('e'))
  })

  it('a directory a link leads to', () => {
    refuses(edit((l) => (l.packages.lib = { version: '1.0.0' })), 'a directory no link leads to, of which npm installs nothing', P('lib'))
  })

  it('a bundle of a package, or of the project', () => {
    refuses(edit((l) => (l.packages.d.bundleDependencies = ['b'])), 'a bundle of a directory, which is not supported', `${P('d')}.bundleDependencies`)
  })

  it('workspaces of one name each, by globs npm reads', () => {
    refuses(edit((l) => (l.packages[''].workspaces = ['packages/*', 'd'], l.packages.d.name = 'ws')), 'the name of the workspace "packages/ws" too, of which npm keeps one', P('d'))
    refuses(edit((l) => (l.packages[''].workspaces = ['!packages/*'])), '"!packages/*" is a glob not read here', `${P('')}.workspaces[0]`)
    // npm finds no workspace by a glob of a "#", which yarn 1 reads as a
    // comment, where this would find "#ws".
    refuses(edit((l) => (l.packages[''].workspaces = ['./#ws'])), '"#ws" is a glob not read here', `${P('')}.workspaces[0]`)
  })
})

describe('each dependency is met where npm looks for it', () => {
  const a = (name) => `${P('node_modules/a')}.dependencies.${name}`

  it('by something', () => {
    refuses(edit((l) => (l.packages['node_modules/a'].dependencies.z = '1.0.0')), '"1.0.0" is met by nothing where npm looks for "z", so npm would install it', a('z'))
    refuses(edit((l) => (l.packages['node_modules/a'].optionalDependencies = { z: '1.0.0' })), '"1.0.0" is met by nothing where npm looks for "z", so npm would install it', `${P('node_modules/a')}.optionalDependencies.z`)
    refuses(edit((l) => (l.packages['node_modules/a'].peerDependencies.z = '1.0.0')), '"1.0.0" is met by nothing where npm looks for "z", so npm would install it', `${P('node_modules/a')}.peerDependencies.z`)
  })

  it('by a version of its range', () => {
    refuses(edit((l) => (l.packages['node_modules/a'].dependencies.b = '^2.0.0')), '"^2.0.0" is not satisfied by "node_modules/b", 1.0.0, so npm would install another', a('b'))
    refuses(edit((l) => (l.packages['node_modules/a'].peerDependencies.c = '^3.0.0')), '"^3.0.0" is not satisfied by "node_modules/c", 2.0.0, so npm would install another', `${P('node_modules/a')}.peerDependencies.c`)
    assert.equal(parse(edit((l) => (l.packages['node_modules/a'].dependencies.b = '^2.0.0')), { checkVersions: false }).packages['node_modules/a'].edges.b.target, 'node_modules/b')
  })

  it('by the package an alias names', () => {
    refuses(edit((l) => (l.packages[''].dependencies['my-q'] = 'npm:p@^1.0.0')), '"npm:p@^1.0.0" asks for "p", and "node_modules/my-q" is "q", which npm does not check, so npm would install another', `${P('')}.dependencies["my-q"]`)
  })

  it('by a package from a URL, for a tag', () => {
    const text = edit((l) => {
      l.packages['node_modules/a'].dependencies.b = 'latest'
      delete l.packages['node_modules/b'].resolved
    })
    refuses(text, '"latest" is a tag, which npm holds met by a tarball from a URL alone, and "node_modules/b" is none, so npm would install another', a('b'))
    refuses(edit((l) => (l.packages['node_modules/a'].dependencies.b = 'a b')), '"a b" is a tag npm refuses, of a character a URL escapes', a('b'))
  })

  it('by the tarball or the directory it names', () => {
    refuses(edit((l) => (l.packages[''].dependencies.t = 'file:vendor/t-2.0.0.tgz')), '"file:vendor/t-2.0.0.tgz" asks for the tarball "file:vendor/t-2.0.0.tgz", and "node_modules/t" is from another, so npm would install another', `${P('')}.dependencies.t`)
    refuses(edit((l) => (l.packages[''].dependencies.f = 'https://example.com/g.tgz')), '"https://example.com/g.tgz" asks for the tarball "https://example.com/g.tgz", and "node_modules/f" is from another, so npm would install another', `${P('')}.dependencies.f`)
    refuses(edit((l) => (l.packages[''].dependencies.d = 'file:./e')), '"file:./e" asks for a link to "e", and "node_modules/d" is one to "d", so npm would install another', `${P('')}.dependencies.d`)
    refuses(edit((l) => (l.packages[''].dependencies.b = 'file:b')), '"file:b" asks for a link to "b", and "node_modules/b" is no link, so npm would install another', `${P('')}.dependencies.b`)
    refuses(edit((l) => (l.packages[''].dependencies.d = 'file:/abs/d')), '"file:/abs/d" is a path from the root, a drive or the home directory, which a lockfile does not hold', `${P('')}.dependencies.d`)
  })

  it('by the repository it names, at its commit and in its range', () => {
    const e = `${P('')}.dependencies.e`
    refuses(edit((l) => (l.packages[''].dependencies.e = 'github:other/e')), '"github:other/e" asks for another repository than "node_modules/e" is from, so npm would install another', e)
    refuses(edit((l) => (l.packages[''].dependencies.e = `github:user/e#${'f'.repeat(40)}`)), `"github:user/e#${'f'.repeat(40)}" asks for another repository than "node_modules/e" is from, or another commit, so npm would install another`, e)
    refuses(edit((l) => (l.packages[''].dependencies.e = 'github:user/e#semver:^4.0.0')), '"github:user/e#semver:^4.0.0" asks for a version of the repository "node_modules/e" is not, 3.0.0, so npm would install another', e)
    refuses(edit((l) => (l.packages[''].dependencies.e = 'git+https://example.com/e.git')), '"git+https://example.com/e.git" asks for another repository than "node_modules/e" is from, so npm would install another', e)
    refuses(edit((l) => (l.packages[''].dependencies.b = 'github:user/b')), '"github:user/b" asks for a git repository, and "node_modules/b" is from none, so npm would install another', `${P('')}.dependencies.b`)
    // npm takes another commit of a repository on no host it knows.
    const elsewhere = (spec) => edit((l) => {
      l.packages[''].dependencies.e = spec
      l.packages['node_modules/e'].resolved = `git+https://example.com/e.git#${C}`
    })
    assert.equal(parse(elsewhere('git+https://example.com/e.git')).packages['node_modules/e'].resolution.commit, C)
    refuses(elsewhere(`git+https://example.com/e.git#${'f'.repeat(40)}`), `"git+https://example.com/e.git#${'f'.repeat(40)}" asks for another commit than "node_modules/e" is of, which npm does not check of a repository on no host it knows, so npm would install another`, e)
    for (const spec of ['user/e', 'git+ssh://git@github.com/user/e.git', 'https://github.com/user/e', `github:user/e#${C}`, 'git@github.com:user/e.git#main']) {
      assert.equal(parse(edit((l) => (l.packages[''].dependencies.e = spec))).importers['.'].edges.e.target, 'node_modules/e', spec)
    }
  })

  it('of a repository whose package.json has no version', () => {
    const versionless = (spec) => edit((l) => {
      l.packages[''].dependencies.e = spec
      delete l.packages['node_modules/e'].version
    })
    assert.equal(parse(versionless('github:user/e')).packages['node_modules/e'].version, undefined)
    refuses(versionless('github:user/e#semver:^3.0.0'), '"github:user/e#semver:^3.0.0" asks for a version of the repository "node_modules/e" is not, of no version, so npm would install another', `${P('')}.dependencies.e`)
  })

  it('by what npm reads as a spec', () => {
    refuses(edit((l) => (l.packages[''].dependencies.b = 'workspace:*')), '"workspace:*" is of a protocol npm does not read, "workspace:"', `${P('')}.dependencies.b`)
    refuses(edit((l) => (l.packages[''].dependencies.e = 'github:user/e#path:sub')), '"github:user/e#path:sub" is a subdirectory of a repository, which is not supported', `${P('')}.dependencies.e`)
    refuses(edit((l) => (l.packages[''].dependencies['my-q'] = 'npm:npm:q@1')), '"npm:npm:q@1" is an alias of an alias, which npm refuses', `${P('')}.dependencies["my-q"]`)
    refuses(edit((l) => (l.packages[''].dependencies['my-q'] = 'npm:file:q')), '"npm:file:q" is an alias of no package of the registry, which npm refuses', `${P('')}.dependencies["my-q"]`)
  })

  it('a peer not in the node_modules of what asks for it', () => {
    refuses(edit((l) => {
      l.packages['node_modules/a/node_modules/c'] = l.packages['node_modules/c']
      l.packages['node_modules/a'].dependencies.c = '2.0.0'
      delete l.packages['node_modules/a'].dependencies.c
    }), '"^2.0.0" is met in the node_modules of the package that asks for it, which npm holds a peer not to be', `${P('node_modules/a')}.peerDependencies.c`)
  })

  it('a workspace linked by its name', () => {
    refuses(edit((l) => (l.packages['node_modules/ws'].resolved = 'd', l.packages['node_modules/b/node_modules/ws'] = { resolved: 'packages/ws', link: true })), '"file:packages/ws" asks for a link to "packages/ws", and "node_modules/ws" is one to "d", so npm would install another', `${P('')}.workspaces`)
  })

  it('names in one case', () => {
    refuses(edit((l) => (l.packages['node_modules/a'].dependencies.B = '1.0.0')), '"b" too, to npm, which takes names in one case', `${P('node_modules/a')}.dependencies.B`)
    refuses(edit((l) => {
      l.packages['node_modules/a'].dependencies = { B: '1.0.0' }
    }), 'is met by "node_modules/b", which npm takes for it, though the names are in other cases', `${P('node_modules/a')}.dependencies.B`)
  })
})

describe('the flags npm writes', () => {
  // The project's x is a link to a package in the node_modules of its dev
  // dependency dv: npm 11.6.3 and later leave dv dev, npm 9 to 11.6.0 clear
  // the flags of what x is in. And a link to a, from the optional @s/o:
  // npm before 11.18 give a the link's flags, as though optional alone.
  const linked = (change) => edit((l) => {
    l.packages[''].dependencies.x = '1.0.0'
    l.packages['node_modules/x'] = { resolved: 'node_modules/dv/node_modules/x', link: true }
    l.packages['node_modules/dv/node_modules/x'] = { version: '1.0.0', resolved: registry('x', '1.0.0'), integrity: I }
    change(l)
  })

  it('as any one version of npm sets them', () => {
    assert.equal(parse(linked(() => {})).packages['node_modules/dv'].dev, true)
    assert.equal(parse(linked((l) => delete l.packages['node_modules/dv'].dev)).packages['node_modules/dv'].dev, false)
    const optional = (change) => edit((l) => {
      l.packages['node_modules/@s/o'].dependencies = { a: '*' }
      l.packages['node_modules/@s/o/node_modules/a'] = { resolved: 'node_modules/a', link: true }
      change(l)
    })
    assert.equal(parse(optional(() => {})).packages['node_modules/a'].optional, false)
    assert.equal(parse(optional((l) => (l.packages['node_modules/a'].optional = true))).packages['node_modules/a'].optional, true)
  })

  it('of a package nothing asks for, which a link leads into', () => {
    // npm 11.6.3 and later leave every flag of dv set, which npm writes as
    // dev, optional and peer; npm 9 to 11.6.0 clear them.
    const unasked = (change) => linked((l) => {
      delete l.packages[''].devDependencies.dv
      change(l.packages['node_modules/dv'])
    })
    const dv = (change) => parse(unasked(change)).packages['node_modules/dv']
    assert.deepEqual(['dev', 'optional', 'devOptional', 'peer'].map((flag) => dv((entry) => Object.assign(entry, { optional: true, peer: true }))[flag]), [true, true, true, true])
    assert.equal(dv((entry) => delete entry.dev).devOptional, false)
    refuses(unasked((entry) => Object.assign(entry, { dev: undefined, devOptional: true, peer: true })), 'expected true, as npm sets it from what depends on it', `${P('node_modules/dv')}.dev`)
  })

  it('as the npm that installs sets them, where given', () => {
    const lock = linked(() => {})
    assert.equal(parse(lock, { semver, npm: '11.17.0' }).packages['node_modules/dv'].dev, true)
    refuses(lock, 'expected none, as npm 11.6.0 sets it from what depends on it', `${P('node_modules/dv')}.dev`, { semver, npm: '11.6.0' })
    refuses(lock, 'expected none, as npm 10.9.9 sets it from what depends on it', `${P('node_modules/dv')}.dev`, { semver, npm: '10.9.9' })
    assert.equal(parse(lock, { semver, npm: '11.6.3' }).packages['node_modules/dv'].dev, true)
    assert.throws(() => parse(lock, { semver, npm: '11.6.2' }), { name: 'TypeError', message: 'npm: 11.6.2 works the flags out in a way not read here' })
    const cleared = linked((l) => delete l.packages['node_modules/dv'].dev)
    assert.equal(parse(cleared, { semver, npm: '11.6.0' }).packages['node_modules/dv'].dev, false)
    assert.equal(parse(cleared, { semver, npm: '10.9.9' }).packages['node_modules/dv'].dev, false)
    refuses(cleared, 'expected true, as npm 11.18.0 sets it from what depends on it', `${P('node_modules/dv')}.dev`, { semver, npm: '11.18.0' })
    refuses(cleared, 'expected true, as npm 12.2.0 sets it from what depends on it', `${P('node_modules/dv')}.dev`, { semver, npm: '12.2.0' })
  })

  it('refused where no version sets them so, as the latest would', () => {
    refuses(linked((l) => (l.packages['node_modules/dv'].optional = true)), 'expected none, as npm sets it from what depends on it', `${P('node_modules/dv')}.optional`)
  })

  it('as npm sets them from what depends on each', () => {
    refuses(edit((l) => delete l.packages['node_modules/dv'].dev), 'expected true, as npm sets it from what depends on it', `${P('node_modules/dv')}.dev`)
    refuses(edit((l) => (l.packages['node_modules/b'].dev = true)), 'expected none, as npm sets it from what depends on it', `${P('node_modules/b')}.dev`)
    refuses(edit((l) => (l.packages['node_modules/b'].peer = true)), 'expected none, as npm sets it from what depends on it', `${P('node_modules/b')}.peer`)
    refuses(edit((l) => delete l.packages['node_modules/@s/o'].optional), 'expected true, as npm sets it from what depends on it', `${P('node_modules/@s/o')}.optional`)
    refuses(edit((l) => (l.packages.d.dev = true)), 'expected none, as npm sets it from what depends on it', `${P('d')}.dev`)
    refuses(edit((l) => (l.packages[''].dev = true)), 'expected none, as npm sets it from what depends on it', `${P('')}.dev`)
  })

  it('what an optional peer alone leads to is extraneous', () => {
    refuses(edit((l) => {
      delete l.packages[''].dependencies.c
      l.packages['node_modules/a'].peerDependenciesMeta = { c: { optional: true } }
    }), 'nothing installed leads to it, so npm takes it as extraneous, and prunes it', P('node_modules/c'))
  })
})

describe('a lockfile of version 2, with the tree again for npm 6', () => {
  const v2 = (change) => edit(change, BASE_V2)

  it('reads to the same as of version 3', () => {
    assert.deepEqual(plain(parse(write(BASE_V2))), { ...plain(parse(write(BASE))), lockfileVersion: 2 })
  })

  it('an entry of each package and link in packages, by its folder, and of nothing else', () => {
    refuses(v2((l) => delete l.dependencies.b), 'expected "b", as npm writes "node_modules/b" of packages', 'dependencies')
    refuses(v2((l) => delete l.dependencies), 'expected "@s/o", as npm writes "node_modules/@s/o" of packages', 'dependencies')
    refuses(v2((l) => delete l.dependencies.ws.dependencies), 'expected "b", as npm writes "packages/ws/node_modules/b" of packages', `${D('ws')}.dependencies`)
    refuses(v2((l) => (l.dependencies.z = { version: '1.0.0' })), '"node_modules/z" is not in packages', D('z'))
    refuses(v2((l) => (l.dependencies.B = l.dependencies.b)), '"node_modules/B" is not in packages', D('B'))
    refuses(v2((l) => (l.dependencies.ws.dependencies.c = l.dependencies.c)), '"packages/ws/node_modules/c" is not in packages', D('ws', 'c'))
    refuses(v2((l) => (l.dependencies.dv.dependencies = {})), 'expected none, found a mapping, as npm writes it of "node_modules/dv"', `${D('dv')}.dependencies`)
    refuses(v2((l) => (l.dependencies.b = 'x')), 'expected a mapping, found the string "x"', D('b'))
    refuses(v2((l) => (l.dependencies.b.license = 'MIT')), 'unsupported field "license"', D('b'))
  })

  it('where each comes from, as npm writes it by what asks for it', () => {
    refuses(v2((l) => (l.dependencies.b.version = '1.0.1')), 'expected "1.0.0", found the string "1.0.1", as npm writes it of "node_modules/b"', `${D('b')}.version`)
    refuses(v2((l) => (l.dependencies.f.version = '4.0.0')), 'expected "https://example.com/f.tgz", found the string "4.0.0", as npm writes it of "node_modules/f"', `${D('f')}.version`)
    refuses(v2((l) => (l.dependencies.f.resolved = 'https://example.com/f.tgz')), 'expected none, found the string "https://example.com/f.tgz", as npm writes it of "node_modules/f"', `${D('f')}.resolved`)
    refuses(v2((l) => (l.dependencies['my-q'].version = '1.0.0')), 'expected "npm:q@1.0.0", found the string "1.0.0", as npm writes it of "node_modules/my-q"', `${D('my-q')}.version`)
    refuses(v2((l) => delete l.dependencies.e.from), 'expected "e@github:user/e#semver:^3.0.0", found nothing, as npm writes it of "node_modules/e"', `${D('e')}.from`)
    refuses(v2((l) => (l.dependencies.t.version = '1.0.0')), 'expected "file:vendor/t-1.0.0.tgz", found the string "1.0.0", as npm writes it of "node_modules/t"', `${D('t')}.version`)
    refuses(v2((l) => (l.dependencies.d.version = 'file:./d')), 'expected "file:d", found the string "file:./d", as npm writes it of "node_modules/d"', `${D('d')}.version`)
  })

  it('by its own resolved, where nothing met asks for it', () => {
    const lock = parse(v2((l) => {
      delete l.packages[''].dependencies.e
      l.packages['node_modules/a'].dependencies.l = '*'
      l.packages['node_modules/a/node_modules/l'] = { resolved: 'node_modules/e', link: true }
      l.dependencies.a.requires.l = '*'
      l.dependencies.a.dependencies = { l: { version: 'file:node_modules/e' } }
      l.dependencies.e.from = l.dependencies.e.version
    }))
    assert.equal(lock.links['node_modules/a/node_modules/l'], 'node_modules/e')
  })

  it('a URL left out of every entry, as npm can be set to, or of none', () => {
    const omit = (l) => {
      for (const [, , entry] of legacyEntries(l.dependencies)) delete entry.resolved
    }
    assert.equal(parse(v2(omit)).lockfileVersion, 2)
    refuses(v2((l) => delete l.dependencies.b.resolved), `expected "${registry('b', '1.0.0')}": npm leaves it out of every entry or of none, and dependencies["@s/o"].resolved has it`, `${D('b')}.resolved`)
    refuses(v2((l) => delete l.dependencies['@s/o'].resolved), 'expected none: npm leaves it out of every entry or of none, and dependencies["@s/o"].resolved has none', `${D('a')}.resolved`)
  })

  it('bundled, the integrity and the flags as packages has them', () => {
    refuses(v2((l) => delete l.dependencies.t.dependencies.x.bundled), 'expected true, found nothing, as npm writes it of "node_modules/t/node_modules/x"', `${D('t', 'x')}.bundled`)
    refuses(v2((l) => (l.dependencies.b.bundled = true)), 'expected none, found the boolean true, as npm writes it of "node_modules/b"', `${D('b')}.bundled`)
    refuses(v2((l) => (l.dependencies.b.integrity = S1)), `expected "${I}", found the string "${S1}", as npm writes it of "node_modules/b"`, `${D('b')}.integrity`)
    refuses(v2((l) => delete l.dependencies.dv.dev), 'expected true, found nothing, as npm writes it of "node_modules/dv"', `${D('dv')}.dev`)
    refuses(v2((l) => (l.dependencies.dv.devOptional = true)), 'expected none, found the boolean true, as npm writes it of "node_modules/dv"', `${D('dv')}.devOptional`)
    refuses(v2((l) => (l.dependencies.d.dev = true)), 'expected none, found the boolean true, as npm writes it of "node_modules/d"', `${D('d')}.dev`)
  })

  it('what each asks for but peers, as it asks for it', () => {
    refuses(v2((l) => (l.dependencies.a.requires.c = '^2.0.0')), '"node_modules/a" asks for no such package, or for a peer, which npm leaves out', `${D('a')}.requires.c`)
    refuses(v2((l) => delete l.dependencies.a.requires.b), 'expected "b", which "node_modules/a" asks for', `${D('a')}.requires`)
    refuses(v2((l) => (l.dependencies.a.requires.b = '^1.0.1')), 'expected "^1.0.0", as "node_modules/a" asks for it with the overrides given, found the string "^1.0.1"', `${D('a')}.requires.b`)
    refuses(v2((l) => (l.dependencies.b.requires = {})), 'expected none, found a mapping, as npm writes it of "node_modules/b"', `${D('b')}.requires`)
    // A package that asks for peers alone asks for nothing npm writes.
    const peers = (requires) => v2((l) => {
      l.packages['node_modules/b'].peerDependencies = { c: '^2.0.0' }
      l.dependencies.b.requires = requires
    })
    assert.equal(parse(peers({})).packages['node_modules/b'].edges.c.type, 'peer')
    refuses(peers(undefined), 'expected a mapping, found nothing', `${D('b')}.requires`)
  })

  it('a path in what each asks for from the directory that asks for it', () => {
    const asks = (spec, written) => v2((l) => {
      l.packages.d.dependencies.t = spec
      l.dependencies.d.requires.t = written
    })
    assert.equal(parse(asks('file:./../vendor/./t-1.0.0.tgz', 'file:../vendor/t-1.0.0.tgz')).importers.d.edges.t.target, 'node_modules/t')
    refuses(asks('file:./../vendor/./t-1.0.0.tgz', 'file:./../vendor/./t-1.0.0.tgz'), 'expected "file:../vendor/t-1.0.0.tgz", as "d" asks for it with the overrides given, found the string "file:./../vendor/./t-1.0.0.tgz"', `${D('d')}.requires.t`)
  })

  it('a path from a directory out of the project, but one by where the project is', () => {
    // What a directory out of the project asks for, npm leaves to it, and
    // writes the path to from where it is.
    const outside = (dependencies, requires = dependencies) => (l) => {
      l.packages[''].dependencies.d = 'file:../d'
      l.packages['node_modules/d'].resolved = '../d'
      l.packages['../d'] = { ...l.packages.d, dependencies }
      delete l.packages.d
      if (l.lockfileVersion === 2) l.dependencies.d = { version: 'file:../d', requires }
    }
    const up = { z: 'file:../..', y: 'file:./../d/./x', w: 'file:../../..' }
    assert.equal(parse(v2(outside(up, { z: 'file:../..', y: 'file:x', w: 'file:../../..' }))).importers['../d'].edges.z.target, undefined)
    assert.equal(parse(edit(outside({ z: 'file:/abs/z.tgz' }), BASE)).importers['../d'].edges.z.target, undefined)
    refuses(v2(outside({ z: 'file:/abs/z.tgz' })), '"file:/abs/z.tgz" is a path from the root, a drive or the home directory, which a lockfile does not hold', `${D('d')}.requires.z`)
  })

  it('a link to the project, under which npm writes the tree again', () => {
    const lock = structuredClone(BASE_V2)
    lock.packages[''].dependencies.self = 'file:.'
    lock.packages['node_modules/self'] = { resolved: '', link: true }
    const requires = { ...lock.packages[''].dependencies, ...lock.packages[''].devDependencies, ...lock.packages[''].optionalDependencies, self: 'file:', ws: 'file:packages/ws' }
    lock.dependencies.self = { version: 'file:', requires, dependencies: structuredClone(lock.dependencies) }
    delete lock.dependencies.self.dependencies.self
    assert.equal(parse(write(lock)).links['node_modules/self'], '.')
    lock.dependencies.self.dependencies.self = { version: 'file:' }
    refuses(write(lock), '"node_modules/self" links to ".", which this is under already, and npm leaves it out', D('self', 'self'))
  })

  it('a "#" in a path as "%23", as npm 9 to 10.9.2 and 11.0.0 to 11.1.0 write it', () => {
    const hash = (version) => v2((l) => {
      l.packages[''].dependencies.d = 'file:d#1'
      l.packages['node_modules/d'].resolved = 'd#1'
      l.packages['d#1'] = l.packages.d
      delete l.packages.d
      l.dependencies.d.version = version
    })
    const options = (npm) => ({ semver, npm })
    assert.equal(parse(hash('file:d#1')).links['node_modules/d'], 'd#1')
    assert.equal(parse(hash('file:d%231')).links['node_modules/d'], 'd#1')
    for (const npm of ['9.0.0', '10.9.2', '11.1.0']) {
      assert.equal(parse(hash('file:d%231'), options(npm)).links['node_modules/d'], 'd#1', npm)
      refuses(hash('file:d#1'), 'expected "file:d%231", found the string "file:d#1", as npm writes it of "node_modules/d"', `${D('d')}.version`, options(npm))
    }
    for (const npm of ['10.9.3', '11.2.0', '12.0.0']) {
      refuses(hash('file:d%231'), 'expected "file:d#1", found the string "file:d%231", as npm writes it of "node_modules/d"', `${D('d')}.version`, options(npm))
    }
  })
})

describe('arguments', () => {
  it('a string, and the options this reader takes', () => {
    assert.throws(() => parseNpmLockfile(Buffer.from(write(BASE))), { name: 'TypeError', message: 'expected a string' })
    assert.throws(() => parseNpmLockfile(write(BASE)), { name: 'TypeError', message: 'checkVersions needs semver: pass it as semver, or set checkVersions to false' })
    assert.throws(() => parseNpmLockfile(write(BASE), { semver: {} }), { name: 'TypeError', message: 'semver: expected the semver package, with satisfies, valid, validRange' })
    assert.throws(() => parseNpmLockfile(write(BASE), { manifests: {} }), { name: 'TypeError', message: 'unknown option "manifests", of checkVersions, semver, legacyPeerDeps, npm, overrides' })
    assert.throws(() => parseNpmLockfile(write(BASE), { checkVersions: 0 }), { name: 'TypeError', message: 'checkVersions: expected a boolean' })
    assert.throws(() => parseNpmLockfile(write(BASE), { checkVersions: false, npm: 'v11.12.1' }), { name: 'TypeError', message: 'npm: expected a version of npm 9 or later, such as 11.12.1' })
    assert.throws(() => parseNpmLockfile(write(BASE), { checkVersions: false, npm: '8.19.4' }), { name: 'TypeError', message: 'npm: expected a version of npm 9 or later, such as 11.12.1' })
  })
})

describe('anything else is refused, as a LockfileError', () => {
  const VALUES = [null, true, false, 0, 1.5, '', 'x', '1.0.0', '^1.0.0', 'file:x', 'node_modules/b', [], ['x'], [1], {}, { x: 'y' }, { optional: true }, { link: true }]

  // A value set somewhere in `value`, or a key dropped or added.
  function scramble({ next, pick }, value) {
    if (typeof value !== 'object' || value === null || next() < 0.2) return pick(VALUES)
    const copy = Array.isArray(value) ? [...value] : { ...value }
    const keys = Object.keys(copy)
    const r = next()
    if (r < 0.15 && keys.length > 0) delete copy[pick(keys)]
    else if (r < 0.3) copy[pick(['x', 'link', 'version', 'resolved', 'node_modules/z', '__proto__', 'dev'])] = pick(VALUES)
    else if (keys.length > 0) {
      const key = pick(keys)
      copy[key] = scramble({ next, pick }, copy[key])
    }
    return copy
  }

  it('the base lockfile with a value scrambled', () => {
    const rand = random(0xBAD5)
    let read = 0
    for (let i = 0; i < 5000; i++) {
      const lock = scramble(rand, rand.next() < 0.5 ? BASE : BASE_V2)
      try {
        parse(write(lock))
        read++
      } catch (error) {
        // Written out only for a failure, as for thousands of refusals it
        // takes a while.
        if (!(error instanceof LockfileError)) assert.fail(`${error.stack}\n${write(lock)}`)
      }
    }
    assert.ok(read > 100, `only ${read} lockfiles were read`)
  })
})

const edit1 = (change) => edit(change, V1)

describe('a lockfile of version 1', () => {
  const lock = parse(write(V1))

  it('reads to each package where npm installs it, and each link and its directory', () => {
    assert.deepEqual(Object.keys(lock.packages), [
      'node_modules/@s/o', 'node_modules/a', 'node_modules/b', 'node_modules/c', 'node_modules/dv', 'node_modules/e', 'node_modules/f',
      'node_modules/my-q', 'node_modules/t', 'node_modules/t/node_modules/x', 'packages/ws/node_modules/b',
    ])
    assert.deepEqual(plain(lock.links), { 'node_modules/d': 'd', 'node_modules/ws': 'packages/ws' })
    assert.deepEqual(plain(lock.importers.d.requires), { b: { spec: '*', target: 'node_modules/b' } })
    assert.deepEqual(plain(lock.importers['packages/ws'].requires), { b: { spec: '^2.0.0', target: 'packages/ws/node_modules/b' } })
    assert.deepEqual([lock.lockfileVersion, lock.name, lock.version], [1, 'base', '1.0.0'])
  })

  it('of a project of no name, or no dependencies, as npm 6 writes it', () => {
    const nameless = parse(write({ requires: true, lockfileVersion: 1, dependencies: { ms: { version: '2.1.3', resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz', integrity: I } } }))
    assert.deepEqual([nameless.name, nameless.version, Object.keys(nameless.packages)], [undefined, undefined, ['node_modules/ms']])
    const empty = parse(write({ name: 'e6', version: '1.0.0', lockfileVersion: 1 }))
    assert.deepEqual([empty.name, empty.version, Object.keys(empty.packages)], ['e6', '1.0.0', []])
    refuses(write({ name: 'e6', lockfileVersion: 1, dependencies: {} }), 'expected true, found nothing', 'requires')
    refuses(write({ name: 'e6', lockfileVersion: 3, packages: { '': { name: 'e6' } } }), 'expected true, found nothing', 'requires')
  })

  it('a name and a version of the registry alone, an alias\'s its own', () => {
    assert.deepEqual([lock.packages['node_modules/my-q'].name, lock.packages['node_modules/my-q'].version], ['q', '1.0.0'])
    for (const location of ['node_modules/e', 'node_modules/f', 'node_modules/t']) assert.deepEqual([lock.packages[location].name, lock.packages[location].version], [undefined, undefined], location)
    assert.deepEqual(plain(lock.packages['node_modules/f'].resolution), { type: 'tarball', tarball: 'https://example.com/f.tgz', integrity: I })
    assert.deepEqual(plain(lock.packages['node_modules/t/node_modules/x']), { name: 'x', version: '1.0.0', resolution: undefined, requires: {}, inBundle: true, dev: false, optional: false, devOptional: false, peer: false })
  })

  it('a repository by its URL, or by a shortcut as npm 6 writes it, saved by its ssh URL', () => {
    const repo = { type: 'git', repo: 'git+ssh://git@github.com/user/e.git', commit: C }
    assert.deepEqual(plain(lock.packages['node_modules/e'].resolution), repo)
    assert.deepEqual(plain(parse(edit1((l) => (l.dependencies.e = { version: `github:user/e#${C}`, from: 'github:user/e#semver:^3.0.0' }))).packages['node_modules/e'].resolution), repo)
  })

  it('each requires met where npm looks, a range by a tarball, a repository or a directory taken as met', () => {
    refuses(edit1((l) => delete l.dependencies.b), '"^1.0.0" is met by nothing where npm looks for "b", so npm would install it', `${D('a')}.requires.b`)
    refuses(edit1((l) => (l.dependencies.a.requires.b = '^2.0.0')), '"^2.0.0" is not satisfied by "node_modules/b", 1.0.0, so npm would install another', `${D('a')}.requires.b`)
    assert.equal(parse(edit1((l) => (l.dependencies.a.requires.f = '^4.0.0'))).packages['node_modules/a'].requires.f.target, 'node_modules/f')
    assert.equal(parse(edit1((l) => (l.dependencies.a.requires.f = 'npm:f-pkg@^4.0.0'))).packages['node_modules/a'].requires.f.target, 'node_modules/f')
    assert.equal(parse(edit1((l) => (l.dependencies.a.requires.e = 'github:user/e#semver:^3.0.0'))).packages['node_modules/a'].requires.e.target, 'node_modules/e')
    assert.equal(parse(edit1((l) => (l.dependencies.a.requires.b = '^2.0.0')), { checkVersions: false }).packages['node_modules/a'].requires.b.target, 'node_modules/b')
  })

  // As npm 6 and npm 11.12.1 write a directory that asks for a directory and a tarball by a path.
  it('a path from the directory that asks or, as npm 6 writes it, from the project; a tarball by either, refused', () => {
    const asks = (requires, dependencies) => write({
      name: 'p', version: '1.0.0', lockfileVersion: 1, requires: true,
      dependencies: { local: { version: 'file:local', requires }, other: { version: 'file:other' }, ...dependencies },
    })
    for (const spec of ['file:other', 'file:../other']) assert.deepEqual(plain(parse(asks({ other: spec })).importers.local.requires), { other: { spec, target: 'link:other' } })
    refuses(asks({ other: 'file:local/other' }), '"file:local/other" asks for a link to "local/local/other", and "node_modules/other" is one to "other", so npm would install another', `${D('local')}.requires.other`)
    const child = { version: 'file:child-1.0.0.tgz', integrity: I }
    assert.equal(parse(asks({ child: 'file:../child-1.0.0.tgz' }, { child })).packages['node_modules/child'].resolution.tarball, 'file:child-1.0.0.tgz')
    assert.equal(parse(asks({}, { child, t: { version: 'file:t-1.0.0.tgz', integrity: I, requires: { child: 'file:child-1.0.0.tgz' } } })).packages['node_modules/t'].requires.child.target, 'node_modules/child')
    for (const spec of ['file:child-1.0.0.tgz', 'file:../child-1.0.0.tgz']) {
      refuses(asks({ child: spec }, { child: { ...child, version: spec } }),
        `"${spec}" and the version of "node_modules/child" name one tarball from the project, as npm 6 writes them, and another from "local", as npm 7 and later do: the lockfile does not say which`, `${D('local')}.requires.child`)
    }
  })

  it('where a package comes from, as npm writes it', () => {
    refuses(edit1((l) => delete l.dependencies.b.integrity), 'expected an integrity, which npm checks the tarball with', D('b'))
    refuses(edit1((l) => (l.dependencies.f.resolved = 'https://example.com/f.tgz')), 'npm writes none of a tarball', `${D('f')}.resolved`)
    refuses(edit1((l) => (l.dependencies.e.version = 'git+ssh://git@github.com/user/e.git#main')), 'expected a full commit hash after the "#" of "git+ssh://git@github.com/user/e.git#main"', `${D('e')}.version`)
    refuses(edit1((l) => (l.dependencies.d.version = 'file:./d')), 'expected "file:d", as npm writes a path', `${D('d')}.version`)
    refuses(edit1((l) => (l.dependencies.b.version = 'latest')), '"latest" is not a version, or an alias\'s, as npm writes one', `${D('b')}.version`)
  })

  it('a bundled package in the tarball of the package it is under, and nowhere else', () => {
    refuses(edit1((l) => (l.dependencies.b.bundled = true)), 'set, where nothing bundles it', `${D('b')}.bundled`)
    refuses(edit1((l) => (l.dependencies.t.dependencies.x.integrity = I)), 'npm takes it from the tarball of "node_modules/t", and from nothing else', `${D('t', 'x')}.integrity`)
  })

  it('a directory written alike under each link to it, but for what npm leaves out, and none of the project or above it', () => {
    refuses(edit1((l) => (l.dependencies.a.dependencies = { ws: { version: 'file:packages/ws' } })), 'written otherwise at dependencies.a.dependencies.ws, which npm reads into one with it', D('ws'))
    assert.equal(parse(edit1((l) => (l.dependencies.a.dependencies = { ws: l.dependencies.ws }))).links['node_modules/a/node_modules/ws'], 'packages/ws')
    const short = parse(edit1((l) => (l.dependencies.a.dependencies = { ws: { ...l.dependencies.ws, dependencies: undefined } })))
    assert.equal(short.packages['packages/ws/node_modules/b'].version, '2.0.0')
    refuses(edit1((l) => (l.dependencies.a.dependencies = { ws: { ...l.dependencies.ws, dependencies: { b: { ...l.dependencies.ws.dependencies.b, integrity: S1 } } } })),
      'written otherwise at dependencies.a.dependencies.ws.dependencies.b, which npm reads into one with it', D('ws', 'b'))
    for (const path of ['.', '..']) {
      refuses(edit1((l) => (l.dependencies.self = { version: `file:${path}` })), `a link to "${path}", the project, a directory it is in or one in a node_modules, which is not supported`, `${D('self')}.version`)
    }
  })

  it('names in one case in a node_modules', () => {
    refuses(edit1((l) => (l.dependencies.B = l.dependencies.b)), 'in the folder of "node_modules/b" to npm, which takes names in one case', D('B'))
  })

  // Two directories that link each other from their own node_modules, as npm 11.12.1 writes them: under each link,
  // the other's link written without what leads back to the directory above it.
  it('two directories linked to each other, each written short of the link back', () => {
    const a = { version: 'file:packages/a', requires: { b: 'file:../b' } }
    const b = { version: 'file:packages/b', requires: { a: 'file:../a' } }
    const cycle = {
      name: 'cycle', version: '1.0.0', lockfileVersion: 1, requires: true,
      dependencies: { a: published('a', '1.0.0'), b: published('b', '1.0.0'), x: { ...a, dependencies: { b } }, y: { ...b, dependencies: { a } } },
    }
    const { links, importers } = parse(write(cycle))
    assert.deepEqual(plain(links), { 'node_modules/x': 'packages/a', 'packages/a/node_modules/b': 'packages/b', 'node_modules/y': 'packages/b', 'packages/b/node_modules/a': 'packages/a' })
    assert.deepEqual(plain(importers['packages/b'].requires), { a: { spec: 'file:../a', target: 'link:packages/a' } })
    refuses(write({ ...cycle, dependencies: { ...cycle.dependencies, y: { ...b, dependencies: { a: { ...a, requires: { b: '*' } } } } } }), 'written otherwise at dependencies.x, which npm reads into one with it', D('y', 'a'))
  })
})
