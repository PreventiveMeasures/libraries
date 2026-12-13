/**
 * Git-compatible file tree diffs
 *
 * ```js
 * import { compareTrees, formatPatch } from '@preventive/compare'
 * ```
 *
 * Reads no disk: a tree is its entries, as tar holds them.
 *
 * @module @preventive/compare
 */

import type { Block } from '@preventive/diff';

/**
 * An entry of a tree, in the shape tar has it: what `@preventive/archive`'s `unpack` returns and `Vfs.entries`
 * yields, as they are
 *
 * A directory adds nothing, as git keeps none, and is implied where not given. A fifo or a device is refused, as is
 * a name, link target or text that is not well-formed Unicode: git could hold none of them.
 */
export interface TreeEntry {
  /**
   * A relative path with no empty, `.` or `..` segment, or `.` for the root directory; under `paths: 'keys'`, any
   * non-empty name
   */
  name: string;
  /** Default: `'file'`; a `'contiguous-file'` is a file */
  type?:
    | 'file'
    | 'contiguous-file'
    | 'directory'
    | 'symlink'
    | 'hardlink'
    | 'fifo'
    | 'character-device'
    | 'block-device';
  /** Default: 0o644; checked on any entry, compared on a file's alone, as git keeps no other's */
  mode?: number;
  /** A symlink's target, or a hard link's: the name of an entry in the same tree */
  linkname?: string;
  /** A file's content; text stands for its UTF-8 */
  data?: string | Uint8Array;
}

/**
 * How a change's lines are found, as diff's options
 *
 * A file changed in nothing `whitespace` and `ignoreCase` ignore has no blocks. Ignoring never shows more lines than
 * minding, and where it shows no fewer, its blocks are those minding: it does nothing there.
 */
export interface LineOptions {
  /**
   * diff's --horizon-lines: how far a run of lines free to move may go into the lines both files share at either end
   * (default: no limit, as git has it)
   *
   * 0 matches `diff -U0` and the normal format, the context `diff -u`.
   */
  horizon?: number;
  /** -w as `'all'`, -b as `'change'`, -Z as `'trailing'` (default: `'none'`) */
  whitespace?: 'none' | 'all' | 'change' | 'trailing';
  /** -i (default: false) */
  ignoreCase?: boolean;
  /**
   * Search for the shortest change set (diff's --minimal) where its cost allows (default: false, as git, whose search
   * stops early and may change more lines)
   */
  shortest?: boolean;
}

export interface CompareOptions extends LineOptions {
  /**
   * `'keys'` takes names as keys, as a source map spells them (`webpack://app/a.js`, `../a.js`), not as paths of a
   * tree that must hold together (default: `'tree'`)
   */
  paths?: 'tree' | 'keys';
  /**
   * git's -M: the least similarity, a percentage above 0, at which a deleted file and an added one are one file
   * renamed (default: true, git's 50)
   *
   * False finds none; 100 only unchanged content, but for the pairs `renamesByPath` takes.
   */
  renames?: boolean | number;
  /**
   * Also take a deleted file and an added one for a rename however little alike where their paths say so
   * (default: true; false is git's own -M)
   *
   * They differ only by `lib` for `src` or a TypeScript extension for its JavaScript one; or they share a name but
   * for its extension, that extension's family (scripts, styles) and their directories but for one, each the other's
   * only such partner. And bundle chunks whose content hash changed (`index-CyWAfh-p.js`, `index-hRvO4yU2.js`) are
   * paired before git scores every pair left. Such a pair gives way to a rival scoring at least halfway from its score
   * to 100%.
   */
  renamesByPath?: boolean;
  /**
   * Also pair scripts and style sheets left unpaired whose texts are alike but for what a formatter respells (blanks,
   * semicolons, parentheses, quotes): a file renamed as a build rewrote it (default: false). Such a pair needs a tenth
   * of the way from the rename threshold to 100% (55%), or git's stricter score (75%) where the larger text, so
   * respelled, is under 2 KiB, about 80 lines, too few to tell by.
   */
  renamesByForm?: boolean;
  /**
   * Also take the old side of a file rewritten in place for a deleted file, its content free to have moved: paired,
   * it is renamed there and its new side added at its path; else it stays changed (default: false)
   *
   * A file is rewritten where its old side lost 60% of its bytes, as git's -B tells one it breaks and keeps broken,
   * no pair under 400 bytes; or where its type changed. git -B -M would have it copied there and rewritten. Its path,
   * still taken, pairs it by no rename by path: only content does.
   */
  renamesFromRewrites?: boolean;
  /**
   * Also take an added file left unpaired for a copy of the deleted or changed file holding the most of it, at least
   * git's stricter score of its bytes (75%) and 400 of them, as git counts what a file copied: its diff removes the rest
   * of that file (default: false)
   *
   * A file a part of which another keeps is so copied, and each part of a file split in two. One deleted, or rewritten
   * (`renamesFromRewrites`), whose content no rename took is renamed to its copy it scores best with, its other copies
   * copied, as git -C has them. An unchanged file is copied from by none, as git without --find-copies-harder.
   */
  copies?: boolean;
  /** Pairs renames only where it gives both paths the same group, such as a package's */
  renameGroup?: (path: string) => unknown;
  /**
   * git's diff.renameLimit: where more deleted files times added files are left to score, in a group, than its
   * square, the rest are not looked for (default: 1000; Infinity for no limit)
   */
  renameLimit?: number;
  /** False gives statuses alone, their lines found by `formatPatch` where wanted (default: true) */
  lines?: boolean;
}

