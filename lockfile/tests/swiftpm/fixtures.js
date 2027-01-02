// The fixtures, in one file, fixtures.json.br, as scripts/record-swiftpm.js
// records them: by run, the Package.resolved SwiftPM wrote, as `resolved`,
// and the root's manifest it was written for, as `manifest`, each as its
// text.
import { readFixtures } from '../helpers.js'

export const FIXTURES = readFixtures(new URL('fixtures.json.br', import.meta.url))
