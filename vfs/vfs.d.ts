/**
 * An in-memory filesystem with POSIX path resolution
 *
 * ```js
 * import { createVfs, vfsFromEntries } from '@preventive/vfs'
 * ```
 *
 * Paths resolve from `/`, a name at a time, following links as the kernel does; a relative path is one under `/`,
 * and nothing is folded by spelling. Nothing reads a clock: an mtime is 0 unless set.
 *
 * @module @preventive/vfs
 */

/** What a name holds */
export type NodeType = 'file' | 'directory' | 'symlink';

/**
 * What is at a path of a source tree: text or bytes are a file, an object says what else
 *
 * A symlink's `target` is kept as spelled; a hard link's is the path it names, spelled as a key is.
 */
export type Source =
  | string
  | Uint8Array
  | { type: 'file'; data?: string | Uint8Array; mode?: number; mtime?: number }
  | { type: 'directory'; mode?: number; mtime?: number }
  | { type: 'symlink'; target: string; mode?: number; mtime?: number }
  | { type: 'hardlink'; target: string };

/**
 * A source tree as a flat map: a path to what is there, spelled from `/` or relative to it, and otherwise by an
 * entry name's rules (`EntryInput`)
 *
 * Parent directories are implied.
 */
export type Sources = Record<string, Source> | Map<string, Source>;

/**
 * What `vfsFromEntries()` takes: tar's entries (`Entry`), or the same with the optional fields left out
 *
 * A name follows tar's rules: relative, with no empty or `..` segment, no control, line separator or bidirectional
 * character, no backslash, no drive letter in front, at most 4096 bytes, and a trailing slash on a directory alone;
 * it may repeat only as the same entry again. `data` is a file's and `linkname` a link's: either given on another
 * type is refused, not dropped. A hard link's `mode` and `mtime`, where given, must be its target's. A `mode` or
 * `mtime` of `null` is refused, not taken for left out.
 */
export interface EntryInput {
  name: string;
  /** Default: `'file'`; a `'contiguous-file'` is a file */
  type?: NodeType | 'hardlink' | 'contiguous-file';
  data?: string | Uint8Array;
  mode?: number;
  mtime?: number;
  /** A symlink's target, or the name of the earlier entry a hard link is a second name for */
  linkname?: string;
}

/** How `mount()` settles a name the tree has where one is taken already */
export type Clash = 'error' | 'keep' | 'replace';

/** What `stat()` and `lstat()` answer */
export interface Stat {
  type: NodeType;
  /** The inode's number: two names of one hard-linked file share it */
  ino: number;
  mode: number;
  /** Whole seconds since the epoch, as tar stores it; it changes only when set */
  mtime: number;
  /** A file's byte length, a link's target's length in bytes of UTF-8, and 0 for a directory */
  size: number;
}

/** An entry `walk()` yields */
export interface WalkEntry {
  /** From `/` */
  path: string;
  type: NodeType;
  /** 0 for what the walk starts at */
  depth: number;
}

/** Names in the directory at `path` that are one by a fold, in code point order */
export interface Collision {
  path: string;
  names: string[];
}

/**
 * An entry of tar (`@preventive/archive/tar.js`), as far as a Vfs holds it
 *
 * A `hardlink` is a second name for an earlier entry.
 */
export interface Entry {
  name: string;
  type: NodeType | 'hardlink';
  mode: number;
  mtime: number;
  /** The target of a link of either kind, else `''` */
  linkname: string;
  /** A file's bytes, else empty */
  data: Uint8Array;
}

/**
 * An in-memory filesystem
 *
 * Every method throws a `VfsError` with the POSIX code for what went wrong, and a `TypeError` or `RangeError` for an
 * argument of the wrong type or range. Bytes returned are the file's own and must not be written into; bytes given
 * are copied, unless `writeFile()` is told to adopt them.
 */
export class Vfs {
  constructor();
  stat(path: string): Stat;
  lstat(path: string): Stat;
  isFile(path: string): boolean;
  isDirectory(path: string): boolean;
  isSymlink(path: string): boolean;
  realpath(path: string): string;
  readFile(path: string): Uint8Array;
  /** The file as UTF-8; EILSEQ where it is not */
  readText(path: string): string;
  readlink(path: string): string;
  /** The names in a directory, in code point order */
  readdir(path: string): string[];
  /** With `adopt`, bytes given are stored as they are, not copied: the writer must not write into them after */
  writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { mode?: number; mtime?: number; adopt?: boolean }
  ): void;
  appendFile(path: string, data: string | Uint8Array): void;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number; mtime?: number }): void;
  /**
   * A link's mode is 0o777 unless given here, as `chmod()` follows the link
   *
   * The target is at most 4096 bytes of UTF-8, as a filesystem and an archive hold it, or ENAMETOOLONG.
   */
  symlink(target: string, path: string, options?: { mode?: number; mtime?: number }): void;
  /** A symlink at `existing` is linked itself, unless a trailing slash follows it; a directory is EPERM */
  hardlink(existing: string, path: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  rm(path: string, options?: { recursive?: boolean }): void;
  rename(from: string, to: string): void;
  chmod(path: string, mode: number): void;
  utimes(path: string, mtime: number): void;
  /**
   * Merge a copy of `tree` into the directory `path` leads to (default: `/`)
   *
   * A directory of the tree merges into one there of the same name, which keeps its mode and mtime; anything else
   * under a name taken is a clash: `'error'` (the default) throws EEXIST at it, `'keep'` leaves the tree's entry out,
   * `'replace'` removes what is there, a directory with all under it. A function is asked for each clash, in walk
   * order, with the path the tree's entry would take and those there it clashes with. With `fold`, which takes a
   * name to the key a filesystem knows it by (as one that ignores case does), a name there of the same key clashes
   * too, unless the tree spells it as well. No link is followed past `path`, in either tree. All is judged before
   * anything changes, so a refusal changes nothing; files' bytes are shared with `tree`, not copied.
   */
  mount(
    tree: Vfs,
    path?: string,
    options?: { clash?: Clash | ((path: string, there: string[]) => Clash); fold?: (name: string) => string }
  ): void;
  /**
   * Each set of two or more names in one directory, at or under what `path` leads to, that `fold` takes to one key,
   * as a filesystem that ignores case takes them for one name
   *
   * Directories in walk order, links named but not crossed. `path` is resolved when this is called.
   */
  collisions(fold: (name: string) => string, path?: string): Generator<Collision, void, undefined>;
  /**
   * Every entry from what `path` leads to (default: `/`), depth first, siblings in code point order, links named but
   * not crossed
   *
   * `path` is resolved when this is called, so a wrong one throws here rather than on the first step.
   */
  walk(path?: string): Generator<WalkEntry, void, undefined>;
  /**
   * The same tree as tar entries, an inode's second name a hard link to its first
   *
   * Names are relative to `path`, `.` for it (a file's own name if it is one); `path` is resolved when this is
   * called.
   */
  entries(path?: string): Generator<Entry, void, undefined>;
}

/**
 * A filesystem error, by its POSIX `code`
 *
 * `message` is the line a shell prints, any control, line separator or bidirectional control in the path escaped;
 * `path` is as given.
 */
export class VfsError extends Error {
  constructor(code: string, path: string);
  code: string;
  path: string;
}

/** A Vfs holding `sources` (default: nothing) */
export function createVfs(sources?: Sources): Vfs;

/** A Vfs holding tar's entries, or entries like them, placed in order */
export function vfsFromEntries(entries: Iterable<EntryInput>): Vfs;
