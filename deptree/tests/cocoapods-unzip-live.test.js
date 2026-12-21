import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { DeptreeError } from '../src/error.js'
import { portExtract, random, rawZipCaseOf, sorted, zipCaseOf } from './cocoapods-archives.js'

// Info-ZIP's unzip on the machine, if any, against the port: `unzip file.zip
// -d <dir>` as RemoteFile runs it, with nothing on stdin, under a umask of
// 0o022. Needs no Ruby, as the differential test does. The seeds are fixed.

const version = spawnSync('unzip', ['-v'], { encoding: 'utf8' })
const SKIP = !(version.status === 0 && /Info-ZIP/u.test(version.stdout)) && 'no Info-ZIP unzip on the PATH'

process.umask(0o022)

// Each directory made listable and removable on the way, as its mode is not
// compared.
function listing(root, prefix = '') {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return [[`${prefix}${name}`, 'symlink', readlinkSync(path)]]
    if (!st.isDirectory()) return [[`${prefix}${name}`, 'file', st.mode & 0o7777]]
    chmodSync(path, 0o700)
    return [[`${prefix}${name}`, 'directory'], ...listing(path, `${prefix}${name}/`)]
  })
}

// Each archive in a directory of its own, extracted there by an unzip of
// its own, all run from one shell: a process spawned from Node for each
// costs more than unzip does.
const UNZIP_EACH = 'for dir; do cd "$dir" && unzip -q file.zip -d "$dir" >"$dir.out" 2>"$dir.err"; echo $? >"$dir.status"; done'

function unzipExtract(cases) {
  const root = mkdtempSync(join(tmpdir(), 'deptree-unzip-live-'))
  try {
    const dirs = cases.map(({ archive }, i) => {
      const dir = join(root, String(i))
      mkdirSync(dir)
      writeFileSync(join(dir, 'file.zip'), Buffer.from(archive, 'base64'))
      return dir
    })
    const r = spawnSync('sh', ['-c', UNZIP_EACH, 'sh', ...dirs], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return dirs.map((dir) => {
      const status = Number(readFileSync(`${dir}.status`, 'utf8'))
      const entries = listing(dir).filter(([path]) => path !== 'file.zip')
      return status === 0 ? { entries } : { error: `${status}: ${readFileSync(`${dir}.out`, 'utf8')}${readFileSync(`${dir}.err`, 'utf8')}` }
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('the port, against unzip', { skip: SKIP }, () => {
  for (const [what, seed, caseOf] of [['as zip writes one', 13, zipCaseOf], ['with every field as given', 17, rawZipCaseOf]]) {
    it(`reads each zip ${what} as unzip extracts it, or refuses it, and refuses each unzip fails on`, async () => {
      const r = random(seed)
      const cases = []
      for (let i = 0; i < 300; i++) cases.push({ ...await caseOf(r), flatten: false })
      const unzipped = unzipExtract(cases)
      let compared = 0
      let refused = 0
      for (const [i, one] of cases.entries()) {
        const expected = unzipped[i]
        let ours
        try {
          ours = await portExtract(one)
        } catch (error) {
          if (!(error instanceof DeptreeError)) throw error
          refused++
          continue
        }
        assert.equal(expected.error, undefined, `unzip fails on what the port takes: ${expected.error} ${JSON.stringify(one)}`)
        assert.deepEqual(sorted(ours), sorted(expected.entries), JSON.stringify(one))
        compared++
      }
      assert.ok(compared > 100 && refused > 20, `compared ${compared}, refused ${refused}`)
    })
  }
})