/**
 * A file or a link as its tree holds it: what git keeps of one
 *
 * A hard link is a copy of what it names. `data` is the entry's own, not a copy; text and its UTF-8 bytes are the same
 * content.
 */
export type TreeFile =
  | { path: string; type: 'file'; mode: number; data: string | Uint8Array }
  | { path: string; type: 'symlink'; target: string };

/** git's statuses, A, D, M, R, C and T */
export type Status = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'type-changed';

/**
 * One path that differs, and what became of it
 */
export interface FileStatus {
  status: Status;
  /**
   * Null for an added file; a rename's or a copy's under its old path, which `renamesFromRewrites` may have added
   * again, and a copy's still changed or there, or renamed to another
   */
  old: TreeFile | null;
  /** Null for a deleted file */
  new: TreeFile | null;
  /**
   * A rename's or a copy's, as git's similarity index: the percentage of the larger file the bytes they share make,
   * 100 where the content is unchanged; else null
   */
  similarity: number | null;
  /**
   * Set where the change is to types alone: every side a declaration file (`.d.ts`, `.d.mts`, `.d.cts`, `.d.css.ts`)
   * of one mode that `proveTypeOnly` proves, both leaving the same `runtime`, a side not there an empty one (an added
   * file a bare `export {}` too)
   *
   * Not set on a rename between module formats (`.d.mts`, `.d.cts` or neither) where the old side `loads`; nor off
   * Node, nor without oxc-parser.
   */
  typeOnly?: true;
}

/**
 * A status with what happened to the content: a file's data, a link's target, a side not there empty
 */
export interface FileChange extends FileStatus {
  /** Whether either side is not text, UTF-8 with no NUL; then there are no blocks and no counts */
  binary: boolean;
  /** `@preventive/diff`'s change set from the old side to the new */
  blocks: Block[];
  /** Lines, as --numstat counts them */
  insertions: number | null;
  /** Lines, as --numstat counts them */
  deletions: number | null;
}

/**
 * The directory one tree's files sit under in the other
 *
 * `base: ''` and `other: 'src/'` where the old tree's `a.js` is the new one's `src/a.js`; the other way round,
 * `base: 'src/'` and `other: ''`.
 */
export interface Root {
  base: string;
  other: string;
}

/** The root between two trees, and the old tree's paths as the new one lays them out */
export interface Layout {
  /** Null for none */
  root: Root | null;
  /**
   * Each old path: through the root where the new tree has it there, else as it is where it has that, else through
   * the root clear of every path taken, a `../` further out
   */
  paths: Map<string, string>;
}

/**
 * Why a text is not proven to hold types alone
 *
 * - `'unsupported'`: no proof here: off Node, a Node without type stripping, no oxc-parser, or a stripping that once
 *   failed in a way that may leave it unsound
 * - `'unparsed'`: its bytes are not UTF-8, Node's stripping or oxc finds an error in it (`export const x: number`, as
 *   a `.ts` reads it), or it nests too deep for either
 * - `'code'`: a statement is neither erased nor one `runtime` holds: `const x = 1`, `export { type A }`,
 *   `export as namespace N`, an import binding nothing
 * - `'disagree'`: Node's stripping, or a reading of what it leaves, does not find what oxc does
 */
export type TypeOnlyReason = 'unsupported' | 'unparsed' | 'code' | 'disagree';

/**
 * Every path the trees do not have the same, in git's order: by path in code point order, a rename or a copy at its new one
 *
 * A file is the same when its content and its mode are, a link when its target is.
 *
 * @param a - The old tree
 * @param b - The new tree
 * @returns Each path's status, and unless `lines` is false, what became of its content
 * @throws CompareError at an entry its tree cannot hold, naming the path and the tree
 */
export function compareTrees(
  a: Iterable<TreeEntry>,
  b: Iterable<TreeEntry>,
  options: CompareOptions & { lines: false }
): FileStatus[];
export function compareTrees(
  a: Iterable<TreeEntry>,
  b: Iterable<TreeEntry>,
  options?: CompareOptions & { lines?: true }
): FileChange[];
export function compareTrees(
  a: Iterable<TreeEntry>,
  b: Iterable<TreeEntry>,
  options?: CompareOptions
): FileStatus[] | FileChange[];

/**
 * The changes as `git diff` writes them, without its `index` lines
 *
 * A file's mode is written in full, where git would only have 644 or 755. A change's hunks are its own blocks, found
 * here where it has none.
 *
 * @param options - Line options, and `context`: lines of it around each change (default: 3)
 * @throws DiffError, `@preventive/diff`'s, where a change's blocks do not carry its old content to its new under the
 *   line options given
 */
