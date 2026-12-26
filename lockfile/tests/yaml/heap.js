import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

// Runs `check`, a function of what yaml.js exports, in a process of its own,
// where the heap can be held to 64 MiB. It sees nothing of its test's file,
// and sets process.exitCode where what it reads is not what it should be.
export function inSmallHeap(check) {
  const yaml = JSON.stringify(new URL('../../yaml.js', import.meta.url).href)
  const { status, stderr } = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', `import(${yaml}).then(${check})`], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
}
