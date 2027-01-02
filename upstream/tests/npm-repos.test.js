import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { getGitHub, readPackageRepoCache, resolvePackageRepos, setCacheDir, writePackageRepoCache } from '../npm.js'
import { forbidRequests, serve } from './fetch-stub.js'
import { namesIn, ownDir, plant } from './files.js'

const CACHE_DIR = ownDir('npm-repos')
setCacheDir(CACHE_DIR)
const REPOS = join(CACHE_DIR, 'npm', 'repos')
const DAY = 24 * 60 * 60 * 1000

const nameIn = (url) => url.slice('https://registry.npmjs.org/'.length, -'/latest'.length)

// What `registry.npmjs.org/<name>/latest` answers, by name, reduced to the
// fields getGitHub reads. `calls` records every name asked for, which
// is what the cache is supposed to keep short.
function stubRegistry(documents) {
  const calls = []
  serve((url) => {
    const name = nameIn(url)
    calls.push(name)
    return documents[name] ? Response.json({ name, ...documents[name] }) : Response.json({ error: 'Not found' }, { status: 404 })
  })
  return calls
}

// The shape most packages carry: an `/issues` tracker on the repo
// itself, with no `repository` to take first.
const tracked = (repo) => ({ bugs: { url: `https://github.com/${repo}/issues` }, homepage: `https://github.com/${repo}#readme` })

// getGitHub, against one package's registry document.
async function resolveOne(document) {
  stubRegistry({ pkg: document })
  return await getGitHub('pkg')
}

