import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { createVfs } from '@preventive/vfs'
import { checkWorkspace, findProjects } from '../src/pnpm/workspace.js'
import { cpuMs } from './helpers.js'

const projectsAt = (dirs, more = {}) => createVfs({ ...Object.fromEntries(dirs.map((dir) => [dir === '.' ? 'package.json' : `${dir}/package.json`, '{}'])), ...more })

const viewOf = (vfs, calls) => ({
  readdir: (path) => vfs.readdir(path),
  lstat: (path) => vfs.lstat(path),
  stat: (path) => vfs.stat(path),
  ...calls,
})

function viewOfDirs(dirs) {
  const typeOf = (path) => ({ type: dirs.has(path) ? 'directory' : 'file' })
  return { readdir: (path) => dirs.get(path), lstat: typeOf, stat: typeOf }
}

// pnpm 11 leaves out what a `!` glob takes with micromatch too, which
// takes a name starting with a dot where tinyglobby does not.
describe('checkWorkspace', () => {
  it('leaves out a directory under a dot directory by a `!` glob for pnpm 11 alone', () => {
    const ids = ['.', '.hidden/x']
    for (const packages of [['.hidden/*', '!**/x'], ['.hidden/*', '!*/x']]) {
      checkWorkspace(ids, packages, 10)
      assert.throws(() => checkWorkspace(ids, packages, 11), /^DeptreeError: importers\[".hidden\/x"\]: pnpm-workspace\.yaml's packages do not take this directory/u, packages.join(', '))
    }
    assert.throws(() => checkWorkspace(ids, ['**'], 11), /do not take this directory/u, 'a glob that takes it still spells the dot')
  })
})

// As `pnpm ls -r` lists them, with pnpm 10.33.4 and 11.28.2.
describe('findProjects', () => {
  const workspace = () => projectsAt([
    '.', 'packages/a', 'packages/b', 'packages/b/node_modules/x', 'packages/c/bower_components/y', '.hidden/d', 'packages/.dot',
    'other/e', 'packages/f/sub', 'node_modules/g', '.hidden/node_modules/h', 'x/.y/z', 'bower_components/w', 'tests/t',
  ], { 'packages/j/readme': '', 'packages/k/package.json/x': '', afile: '' })
  const changed = (change) => {
    const vfs = workspace()
    change(vfs)
    return vfs
  }
  const found = [
    [['packages/*'], ['packages/a', 'packages/b']],
    [['packages/**'], ['packages/a', 'packages/b', 'packages/f/sub']],
    // Where pnpm 9's fast-glob took otherwise: a `**` walks into no directory with a leading dot.
    [['**'], ['other/e', 'packages/a', 'packages/b', 'packages/f/sub', 'tests/t']],
    [['**', '!**/b'], ['other/e', 'packages/a', 'packages/f/sub', 'tests/t']],
    [['packages/.*'], ['packages/.dot']],
    [['*/*'], ['other/e', 'packages/a', 'packages/b', 'tests/t']],
    [['**/sub'], ['packages/f/sub']],
    [['./packages/*/', '!.hidden/**'], ['packages/a', 'packages/b']],
    [['**/node_modules/**'], []],
    [['**/bower_components/*'], []],
    [['x/.y/*'], ['x/.y/z']],
    [['x/**'], []],
    [['!packages/a', 'packages/*'], ['packages/b']],
    [['*', 'packages/k'], []],
    [['*s/*', '!*s/a'], ['packages/b', 'tests/t']],
    [['afile'], []],
    [['afile/*'], []],
    [['afile/x/*'], []],
    [[], []],
    [undefined, []],
  ]
  for (const [packages, ids] of found) {
    it(`finds ${JSON.stringify(packages)}`, () => {
      for (const major of [10, 11]) assert.deepEqual(findProjects(workspace(), packages, major), ['.', ...ids], String(major))
    })
  }

  // pnpm 10.33.4 and 11.28.2 list .hidden/node_modules/h for .hidden/**:
  // tinyglobby leaves out no node_modules under a directory with a leading
  // dot. What is installed there is no project here.
  it('refuses a node_modules pnpm walks into, and passes over one it leaves out', () => {
    for (const packages of [['.hidden/**'], ['.hidden/*'], ['.hidden/node_modules/*']]) {
      assert.throws(() => findProjects(workspace(), packages, 10), /^DeptreeError: ".hidden\/node_modules": pnpm-workspace\.yaml's packages walk into this node_modules, which is not supported$/u, packages.join(', '))
    }
    const vfs = changed((v) => {
      v.rm('/.hidden/node_modules/h', { recursive: true })
      v.symlink('../other', '/.hidden/link')
      v.symlink('../../x', '/other/node_modules')
    })
    assert.throws(() => findProjects(vfs, ['.hidden/**'], 10), /^DeptreeError: ".hidden\/node_modules": /u, 'an empty one')
    vfs.rm('/.hidden/node_modules', { recursive: true })
    assert.throws(() => findProjects(vfs, ['.hidden/**'], 10), /^DeptreeError: ".hidden\/link\/node_modules": pnpm-workspace\.yaml's packages walk into this node_modules/u, 'a link to one, through a link')
    assert.deepEqual(findProjects(workspace(), ['**', '.hidden/d'], 10), ['.', '.hidden/d', 'other/e', 'packages/a', 'packages/b', 'packages/f/sub', 'tests/t'])
  })

  // pnpm 12.8.1 lists the same where no glob with a `*` reaches
  // packages/k, whose package.json is a directory, which fails it; and
  // never walks into a node_modules, wherever it is.
  it('finds them as pnpm 12 does', () => {
    const vfs = changed((v) => v.rm('/packages/k', { recursive: true }))
    for (const [packages, ids] of found) assert.deepEqual(findProjects(vfs, packages, 12), ['.', ...ids], JSON.stringify(packages))
    for (const packages of [['packages/*'], ['*/*'], ['**'], ['p*/*']]) {
      assert.throws(() => findProjects(workspace(), packages, 12), /^DeptreeError: "packages\/k\/package\.json": pnpm 12 reads this as a manifest, and fails on it as a directory$/u, packages.join(', '))
    }
    assert.deepEqual(findProjects(workspace(), ['packages/k', 'packages/a'], 12), ['.', 'packages/a'])
    assert.deepEqual(findProjects(workspace(), ['.hidden/**'], 12), ['.', '.hidden/d'])
    assert.deepEqual(findProjects(workspace(), ['.hidden/node_modules/*'], 12), ['.'])
  })

  // A `**` takes no name before one spelled with a leading dot, as with
  // pnpm 12.8.1, where 11.28.2 does not; and the projects come by name.
  it('takes a dot directory a `**` stands before for pnpm 12 alone', () => {
    const vfs = projectsAt(['.', '.hid/c', 'a/.x/b', '.x', 'q/.hid/r', 'a/b', 'a-b'])
    assert.deepEqual(findProjects(vfs, ['**/.hid/*', '**/.x', 'a/**/.x/*'], 12), ['.', '.hid/c', '.x', 'a/.x/b', 'q/.hid/r'])
    assert.deepEqual(findProjects(vfs, ['**/.hid/*', '**/.x', 'a/**/.x/*'], 11), ['.', 'a/.x/b', 'q/.hid/r'])
    assert.deepEqual(findProjects(vfs, ['*'], 12), ['.', 'a-b'])
    assert.deepEqual(findProjects(vfs, ['a', 'a-b', 'a/b'], 12), ['.', 'a/b', 'a-b'])
    assert.deepEqual(findProjects(vfs, ['a', 'a-b', 'a/b'], 11), ['.', 'a-b', 'a/b'])
  })

  it('leaves out what a `!` glob takes under a dot directory for pnpm 11 alone', () => {
    const vfs = changed((v) => v.rm('/.hidden/node_modules', { recursive: true }))
    for (const packages of [['.hidden/**', '!**/d'], ['.hidden/*', '!*/d']]) {
      assert.ok(findProjects(vfs, packages, 10).includes('.hidden/d'), packages.join(', '))
      assert.ok(!findProjects(vfs, packages, 11).includes('.hidden/d'), packages.join(', '))
    }
  })

  it('reads only the directories tinyglobby walks into', () => {
    const vfs = changed((v) => v.mkdir('/.git/objects', { recursive: true }))
    const read = []
    const seen = viewOf(vfs, { readdir: (path) => (read.push(path), vfs.readdir(path)) })
    assert.deepEqual(findProjects(seen, ['packages/*'], 10), ['.', 'packages/a', 'packages/b'])
    assert.deepEqual(read.sort(), ['/', '/packages', '/packages/a', '/packages/b', '/packages/c', '/packages/f', '/packages/j', '/packages/k', '/packages/k/package.json'])
    read.length = 0
    findProjects(seen, ['**'], 10)
    assert.ok(!read.some((path) => path.startsWith('/.') || path.includes('/node_modules') || path.includes('bower_components')), read.join(', '))
  })

  // pnpm reads a manifest through a link, follows a link to a directory,
  // and reads package.json5 or package.yaml where there is no package.json.
  it('refuses a manifest not read here, the root\'s too, and a link pnpm would find a project through', () => {
    // At the root, in place of its package.json: pnpm 10.33.4 and 11.28.2
    // list packages/a alone for none, and lock no root.
    const atRoot = (change = () => {}) => (vfs) => {
      vfs.unlink('/package.json')
      change(vfs)
    }
    const none = /^DeptreeError: "package\.json": pnpm takes a workspace with no manifest at its root for one with no root project, which is not supported$/u
    const cases = [
      [(vfs) => vfs.writeFile('/packages/j/package.yaml', 'name: j'), /^DeptreeError: "packages\/j\/package\.yaml": pnpm reads this project's package\.yaml, which is not supported$/u],
      [(vfs) => vfs.writeFile('/packages/j/package.json5', '{}'), /package\.json5, which is not supported$/u],
      [(vfs) => vfs.symlink('../../other/e/package.json', '/packages/j/package.json'), /^DeptreeError: "packages\/j\/package\.json": a link pnpm would read a project's manifest through is not supported$/u],
      [(vfs) => vfs.symlink('../other/e', '/packages/link'), /^DeptreeError: "packages\/link": pnpm finds a project through this link, "packages\/link", which is not supported$/u],
      [atRoot((vfs) => vfs.writeFile('/package.yaml', 'name: r')), /^DeptreeError: "package\.yaml": pnpm reads this project's package\.yaml, which is not supported$/u],
      [atRoot((vfs) => vfs.symlink('other/e/package.json', '/package.json')), /^DeptreeError: "package\.json": a link pnpm would read a project's manifest through is not supported$/u],
      [atRoot(), none],
      [atRoot((vfs) => vfs.symlink('nowhere.json', '/package.json')), none],
    ]
    for (const [change, pattern] of cases) assert.throws(() => findProjects(changed(change), ['packages/*'], 10), pattern)
  })

  // As pnpm 10.33.4 and 11.28.2 read them.
  it('takes a package.json that is a link to nowhere, to a directory or to itself for no manifest, and reads the next name', () => {
    for (const target of ['../../nowhere.json', '../../other', 'package.json']) {
      const vfs = changed((v) => v.symlink(target, '/packages/j/package.json'))
      assert.deepEqual(findProjects(vfs, ['packages/*'], 10), ['.', 'packages/a', 'packages/b'], target)
      vfs.writeFile('/packages/j/package.yaml', 'name: j')
      assert.throws(() => findProjects(vfs, ['packages/*'], 10), /^DeptreeError: "packages\/j\/package\.yaml": pnpm reads this project's package\.yaml/u, target)
    }
  })

  // As pnpm 10.33.4 and 11.28.2 follow a link to a directory: a link
  // through which the globs take nothing is no project, and one through
  // which they take one is refused; a link in one followed is not
  // followed, and is refused where tinyglobby would walk into it.
  it('passes over a link to a directory where the globs take nothing through it, and refuses a link in one it follows', () => {
    const [direct, below] = [['.', 'packages/a', 'packages/b'], ['.', 'packages/a', 'packages/b', 'packages/f/sub']]
    for (const [target, packages, ids] of [['../other/e', ['packages/*', '!packages/link'], direct], ['../other/e', ['packages/**', '!packages/link'], below], ['../other', ['packages/*'], direct]]) {
      assert.deepEqual(findProjects(changed((v) => v.symlink(target, '/packages/link')), packages, 10), ids, packages.join(', '))
    }
    // Under a name `**` cannot take, it leads nowhere a glob takes.
    const underDot = changed((v) => v.symlink('../other', '/x/.link'))
    assert.deepEqual(findProjects(underDot, ['**'], 10), ['.', 'other/e', 'packages/a', 'packages/b', 'packages/f/sub', 'tests/t'])
    const nested = changed((v) => {
      v.mkdir('/o')
      v.symlink('../packages', '/o/back')
      v.symlink('../o', '/packages/link')
    })
    assert.throws(() => findProjects(nested, ['packages/**'], 10), /^DeptreeError: "packages\/link": a link to a directory in one tinyglobby follows, "packages\/link\/back", is not supported$/u)
  })

  it('throws a failure other than a path that leads nowhere', () => {
    const vfs = workspace()
    const denied = viewOf(vfs, { stat: (path) => (path === '/packages/a/package.json' ? assert.fail(Object.assign(new Error('denied'), { code: 'EACCES' })) : vfs.stat(path)) })
    assert.throws(() => findProjects(denied, ['packages/*'], 10), /^Error: denied$/u)
  })

  // pnpm reads the first manifest a directory has.
  it('passes over a package.yaml beside a package.json, and links to what is no project', () => {
    const vfs = changed((v) => {
      v.writeFile('/package.yaml', 'name: r')
      v.writeFile('/packages/a/package.yaml', 'name: a')
      v.writeFile('/other/e/package.yaml', 'name: e')
      v.symlink('../../other/e/package.json', '/packages/a/readme.md')
      v.symlink('../nowhere', '/packages/gone')
      v.symlink('packages', '/elsewhere')
    })
    assert.deepEqual(findProjects(vfs, ['packages/*'], 10), ['.', 'packages/a', 'packages/b'])
  })
})

describe('the globs', () => {
  // pnpm 10.33.4 and 11.28.2 list packages/a\nb for packages/*: a project
  // a lockfile could not name, which @preventive/lockfile refuses.
  it('take a name with a line terminator in it by `*`, and refuse the project', () => {
    checkWorkspace(['.', 'packages/a\nb', 'packages/a\rb', 'packages/a\u2028b', 'packages/a\u2029b'], ['packages/a*'])
    // A Vfs holds no such name; a view of a disk may.
    for (const name of ['a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', 'a\\b']) {
      const view = viewOfDirs(new Map([['/', ['package.json', 'packages']], ['/packages', ['c', name]], ['/packages/c', ['package.json']], [`/packages/${name}`, ['package.json']]]))
      assert.deepEqual(findProjects(view, ['packages/c'], 10), ['.', 'packages/c'], JSON.stringify(name))
      assert.throws(() => findProjects(view, ['packages/*'], 10), /^DeptreeError: ".*": expected a directory under the lockfile's, by its path from there in normal form, as a lockfile can key an importer$/u, JSON.stringify(name))
    }
    assert.throws(() => findProjects(viewOfDirs(new Map([['/', ['package.json', 'C:b']], ['/C:b', ['package.json']]])), ['*'], 10), /as a lockfile can key an importer$/u)
  })

  it('walk however deep a tree is, with no recursion', () => {
    const leaf = `/${'d/'.repeat(200).slice(0, -1)}`
    const depths = new Map()
    const typeOf = (path) => ({ type: path.endsWith('/package.json') ? 'file' : 'directory' })
    const readdir = (path) => {
      const limit = Error.stackTraceLimit
      Error.stackTraceLimit = Infinity
      depths.set(path, new Error('depth').stack.split('\n').length)
      Error.stackTraceLimit = limit
      return path === leaf ? ['package.json'] : ['d', ...path === '/' ? ['package.json'] : []]
    }
    assert.deepEqual(findProjects({ readdir, lstat: typeOf, stat: typeOf }, ['**'], 10), ['.', leaf.slice(1)])
    assert.equal(depths.get(leaf), depths.get('/'))
  })

  it('match however many `**` a glob has, with no recursion, in time linear in them', () => {
    assert.throws(() => checkWorkspace(['.', 'd/d'], [`${'**/'.repeat(100_000)}x`]), /do not take this directory/u)
    checkWorkspace(['.', 'd/d'], [`${'**/'.repeat(100_000)}d`])
  })

  it('match as many `**` as there are names in time', () => {
    const start = cpuUsage()
    assert.throws(() => checkWorkspace(['.', 'd/'.repeat(15) + 'd'], [`${'**/'.repeat(16)}x`]), /do not take this directory/u)
    const took = cpuMs(start)
    assert.ok(took < 1000, `${took}ms`)
  })
})

// What pnpm 10.33.4 and 11.28.2 list among directories with a leading
// dot: tinyglobby walks into a directory only where each name down to it
// is taken by the glob's name in the same place, a `**` there taking none
// with a leading dot, though its whole match takes a `**` for no name.
describe('findProjects under directories with a leading dot', () => {
  const workspace = () => projectsAt(['.', 'packages/a', '.hidden', 'x/.hidden', '.hidden/c', 'x/.hidden/c', '.a/.b', 'x/y/.b', 'x/.y/.b', 'x/z', '.c/d'])
  const found = [
    [['**/.hidden'], ['x/.hidden']],
    [['**/.hidden/**'], ['x/.hidden', 'x/.hidden/c']],
    [['x/**/.hidden'], []],
    [['**/.b'], ['x/y/.b']],
    [['**/.a/.b'], []],
    [['x/**/.y/.b'], []],
    [['**/d'], []],
    [['.*/**'], ['.c/d', '.hidden', '.hidden/c']],
    [['*/.*'], ['x/.hidden']],
    [['.hidden', '!**/.hidden'], []],
    [['.hidden/**', '!**/.hidden/**'], []],
    [['**', '!**/.hidden'], ['packages/a', 'x/z']],
  ]
  for (const [packages, ids] of found) {
    it(`finds ${JSON.stringify(packages)}`, () => {
      for (const major of [10, 11]) assert.deepEqual(findProjects(workspace(), packages, major), ['.', ...ids], String(major))
    })
  }

  it('holds the lockfile\'s importers to what tinyglobby walks into', () => {
    checkWorkspace(['.', 'x/.hidden'], ['**/.hidden'])
    // pnpm leaves out what is under bower_components, but not below a
    // directory with a leading dot, which `**` does not take there.
    checkWorkspace(['.', '.x/bower_components/y'], ['.x/**'])
    assert.throws(() => checkWorkspace(['.', 'x/bower_components/y'], ['**']), /do not take this directory/u)
    for (const [id, packages] of [['.hidden', ['**/.hidden']], ['x/.hidden', ['x/**/.hidden']], ['.c/d', ['**/d']], ['.hidden', ['.hidden', '!**/.hidden']]]) {
      assert.throws(() => checkWorkspace(['.', id], packages), /^DeptreeError: importers\[".*"\]: pnpm-workspace\.yaml's packages do not take this directory/u, `${id} ${packages}`)
    }
  })
})
