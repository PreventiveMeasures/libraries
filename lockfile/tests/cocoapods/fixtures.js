// The fixtures, in one file, fixtures.json.br, as
// scripts/record-cocoapods.js records them: by run, the Podfile.lock
// CocoaPods wrote, as `lock`, and the Podfile it was written for, as
// `podfile`, each as its text.
import { readFixtures } from '../helpers.js'

export const FIXTURES = readFixtures(new URL('fixtures.json.br', import.meta.url))
