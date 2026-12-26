/**
 * Minified JavaScript diffed with renamed names set aside
 *
 * ```js
 * import { renamedDiff, renamedDiffs } from '@preventive/compare/names.js'
 * ```
 *
 * Needs the optional peers oxc-parser and oxc-minify: rejects where either is missing.
 *
 * @module @preventive/compare/names.js
 */

import type { Block } from '@preventive/diff';

/**
 * How each text is parsed, by the extension of its file: `mjs` a module, `cjs` CommonJS, any other a module where it
 * says so (`import`, `export`) and a script where not
 */
export interface RenameOptions {
  /** The old text's (default: `'js'`) */
  extension?: string;
  /** The new text's (default: `extension`) */
  otherExtension?: string;
}

export type Whitespace = 'none' | 'all' | 'change' | 'trailing';

/**
 * Why a text keeps its own names
 *
 * - `'unparsed'`: it does not parse or nests too deep to, or oxc's semantic check finds an error in it
 * - `'dynamic'`: it reads a name by its spelling (`eval`, `with`)
 * - `'jsx'`: it holds JSX
 * - `'block-function'`: outside strict code it declares a function in a block, which there sets its function's variable
 *   of that name too
 * - `'unverified'`: the names found would not bind as the old ones did, or a check that should never fail did, as
 *   `warnings` says
 */
export type RenameReason = 'unparsed' | 'dynamic' | 'jsx' | 'block-function' | 'unverified';

/**
 * Why a script's top level was renamed as a module's: a version of the file is a module (`'module'`), or a script's
 * top level declares 16 names or more, every one short (`'minified'`)
 */
export type TopLevelAssumption = 'module' | 'minified';

/**
 * The diff of two minified JavaScript files, with renamed names set aside
 *
 * The old side is given the new side's names wherever a minifier renamed a variable alike throughout: a declared name
 * of three characters at most, kept by no export, import or shorthand property, at a script's top level only as
 * `assumed` says. One the new side uses for another is kept apart (`a_old`). Each name is checked to bind as before,
 * and the old side keeps its lines, each where it was. The diff is diff -U0's, the shortest where that is cheap,
 * checked to take `before` to the new side.
 *
 * @param options - The extensions, and `whitespace`: -w as `'all'`, -b as `'change'`, -Z as `'trailing'`
 *   (default: `'none'`)
 * @returns `before`, the old side renamed, and the `blocks` taking it to the new; `reason`, why no names were given;
 *   `reads`, the properties either text reads names through (`name`, `toString`, `stack`, `callee`, `caller`), sorted,
 *   as code reading its names may act otherwise renamed: none where none is renamed, and `name` only where a function's
 *   or class's is; `assumed`, what a top level renamed was taken as its own on; `marks`, the plain diff's blocks that
 *   differ in renamed names alone; `warnings`, what a check that should never fail found
 */
export function renamedDiff(
  before: string,
  after: string,
  options?: RenameOptions & { whitespace?: Whitespace }
): Promise<{
  before: string;
  blocks: Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[];
  reason: RenameReason | null;
  reads: string[];
  assumed: TopLevelAssumption[];
  marks: Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[];
  warnings: string[];
}>;

/**
 * `renamedDiff` for each of `whitespace`'s settings (default: `['none']`), `diffs` in their order
 *
 * The names are found and given once for all; each setting's `blocks` and `marks` are as `renamedDiff`'s. A setting
 * ignoring blanks never shows more lines than `'none'`, and where it shows no fewer, its blocks are those of `'none'`.
 */
export function renamedDiffs(
  before: string,
  after: string,
  options?: RenameOptions & { whitespace?: Whitespace[] }
): Promise<{
  before: string;
  reason: RenameReason | null;
  reads: string[];
  assumed: TopLevelAssumption[];
  diffs: {
    whitespace: Whitespace;
    blocks: Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[];
    marks: Pick<Block, 'a0' | 'a1' | 'b0' | 'b1'>[];
  }[];
  warnings: string[];
}>;