export function formatPatch(
  changes: Iterable<FileStatus | FileChange>,
  options?: LineOptions & { context?: number }
): string;

/**
 * The blocks two texts' lines change in as a view shows them, each `a[a0..a1)` replaced by `b[b0..b1)`
 *
 * @param options - Line options; `shortest` unless given false
 */
export function lineBlocks(
  before: string,
  after: string,
  options?: LineOptions
): Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[];

/**
 * The ranges `[from, to)` that changed within a removed line and the added line it pairs with, word by word
 *
 * A word is a run of letters, digits, `_` and `$`, a run of whitespace, or any other character. Every character that
 * changed is in a range, and two ranges split by whitespace alone are one.
 *
 * @returns Each line's ranges, none where the lines are the same; null, no word view, where over 60% of each line
 *   changed, or past 2000 characters or 800 words
 */
export function wordRanges(left: string, right: string): { a: [number, number][]; b: [number, number][] } | null;

/**
 * A change's removed lines paired with its added lines, in order
 *
 * Two lines pair only where `wordRanges` gives them ranges: the most such pairs, and of those the most alike. Where
 * weighing every pair takes too long, each removed line in turn takes the most alike of the next six added lines.
 *
 * @returns `[i, j]` indices into the two lists; none where either holds more than 200 lines
 */
export function pairLines(olds: readonly string[], news: readonly string[]): [number, number][];

/**
 * Whether diff -w, as `blocks` were found with it, keeps as unchanged a line whose blanks changed and mix more than
 * one kind, as spaces turned to tabs
 *
 * True too where `blocks` don't carry `before` to `after` under -w, as such blocks may hide anything.
 */
export function hidesMixedWhitespace(
  before: string,
  after: string,
  blocks: readonly Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[]
): boolean;

/**
 * A rename as `git diff --stat` writes one, in parts for a view to color
 *
 * @param options - `extension`: unless false, a change of extension alone is narrowed to the extension
 * @returns The directories both share (`head`), what changed (`from`, `to`), and the rest (`tail`)
 */
export function renameParts(
  from: string,
  to: string,
  options?: { extension?: boolean }
): { head: string; from: string; to: string; tail: string };

/**
 * The root between two trees, if any, and each old path as the new tree lays it out
 *
 * A root is taken where it pairs more files than none, and at least half the files of the side without the directory;
 * a tie either way is none.
 */
export function treeLayout(basePaths: Iterable<string>, otherPaths: Iterable<string>): Layout;

/**
 * An old module's directory as the layout places it
 *
 * Where the layout placed one of its `files` (paths within it); else moved with the root, one outside it a `../`
 * further out for each level of the root, and `.` as it is.
 */
export function layoutDir(layout: Layout, dir: string, files: Iterable<string>): string;

/**
 * Both trees' package directories by path, as the new tree lays out its files: the old ones moved with the root, the
 * new ones kept
 *
 * @returns Null where both are
 */
export function layoutPackageDirs(
  baseDirs: Map<string, string> | null,
  otherDirs: Map<string, string> | null,
  layout: Layout
): Map<string, string> | null;

/**
 * A view's directory `prefix` with where the root puts it on each side (`./dir/`, `./src/dir/`)
 *
 * @returns `from` and `to` null where there is no root; a prefix the root doesn't lead is dropped
 */
export function rootLabel(
  root: Root | null,
  prefix: string
): { prefix: string; from: string | null; to: string | null };

/**
 * Whether a TypeScript text holds types alone, but for a `runtime` a change must leave as it is
 *
 * Two sides that prove and leave the same `runtime` differ in erased types and ordinary comments alone: Node, which
 * runs a `.d.ts` as the `.ts` it is named, its types stripped, runs them alike. `runtime` is what stripping leaves to
 * run (a module load, a bare `export {}`, `export default` of an identifier), the hashbang, directive and pragma
 * comments, and every enum, whose members are values: in source order, each kept to the character but for a comment
 * or an inline `type` specifier within, a single blank.
 *
 * Off Node, or without oxc-parser, nothing is proven. Node warns once that `stripTypeScriptTypes` is experimental.
 *
 * @param text - The file as Node reads it: its bytes, refused unless UTF-8, or a string strictly decoded from them
 * @returns The proof, `loads` saying whether any of `runtime` runs otherwise as an ES module than as CommonJS; or why
 *   not, `at` where in `text` what is found begins, where it has a place
 * @throws TypeError where `text` is neither bytes nor a well-formed string
 */
export function proveTypeOnly(
  text: string | Uint8Array
): { proven: true; runtime: string; loads: boolean } | { proven: false; reason: TypeOnlyReason; at: number | null };

/** Thrown at a tree that does not hold together */
export class CompareError extends Error {
  constructor(detail: string, path?: string, tree?: 'old' | 'new');
  /** The name at fault, as its entry spelled it */
  path: string | undefined;
  /** Which tree holds it */
  tree: 'old' | 'new' | undefined;
}