describe('getGitHub', () => {
  for (const [name, document, github] of [
    ['reads the repo off the issue tracker', tracked('lodash/lodash'), 'lodash/lodash'],
    ['reads the tracker without a homepage beside it', { bugs: { url: 'https://github.com/acme/app/issues' } }, 'acme/app'],
    ['upgrades an http tracker link', { bugs: { url: 'http://github.com/lodash/lodash/issues' }, homepage: 'https://github.com/lodash/lodash#readme' }, 'lodash/lodash'],
    // has-symbols' tracker and homepage still name its old owner.
    ['takes `repository` over a stale tracker', { repository: { url: 'git://github.com/inspect-js/has-symbols.git', type: 'git' }, ...tracked('ljharb/has-symbols') }, 'inspect-js/has-symbols'],
    // @exodus/test's tracker names ExodusOSS/tests, which is not its repo.
    ['takes `repository` over a misspelt tracker', { repository: { url: 'git+https://github.com/ExodusOSS/test.git', type: 'git' }, bugs: { url: 'https://github.com/ExodusOSS/tests/issues' }, homepage: 'https://github.com/ExodusOSS/test' }, 'ExodusOSS/test'],
    // srvx: docs at srvx.h3.dev, code at github.com/h3js/srvx, which only the shorthand names.
    ["reads npm's `owner/name` shorthand when the package's own site is the homepage", { homepage: 'https://srvx.h3.dev', repository: { url: 'h3js/srvx', type: 'git' } }, 'h3js/srvx'],
    ['takes the shorthand as a bare string', { repository: 'h3js/srvx' }, 'h3js/srvx'],
    ['takes the shorthand with an explicit `github:`', { repository: { url: 'github:h3js/srvx' } }, 'h3js/srvx'],
    ['keeps dots in the REPO name — `socket.io` is a repo', { repository: 'socketio/socket.io' }, 'socketio/socket.io'],
    ['falls back to a GitHub homepage when nothing else names the repo', { homepage: 'https://github.com/acme/app#readme' }, 'acme/app'],
    ['reads a homepage ending in `.git/`', { homepage: 'https://github.com/acme/app.git/' }, 'acme/app'],
    ['takes a homepage behind the other two, not ahead of them', { ...tracked('acme/app'), homepage: 'https://github.com/other/docs' }, 'acme/app'],
    ['falls through a repository that is no `owner/name` to the next source', { repository: 'acme/..', homepage: 'https://github.com/acme/app' }, 'acme/app'],
  ]) {
    it(name, async () => {
      assert.deepEqual(await resolveOne(document), { github, url: `https://github.com/${github}` })
    })
  }

  it('reads a canonical repository URL, in every spelling npm accepts', async () => {
    // The field read first, and all a package whose `bugs` npm never
    // filled in has.
    for (const [url, github] of [
      ['git+https://github.com/acme/widget.git', 'acme/widget'],
      ['https://github.com/acme/widget', 'acme/widget'],
      ['https://github.com/acme/widget/', 'acme/widget'],
      ['git://github.com/acme/widget.git', 'acme/widget'],
      ['git+ssh://git@github.com/acme/widget.git', 'acme/widget'],
      ['git@github.com:acme/widget.git', 'acme/widget'],
      ['https://github.com/socketio/socket.io.git', 'socketio/socket.io'],
    ]) {
      assert.deepEqual(await resolveOne({ repository: { url } }), { github, url: `https://github.com/${github}` }, url)
    }
  })

  for (const [what, documents] of [
    // github.com has to be the host. Any of these passing would point
    // the package at a repo it never came from.
    ['a URL that only LOOKS like a GitHub one', [
      { repository: 'https://evil.example/github.com/acme/widget' }, { repository: 'https://github.com.evil.example/acme/widget' }, { repository: 'https://gitlab.com/acme/widget.git' },
      { homepage: 'https://evil.example/github.com/acme/app' }, { homepage: 'https://github.com.evil.example/acme/app' },
    ]],
    ['a URL that points INTO a repo, or at an owner, rather than at a repo', [
      { repository: 'https://github.com/acme/widget/blob/main/pkg' }, { repository: 'https://github.com/acme' },
      { homepage: 'https://github.com/acme/app/issues' }, { homepage: 'https://github.com/acme' },
    ]],
    // Dots in the first segment are the tell: this is a domain with a
    // path, not `owner/name`, and taking it would point the package at
    // a github.com URL that does not exist.
    ['a value that names a host rather than an owner', [{ repository: { url: 'srvx.h3.dev/srvx' } }]],
    ["another forge's shorthand", [{ repository: 'gitlab:owner/name' }, { repository: { url: 'bitbucket:owner/name' } }]],
    ['what is not `owner/name` by GitHub rules', ['acme/..', 'acme/.', 'https://github.com/acme/..', '-acme/app', 'ac_me/app', `${'a'.repeat(40)}/app`].map((repository) => ({ repository }))],
    ['a tracker that is not a GitHub /issues page', [{ bugs: { url: 'https://bugs.example.com/file' }, homepage: 'https://example.com' }, { bugs: { url: 'https://github.com/owner/name' }, homepage: 'https://example.com' }]],
    ['a package that names no repo at all', [{ homepage: 'https://example.com' }]],
  ]) {
    it(`refuses ${what}`, async () => {
      for (const document of documents) {
        await assert.rejects(resolveOne(document), { message: 'getGitHub: no GitHub repo for pkg' }, JSON.stringify(document))
      }
    })
  }

  it("takes the scoped names npm does, and the registry's answer only for the name asked", async () => {
    for (const name of ['@foo.bar/pkg', '@foo_bar/pkg', 'pkg.', 'a..b', '@scope/_pkg', '@scope/-pkg', '@_scope/pkg', 'A1']) {
      stubRegistry({ [name]: tracked('acme/app') })
      assert.equal((await getGitHub(name)).github, 'acme/app', name)
    }
    await assert.rejects(resolveOne({ name: 'other', ...tracked('acme/app') }), /getGitHub: the registry answered for "other", not pkg/u)
  })
})

