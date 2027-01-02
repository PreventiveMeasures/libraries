// Shared by the tests of npm's tarballs: the registry, stubbed, for one
// version of one package.

import { serve } from './fetch-stub.js'
import { BYTES, sri } from './files.js'

export const tarballUrl = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`

// pkg@1.0.0: its version document's URL, its tarball's, and its dist.
export const DOC = 'https://registry.npmjs.org/pkg/1.0.0'
export const TGZ = 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz'
export const DIST = { tarball: TGZ, integrity: sri(BYTES) }

// The version's document, with `dist` as given and `fields` beside it, and
// its tarball as `served`. `calls` is every URL asked for.
export function stubRegistry({ name = 'pkg', version = '1.0.0', dist = {}, fields = {}, served = BYTES } = {}) {
  const tarball = tarballUrl(name, version)
  return serve((url) => {
    if (url === `https://registry.npmjs.org/${name}/${version}`) return Response.json({ name, version, ...fields, dist: { tarball, integrity: sri(BYTES), ...dist } })
    if (url === (dist.tarball ?? tarball)) return new Response(served)
    return Response.json({ error: 'Not found' }, { status: 404 })
  })
}
