/**
 * Source formatted by oxfmt, used only where checks apart from it find the layout alone changed
 *
 * ```js
 * import { format, layoutBlankLines } from '@preventive/compare/pretty.js'
 * ```
 *
 * Needs the optional peer oxfmt; CSS also needs css-tree, and a script oxc-parser and oxc-minify, as `names.js` does.
 *
 * @module @preventive/compare/pretty.js
 */

/**
 * `text` formatted by oxfmt as a file with `extension`, changing what is written no more than layout needs
 *
 * Keys keep their quotes, names their escapes, a comment its place after an operator; no arrow parentheses are added,
 * and template literals stay. A list broken over lines ends in a comma, an object is laid out by its width alone,
 * `{ x: x }` is written `{ x }`, and an arrow whose block holds a `return` alone (`x => { return y }`) its concise body
 * (`x => y`), but where a comment in that block, outside what it returns, would move. An `if` without `else` holds one
 * expression, `return`, `throw`, `break` or `continue` bare where it fits on a line, else in braces, but where a comment
 * sits beside it. An empty `//` is dropped, with its line where it is alone there. An untyped script's (`js`, `mjs`,
 * `cjs`, `jsx`) `!0` and `!1` are written `true` and `false`, and a one-line template without substitutions, but for a
 * tagged one or a statement, a string, as TypeScript types them otherwise.
 *
 * The copy is checked against `text`, apart from oxfmt: a script's syntax tree as oxc parses it, its comments and its
 * text; a style sheet's tree as css-tree parses it, but for case CSS ignores and zeros that change no number's value or
 * type (`.50` as `0.5`, not `1.0` as `1`); JSON's strings and comments as written.
 *
 * @returns The copy; or `error`: no check for the kind of file (`'unsupported'`, CSS without css-tree), it does not
 *   parse or nests too deep to (`'unformattable'`), or the copy would change more (`'pretty-mismatch'`)
 * @throws Rejects only where the optional peer oxfmt is missing
 */
export function format(
  text: string,
  extension: string
): Promise<{ code: string } | { error: 'unsupported' | 'unformattable' | 'pretty-mismatch' }>;

/**
 * The lines of a copy `format()` made that are blank by its layout alone, numbered from zero as a diff numbers them
 *
 * Blank lines outside a template's text, a string, JSX text or a comment, of which oxfmt keeps one wherever the file had
 * one or more: a viewer may leave them out of what it draws. None where the copy without them would read otherwise, for a
 * kind of file `format()` doesn't take, or for a copy that doesn't parse.
 */
export function layoutBlankLines(code: string, extension: string): Promise<number[]>;