describe('getGitHub — where in the repo the package sits', () => {
  // With no directory, not an empty one, where none is known: unknown, not the root.
  const APP = { github: 'acme/app', url: 'https://github.com/acme/app' }

  for (const [name, document, expected] of [
    // @babel/core: babel/babel is hundreds of packages, and a link that
    // stops at the root lands on none of them.
    ["takes npm's `repository.directory`", { repository: { url: 'https://github.com/babel/babel.git', type: 'git', directory: 'packages/babel-core' } },
      { github: 'babel/babel', directory: 'packages/babel-core', url: 'https://github.com/babel/babel' }],
    // @preventive/diff spells it exactly this way and sets no `directory`.
    ['takes it from a `homepage` pointing into the repo when npm has none', {
      homepage: 'https://github.com/PreventiveMeasures/libraries/tree/main/diff',
      repository: { url: 'git+https://github.com/PreventiveMeasures/libraries.git', type: 'git' },
      bugs: { url: 'https://github.com/PreventiveMeasures/libraries/issues' },
    }, { github: 'PreventiveMeasures/libraries', directory: 'diff', url: 'https://github.com/PreventiveMeasures/libraries' }],
    ['takes it from a homepage that is all that names the repo', { homepage: 'https://github.com/acme/app/tree/main/packages/pkg' }, { ...APP, directory: 'packages/pkg' }],
    ["strips npm's `#readme` off the homepage", { repository: { url: 'https://github.com/acme/app.git' }, homepage: 'https://github.com/acme/app/tree/HEAD/packages/web#readme' }, { ...APP, directory: 'packages/web' }],
    ["prefers npm's field over the homepage", { repository: { url: 'https://github.com/acme/app.git', directory: 'packages/real' }, homepage: 'https://github.com/acme/app/tree/main/packages/other' }, { ...APP, directory: 'packages/real' }],
    ['keeps `repository` and its directory over a tracker naming another repo', { ...tracked('acme/app'), repository: { url: 'https://github.com/other/mono.git', directory: 'packages/thing' } },
      { github: 'other/mono', directory: 'packages/thing', url: 'https://github.com/other/mono' }],
    // `repository` names no GitHub repo, so the tracker decides, and the
    // directory is a path in the other one that says nothing about this.
    ['drops a directory that belongs to a DIFFERENT repo', { bugs: { url: 'https://github.com/acme/app/issues' }, repository: { url: 'https://gitlab.com/other/mono.git', directory: 'packages/thing' } }, APP],
    ['drops a homepage path that points into a different repo', { bugs: { url: 'https://github.com/acme/app/issues' }, homepage: 'https://github.com/other/mono/tree/main/packages/thing' }, APP],
    // It would be spliced into a github.com URL as-is.
    ['refuses a traversal in the directory', { repository: { url: 'https://github.com/acme/app.git', directory: '../../etc' } }, APP],
  ]) {
    it(name, async () => {
      assert.deepEqual(await resolveOne(document), expected)
    })
  }
})

