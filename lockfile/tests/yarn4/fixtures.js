// By name: `lock`, the yarn.lock, and the `repository`, `commit` and `yarn` that wrote it.
import { readFixtures } from '../helpers.js'

export const FIXTURES = readFixtures(new URL('fixtures.json.br', import.meta.url))
