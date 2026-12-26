// The lockfiles scripts/record-bundler.js records, by name, `bundler-4.0.22`:
// one JSON object of their texts, brotli-compressed, in fixtures.json.br.
import { readFixtures } from '../helpers.js'

export const FIXTURES = readFixtures(new URL('fixtures.json.br', import.meta.url))