describe('the npm → GitHub repo cache', () => {
  // lodash's file: the entry a write leaves there now, with `changes` to
  // it, or the text given.
  const file = (changes) => plant(join(REPOS, 'lodash.json'), typeof changes === 'string' ? changes : JSON.stringify({ at: Date.now(), v: 5, name: 'lodash', github: 'lodash/lodash', directory: '', ...changes }))

  it('reads back what it wrote: a directory, a root package as an empty one, and one whose place is unknown as none', async () => {
    assert.equal(await writePackageRepoCache('@babel/core', 'babel/babel', 'packages/babel-core'), true)
    assert.deepEqual(await readPackageRepoCache('@babel/core'), { github: 'babel/babel', directory: 'packages/babel-core' })
    assert.equal(await writePackageRepoCache('lodash', 'lodash/lodash', ''), true)
    assert.deepEqual(await readPackageRepoCache('lodash'), { github: 'lodash/lodash', directory: '' })
    assert.equal(await writePackageRepoCache('left-pad', 'stevemao/left-pad'), true)
    assert.deepEqual(await readPackageRepoCache('left-pad'), { github: 'stevemao/left-pad' })
  })

  it('misses on a name it has never seen', async () => {
    assert.equal(await readPackageRepoCache('left-pad'), null)
  })

  it('keeps a scoped name in ONE file rather than a directory', async () => {
    // `@babel/core` unescaped would put `core.json` under an `@babel`
    // directory — a path built out of a name a caller handed in.
    await writePackageRepoCache('@babel/core', 'babel/babel')
    assert.deepEqual(await readdir(REPOS), ['@babel+core.json'])
    assert.deepEqual(await readPackageRepoCache('@babel/core'), { github: 'babel/babel' })
  })

  it('refuses to write what a lookup would never answer', async () => {
    await assert.rejects(writePackageRepoCache('lodash', 'lodash/..'), /github must be "owner\/name"/u)
    await assert.rejects(writePackageRepoCache('lodash', 'lodash'), /github must be "owner\/name"/u)
    // The reader discards a `.git` slug, so the writer refuses one: whatever it writes reads back.
    await assert.rejects(writePackageRepoCache('lodash', 'lodash/lodash.git'), /github must be "owner\/name" with no trailing "\.git"/u)
    await assert.rejects(writePackageRepoCache('lodash', 'lodash/lodash', '../etc'), /directory must be a path inside the repository/u)
    await assert.rejects(writePackageRepoCache('../lodash', 'lodash/lodash'), /name must be an npm package name/u)
    await assert.rejects(readPackageRepoCache(['lodash']), /name must be an npm package name/u)
    assert.deepEqual(await namesIn(REPOS), [])
  })

  it('hits on an entry of its own rules inside the TTL, with a directory or none', async () => {
    await file({ at: Date.now() - 29 * DAY })
    assert.deepEqual(await readPackageRepoCache('lodash'), { github: 'lodash/lodash', directory: '' })
    await file({ directory: undefined })
    assert.deepEqual(await readPackageRepoCache('lodash'), { github: 'lodash/lodash' }, 'none: unknown')
  })

  it('misses on an entry too old, stamped by earlier rules, half-written, for another name, or that a lookup would not give', async () => {
    for (const changes of [
      { at: Date.now() - 31 * DAY }, { at: Date.now() + 60_000 }, { at: String(Date.now()) }, { at: undefined },
      // It may name a repo getRepo no longer would.
      { v: 1 }, { v: 2 },
      // v3 wrote `''` for a package that declared no directory as for one at the root.
      { v: 3 },
      // v4 passed over an owner like `Qix-`.
      { v: 4 },
      // Before `directory` existed. Read leniently, it would answer with
      // the repo and no directory, and a monorepo package would quietly
      // link to the repo root for a month rather than being looked up once.
      { v: undefined, directory: undefined },
      { v: undefined },
      '{"at":1,"github":"lodash/lo',
      { name: 'other' },
      { github: { repo: 'lodash/lodash' } }, { github: '' }, { github: 'lodash/..' }, { github: 'https://evil.example/x' }, { github: 'lodash/lodash.git' },
      { directory: '../etc' }, { directory: null },
    ]) {
      await file(changes)
      assert.equal(await readPackageRepoCache('lodash'), null, JSON.stringify(changes))
    }
  })
})

