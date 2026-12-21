import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { compareTrees, formatPatch } from '../compare.js'
import { CASES } from './cases.js'
import { diffFlags, entriesOf, liveSkip, numstatOf, rawOf, readNumstat, readRaw, repositories, withoutIndex } from './git.js'
import { treePair } from './random.js'

// The recordings say what git said once, of pairs made to say one thing
// each; this asks the git on the machine, when it is 2.44 or later, about
// pairs made at random, and has it apply every patch compare writes.
// Skipped without one -- git.test.js carries the package everywhere else.
//
// Where a file's lines have more than one shortest change set, git's search
// and diff's may settle on different ones, and the hunks differ while
// meaning the same; so a random pair is held to git's raw output, its
// counts, every line of its patch that is not a hunk's, and to the patch
// carrying the old tree to the new one -- not to git's hunks.

const SEEDS = 40
// Every line of a patch but its hunks'.
const HEADER = /^(?:diff --git |old mode |new mode |new file mode |deleted file mode |similarity index |rename from |rename to |--- |\+\+\+ |Binary files )/u
const headers = (patch) => patch.split('\n').filter((line) => HEADER.test(line))

// A patch with no binary file in it, which git apply can carry out.
const appliable = (patch) => !patch.includes('\nBinary files ')

describe('git agrees', { skip: liveSkip() }, () => {
  // Every pair here in one repository, the cases' first, then each seed's, made as the first test asks for one.
  const random = Array.from({ length: SEEDS }, (_, i) => treePair(i + 1))
  let made = null
  const repository = (i) => (made ??= repositories([...CASES, ...random].map((pair) => [pair.old, pair.new]))).pairs[i]
  after(() => made?.close())

  for (const [i, { name, options, old, new: fresh }] of CASES.entries()) {
    it(`applies the patch for: ${name}`, () => {
      const patch = formatPatch(compareTrees(entriesOf(old), entriesOf(fresh), { renamesByPath: false, ...options }))
      if (appliable(patch)) assert.ok(repository(i).applies(patch))
    })
  }

  for (let seed = 1; seed <= SEEDS; seed++) {
    // Some under a stricter threshold, some under a limit that skips the scores.
    const options = seed % 5 === 0 ? { renames: 90 } : seed % 7 === 0 ? { renameLimit: 1 } : {}
    it(`on random trees, seed ${seed}${options.renames ? ' at 90%' : options.renameLimit ? ' with a rename limit of 1' : ''}`, () => {
      const pair = random[seed - 1], repo = repository(CASES.length + seed - 1)
      const flags = diffFlags(options)
      const changes = compareTrees(entriesOf(pair.old), entriesOf(pair.new), { renamesByPath: false, ...options })
      assert.deepEqual(rawOf(changes), readRaw(repo.diff([...flags, '--raw', '-z'])))
      assert.deepEqual(numstatOf(changes), readNumstat(repo.diff([...flags, '--numstat', '-z'])))
      const patch = formatPatch(changes)
      assert.deepEqual(headers(patch), headers(withoutIndex(repo.diff(flags))))
      if (appliable(patch)) assert.ok(repo.applies(patch), 'git apply carries the old tree to the new one')
      // Renames by path are no git's, but a patch naming them is one git applies.
      const byPath = formatPatch(compareTrees(entriesOf(pair.old), entriesOf(pair.new), options))
      if (appliable(byPath)) assert.ok(repo.applies(byPath), 'and with renames by path')
      // Nor are renames from rewrites, a path renamed and added again, nor copies of a part of a file.
      const fromRewrites = formatPatch(compareTrees(entriesOf(pair.old), entriesOf(pair.new), { ...options, renamesFromRewrites: true, copies: true }))
      if (appliable(fromRewrites)) assert.ok(repo.applies(fromRewrites), 'and with renames from rewrites and copies')
    })
  }
})
