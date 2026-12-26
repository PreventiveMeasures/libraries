import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { mock } from 'node:test'

// `run` from `dir` with no home known: os.homedir() answers an empty $HOME as it is, and throws for a user with
// neither $HOME nor a passwd entry.
export async function withNoHome(dir, run) {
  const cwd = process.cwd()
  for (const homedir of [() => '', () => { throw new Error('uv_os_homedir returned ENOENT') }]) {
    const { mock: mocked } = mock.method(os, 'homedir', homedir)
    syncBuiltinESMExports()
    process.chdir(dir)
    try {
      await run()
    } finally {
      process.chdir(cwd)
      mocked.restore()
      syncBuiltinESMExports()
    }
  }
}