describe('resolvePackageRepos', () => {
  for (const [what, documents, expected] of [
    ['a repo', { lodash: tracked('lodash/lodash'), '@babel/core': tracked('babel/babel') }, { lodash: { github: 'lodash/lodash' }, '@babel/core': { github: 'babel/babel' } }],
    // The cache refuses a `.git` slug, so getRepo must never answer one: `.git.git` drops both, and
    // `.GIT`, which no parser drops, is no `.git` to it either.
    ['a repo whatever its suffix', { upper: { repository: 'acme/upper.GIT' }, twice: { repository: 'https://github.com/acme/twice.git.git' } }, { upper: { github: 'acme/upper.GIT' }, twice: { github: 'acme/twice' } }],
    // The whole point of writing it: a cached monorepo package that came
    // back without one would link to the root of a repo of hundreds.
    ['a directory', { '@babel/core': { repository: { url: 'https://github.com/babel/babel.git', directory: 'packages/babel-core' } } }, { '@babel/core': { github: 'babel/babel', directory: 'packages/babel-core' } }],
    ['a declared root as `""`, and no directory declared as none', { root: { repository: { url: 'https://github.com/acme/root.git', directory: './' } }, unknown: tracked('acme/unknown') }, { root: { github: 'acme/root', directory: '' }, unknown: { github: 'acme/unknown' } }],
  ]) {
    it(`asks the registry once per package and serves the next run from disk: ${what}`, async () => {
      const names = Object.keys(documents)
      const asked = stubRegistry(documents)
      assert.deepEqual([...await resolvePackageRepos(names)], Object.entries(expected))
      assert.deepEqual(asked.toSorted(), names.toSorted())
      const again = forbidRequests()
      assert.deepEqual([...await resolvePackageRepos(names)], Object.entries(expected), 'off disk')
      assert.deepEqual(again, [])
    })
  }

  it('does NOT cache a failure — the next run asks again', async () => {
    // A 404, a rate limit and a package with no repo link all land here.
    // Filing any of them would cost a month of packages with no link.
    const failed = stubRegistry({})
    assert.deepEqual([...await resolvePackageRepos(new Set(['lodash']))], [])
    assert.deepEqual(failed, ['lodash'])
    assert.deepEqual(await namesIn(REPOS), [])

    const recovered = stubRegistry({ lodash: tracked('lodash/lodash') })
    assert.deepEqual([...await resolvePackageRepos(new Set(['lodash']))], [['lodash', { github: 'lodash/lodash' }]])
    assert.deepEqual(recovered, ['lodash'])
  })

  it('under cachedOnly, answers from disk alone, one not there going without a link', async () => {
    await writePackageRepoCache('lodash', 'lodash/lodash')
    const calls = forbidRequests()
    assert.deepEqual([...await resolvePackageRepos(new Set(['lodash', 'left-pad']), { cachedOnly: true })], [['lodash', { github: 'lodash/lodash' }]])
    assert.deepEqual(calls, [])
  })

  it('looks up again an entry resolved before `repository` took precedence', async () => {
    // Filed when the stale tracker won, it would keep has-symbols on its
    // old owner for the rest of its month.
    await plant(join(REPOS, 'has-symbols.json'), JSON.stringify({ at: Date.now(), v: 1, name: 'has-symbols', github: 'ljharb/has-symbols', directory: '' }))
    const asked = stubRegistry({ 'has-symbols': { repository: { url: 'git://github.com/inspect-js/has-symbols.git' }, ...tracked('ljharb/has-symbols') } })
    assert.deepEqual([...await resolvePackageRepos(['has-symbols'])], [['has-symbols', { github: 'inspect-js/has-symbols' }]])
    assert.deepEqual(asked, ['has-symbols'])
    assert.deepEqual(await readPackageRepoCache('has-symbols'), { github: 'inspect-js/has-symbols' })
  })

  it('asks a few at a time, not all at once', { timeout: 10_000 }, async () => {
    let inFlight = 0
    let most = 0
    const firstBatch = Promise.withResolvers()
    serve(async (url) => {
      inFlight++
      most = Math.max(most, inFlight)
      // Let all eight workers start, even if their cache reads take more than 5 ms.
      if (inFlight === 8) firstBatch.resolve()
      await firstBatch.promise
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      inFlight--
      const name = nameIn(url)
      return Response.json({ name, ...tracked(`acme/${name}`) })
    })
    const names = Array.from({ length: 30 }, (_, i) => `pkg${i}`)
    const repos = await resolvePackageRepos(names)
    assert.equal(repos.size, 30)
    assert.deepEqual(repos.get('pkg7'), { github: 'acme/pkg7' })
    assert.equal(most, 8)
  })
})
