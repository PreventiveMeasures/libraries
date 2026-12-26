import { relative } from 'node:path/posix'

// What a Vfs holds under `root`, each by its path from there, `root` itself
// as `.` but for `/`: `dir` and a directory's mode, a file's mode and text,
// or `link` and where a link leads.
export function listing(vfs, root = '/') {
  const out = {}
  for (const { path, type } of vfs.walk(root)) {
    if (path === '/') continue
    const mode = vfs.lstat(path).mode.toString(8)
    out[relative(root, path) || '.'] = type === 'directory' ? `dir ${mode}` : type === 'symlink' ? `link ${vfs.readlink(path)}` : `${mode} ${vfs.readText(path)}`
  }
  return out
}
