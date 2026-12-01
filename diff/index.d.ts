/**
 * Line diffs as GNU diff prints them, and diffs read back
 *
 * ```js
 * import { applyChangeSet, changeSet, diff, formatChangeSet, parseDiff } from '@preventive/diff'
 * ```
 *
 * Whatever is printed is read back and checked against the change set before it is returned.
 *
 * @module @preventive/diff
 */

/** When two lines are the same line */
export interface CompareOptions {
  /** -i, for ASCII letters (default: false) */
  ignoreCase?: boolean;
  /** -w as `'all'`, -b as `'change'`, -Z as `'trailing'` (default: `'none'`) */
  whitespace?: 'none' | 'all' | 'change' | 'trailing';
}

/** How the change set is searched for */
export interface SearchOptions extends CompareOptions {
  /** --minimal: a shortest change set, however long the search takes (default: false) */
  minimal?: boolean;
  /** Set aside lines that match nothing before the search, as diff does (default: true) */
  discard?: boolean;
  /** Place a run that could sit in more than one place where diff does (default: true) */
  slide?: boolean;
  /** --horizon-lines: how far into the lines both files share at either end a run may move */
  horizon?: number;
}

/** How a change set is printed */
export interface FormatOptions {
  /** Default: `'unified'` */
  format?: 'unified' | 'context' | 'normal';
  /** Lines of context (default: 3) */
  context?: number;
  /** -p: what follows a hunk's ranges, given the index of its first line in the first file (default: nothing) */
  label?: ((index: number) => string | null) | null;
}

/** Options for `diff()` */
export interface DiffOptions extends SearchOptions, Omit<FormatOptions, 'format'> {
  /** `'brief'` is -q: `'Files differ\n'` or `''`, with no search (default: `'unified'`) */
  format?: FormatOptions['format'] | 'brief';
}

/**
 * A block of a change set: `a[a0..a1)` replaced by `b[b0..b1)`, counting lines from zero
 *
 * Either side may be empty but not both, and a change set's blocks are disjoint and in order.
 */
export interface Block {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
  /** The lines removed, terminators included */
  remove: string[];
  /** The lines inserted, terminators included */
  insert: string[];
}

/** A line of a hunk: kept, removed or added */
export interface HunkLine {
  tag: ' ' | '-' | '+';
  text: string;
}

/** A hunk as the diff writes it */
export interface Hunk {
  /** Counting from zero */
  oldStart: number;
  /** Counting from zero */
  newStart: number;
  /** What its header carries after the ranges, such as the function -p names */
  label: string | null;
  /** In the order a unified diff lists them, whatever the format */
  lines: HunkLine[];
}

/** One file's worth of a diff */
export interface ParsedFile {
  /** The name its header gave, or null */
  old: string | null;
  /** The name its header gave, or null */
  new: string | null;
  format: 'unified' | 'context' | 'normal';
  hunks: Hunk[];
  /** The change set the hunks describe */
  blocks: Block[];
}

/**
 * The diff of two files, empty where they compare the same
 *
 * The two header lines naming the files are the caller's to write in front. `horizon` counts as at least
 * `context`, but for the normal format.
 */
export function diff(a: string, b: string, options?: DiffOptions): string;

/**
 * The change set `diff` prints, unprinted
 *
 * Its runs sit where `diff` puts them with three lines of context; `horizon` is the context to match
 * instead (0 for the normal format), or `Infinity` to let a run go as far as it can, as git does. With no
 * comparison option, `applyChangeSet(a, changeSet(a, b))` is `b`.
 */
export function changeSet(a: string, b: string, options?: SearchOptions): Block[];

/**
 * A change set printed as `diff` prints its own: `formatChangeSet(a, b, changeSet(a, b))` is `diff(a, b)`
 *
 * Only a block's ranges are read.
 *
 * @throws DiffError where the blocks do not turn `a` into `b` under the comparison given
 */
export function formatChangeSet(
  a: string,
  b: string,
  blocks: Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[],
  options?: FormatOptions & CompareOptions
): string;

/**
 * Read a diff in any of the three formats, at any width, passing over text outside its hunks
 *
 * @throws PatchError at a hunk that cannot be read
 */
export function parseDiff(text: string): ParsedFile[];

/**
 * Carry out a change set over the file it was computed against, at exactly its line numbers
 *
 * Each block's `a0`, `a1` and `insert` are read; `remove` is not checked.
 *
 * @param blocks - A change set from `changeSet()` or `parseDiff()`
 * @returns The second file
 * @throws DiffError where a block is out of order or out of range
 */
export function applyChangeSet(text: string, blocks: Block[]): string;

/** Thrown where a change set does not fit, or rebuild, the files it is given */
export class DiffError extends Error {
  constructor(detail: string);
}

/** Thrown where what was printed does not read back as the change set given */
export class FormatError extends Error {
  constructor(detail: string);
}

/** Thrown at a diff that cannot be read */
export class PatchError extends Error {
  constructor(detail: string, line?: number);
  /** Where, counting lines from zero */
  line: number | undefined;
}
