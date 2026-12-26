/**
 * Strict in-memory zip, as Info-ZIP lays it out, deflated by the platform's `CompressionStream`
 *
 * ```js
 * import { unzip, unzipStream, zip } from '@preventive/archive/zip.js'
 * ```
 *
 * Unsafe names and symlinks are refused with an `ArchiveError`, as in `@preventive/archive/tar.js`.
 * No zip64: an archive holds at most 65534 entries and stays under 4 GiB.
 *
 * @module @preventive/archive/zip.js
 */

export { ArchiveError } from './src/error.js';

/** An entry's type; a `'symlink'` is stored as Info-ZIP stores one */
export type EntryType = 'file' | 'directory' | 'symlink';

/** An entry to write; an `Entry` read is one, its other fields ignored */
export interface EntryInput {
  /** Cleaned as `Entry.name`, so `./a` and `dir/` are taken; only a directory may end in a slash or be `.` */
  name: string;
  /** Default: `'file'` */
  type?: EntryType;
  data?: Uint8Array;
  /** Default: 0o644, or 0o755 for a directory and 0o777 for a symlink */
  mode?: number;
  /** Whole seconds since the epoch, from 1980-01-01 (the default) to 2038-01-19 */
  mtime?: number;
  /** A symlink's target */
  linkname?: string;
}

/** What writing and reading both take */
export interface SymlinkOptions {
  /** How many levels above the root a symlink target may climb, as in `tar.js` (default: 0) */
  symlinksAbove?: number;
}

/** Options for `zip()` */
export interface ZipOptions extends SymlinkOptions {
  /** `'deflate'` deflates a file where that makes it smaller, as Info-ZIP does (default); `'store'` never does */
  method?: 'deflate' | 'store';
}

/** Options for `unzip()` and `unzipStream()` */
export interface UnzipOptions extends SymlinkOptions {
  /**
   * Most bytes the entries may come to together, uncompressed (default: no limit)
   *
   * Checked before anything is inflated; past it, rejects with `limited` set.
   */
  limit?: number;
  /**
   * Whether a symlink's target may pass through other symlinks, as a macOS framework's do (default: false)
   *
   * Each chain is followed once every entry is read, and held to the same rules. `unzipStream()` refuses this.
   */
  symlinkChains?: boolean;
  /**
   * Take a name that starts with a slash, as in `/a`, as the one after it, as Info-ZIP's `unzip` extracts it with a
   * warning (default: refused)
   *
   * One slash alone: `//a`, which some read as a Windows share, is refused. `storedName` keeps it.
   */
  leadingSlash?: boolean;
}

/** An extra field of an entry's central directory record */
export interface ExtraField {
  id: number;
  data: Uint8Array;
}

/** An entry read: the fields of `EntryInput`, then what the central directory stored */
export interface Entry {
  /**
   * Relative path with `.` segments, a leading slash with `leadingSlash`, and a trailing one dropped, or `.` for the
   * root directory
   */
  name: string;
  type: EntryType;
  /** Permission bits, or the default where the maker recorded none */
  mode: number;
  /**
   * Whole seconds since the epoch: exact from an extended timestamp, else DOS time read as UTC, or
   * 1980-01-01 where the maker recorded none
   */
  mtime: number;
  /** A symlink's target, as stored, else `''` */
  linkname: string;
  /** A file's contents, else empty; a view of the archive where stored and given as a `Uint8Array` */
  data: Uint8Array;
  /** `name` before cleaning */
  storedName: string;
  /** The maker's system: 3 for Unix, the only one whose `mode` is read */
  system: number;
  /** The version needed to extract */
  version: number;
  /** The general purpose bits */
  flags: number;
  internalAttributes: number;
  /** The external attributes */
  attributes: number;
  /** In stored order */
  extra: ExtraField[];
}

/**
 * Write a zip archive
 */
export function zip(entries: Iterable<EntryInput>, options?: ZipOptions): Promise<Uint8Array>;

/**
 * Read a zip archive
 *
 * Takes unencrypted stored or deflated entries alone, and refuses an archive whose headers, sizes or CRCs
 * disagree, with bytes outside its entries, or with a second end record in its comment.
 *
 * @returns The entries, in central directory order
 */
export function unzip(bytes: Uint8Array, options?: UnzipOptions): Promise<Entry[]>;

/**
 * `unzip()` an entry at a time, from bytes or a `Blob` read a range at a time
 *
 * From a `Blob`, such as a `File`, no more is held than the central directory and the entry at hand. The
 * layout is checked before the first entry, each entry's data as it is reached. A name may not repeat,
 * even as the same entry.
 */
export function unzipStream(archive: Uint8Array | Blob, options?: UnzipOptions): AsyncGenerator<Entry, void, undefined>;
