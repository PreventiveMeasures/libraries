/**
 * Strict in-memory tar, as GNU tar 1.35 writes it
 *
 * ```js
 * import { pack, packStream, unpack, unpackStream } from '@preventive/archive/tar.js'
 * ```
 *
 * Writing and reading alike refuse, with an `ArchiveError`, anything unsafe to extract: a name that is not
 * a clean relative path or repeats as a different entry, an entry inside a non-directory, a symlink that
 * leads out of the archive, or a hard link to no earlier entry.
 *
 * @module @preventive/archive/tar.js
 */

export { ArchiveError } from './src/error.js';

/** An entry's type; a `'contiguous-file'` counts as a `'file'` */
export type EntryType =
  | 'file'
  | 'directory'
  | 'symlink'
  | 'hardlink'
  | 'fifo'
  | 'character-device'
  | 'block-device'
  | 'contiguous-file';

/**
 * An entry to write; an `Entry` read is one, its other fields ignored
 *
 * `mode` defaults to 0o644 (0o755 for a directory, 0o777 for a symlink), owners to 0 with no names,
 * `mtime` to 0.
 */
export interface EntryInput {
  /** Cleaned as `Entry.name`, so `./a` and `dir/` are taken; only a directory may end in a slash or be `.` */
  name: string;
  /** Default: `'file'` */
  type?: EntryType;
  data?: Uint8Array;
  mode?: number;
  uid?: number;
  gid?: number;
  mtime?: number;
  uname?: string;
  gname?: string;
  /** The target of a symlink or a hard link */
  linkname?: string;
  devmajor?: number;
  devminor?: number;
}

/** What writing and reading both take */
export interface SymlinkOptions {
  /**
   * How many levels above the root a symlink target may climb (default: 0)
   *
   * What a target passes through above the root is not checked: that is for the caller to trust.
   */
  symlinksAbove?: number;
}

/** GNU tar's formats: `'gnu'`, as plain `tar` writes; `'ustar'`, refusing what it cannot hold; `'pax'` */
export type Format = 'gnu' | 'ustar' | 'pax';

/** Options for `pack()` and `packStream()` */
export interface PackOptions extends SymlinkOptions {
  /** Default: `'gnu'` */
  format?: Format;
  /** tar's `-b`: the archive is padded to a multiple of this many 512-byte blocks (default: 20) */
  blocking?: number;
}

/** Options for `unpack()` and `unpackStream()` */
export interface UnpackOptions extends SymlinkOptions {
  /** Most entries to read (default: no limit); past it, throws with `limited` set */
  maxEntries?: number;
  /** Take a global header with no entry after it as nothing, as GNU tar does (default: refused) */
  trailingGlobal?: boolean;
  /**
   * Take an empty segment in a name or a hard link's target, as in `a//b`, as none, as extracting resolves
   * it (default: refused)
   *
   * Two names that differ in nothing else are then one name, held to repeat only as the same entry.
   *
   * Strip leading directories from `storedName`, not `name`: tar's `strip`, as npm and yarn extract a package
   * with, splits the name as stored, so `a//b` is `/b` once `a` is stripped, which some extractors drop, and
   * `a/b//c` is `/c` once two are.
   */
  emptySegments?: boolean;
  /**
   * Whether a symlink's target may pass through other symlinks, as a macOS framework's do (default: false)
   *
   * Each chain is followed once every entry is read, and held to the same rules. `unpackStream()` refuses this.
   */
  symlinkChains?: boolean;
}

/** A pax header of an entry's own, a global one, or GNU's long name or long link */
export interface ExtendedHeader {
  kind: 'pax' | 'global' | 'longname' | 'longlink';
  magic: 'ustar' | 'gnu';
  octal: boolean;
}

/** An entry read: the fields of `EntryInput`, then what the archive stored */
export interface Entry {
  /**
   * Relative path with `.` segments, empty ones with `emptySegments`, and a trailing slash dropped, or `.`
   * for the root directory
   */
  name: string;
  type: EntryType;
  /** Permission bits */
  mode: number;
  uid: number;
  gid: number;
  /** Whole seconds since the epoch */
  mtime: number;
  uname: string;
  gname: string;
  /** A symlink's target as stored, or a hard link's cleaned as `name` is; else `''` */
  linkname: string;
  /** A device's numbers, else 0 */
  devmajor: number;
  devminor: number;
  /** A file's contents, else empty; a view of the input where one chunk held it whole */
  data: Uint8Array;
  /** `name` before cleaning, any ustar prefix joined on */
  storedName: string;
  /** `linkname` before cleaning */
  storedLinkname: string;
  /** The entry's own pax records, in stored order and read-only; a value no field is read from is unchecked */
  pax: ReadonlyMap<string, string>;
  /** The global pax records in effect, read-only; `pax` wins over these */
  globalPax: ReadonlyMap<string, string>;
  /** The extended headers since the previous entry, in stored order; frozen */
  extended: readonly ExtendedHeader[];
  /** `'ustar'` for a ustar or pax header */
  magic: 'ustar' | 'gnu';
  /** The header's type flag, such as `'\0'` or `'0'` for a `'file'` */
  typeflag: string;
  /** The header's mode, file type bits included */
  storedMode: number;
  /** Whether every number in the header is octal digits, rather than blank or base 256 */
  octal: boolean;
}

/**
 * Write a tar archive
 *
 * Byte for byte what GNU tar writes with `--owner=0 --group=0 --numeric-owner` (for pax, with no atime or
 * ctime records), but refusing what tar would cut or substitute.
 */
export function pack(entries: Iterable<EntryInput>, options?: PackOptions): Uint8Array;

/**
 * Read a tar archive
 *
 * Takes the extended headers GNU tar writes; refuses sparse entries.
 *
 * @returns The entries, in archive order
 */
export function unpack(bytes: Uint8Array, options?: UnpackOptions): Entry[];

/**
 * `pack()` a chunk at a time
 *
 * Each entry's `data` is yielded as the same array. A name may not repeat, even as the same entry.
 */
export function packStream(
  entries: Iterable<EntryInput> | AsyncIterable<EntryInput>,
  options?: PackOptions
): AsyncGenerator<Uint8Array, void, undefined>;

/**
 * `unpack()` an entry at a time, each yielded as it is read
 *
 * A name may not repeat, even as the same entry.
 */
export function unpackStream(
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  options?: UnpackOptions
): AsyncGenerator<Entry, void, undefined>;
