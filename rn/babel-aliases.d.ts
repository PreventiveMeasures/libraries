/**
 * babel-plugin-module-resolver 5's `alias` option, applied as the plugin applies it but without Babel
 *
 * ```js
 * import { createAliases } from '@preventive/rn/babel-aliases.js'
 * ```
 *
 * @module @preventive/rn/babel-aliases.js
 */

/**
 * babel-plugin-module-resolver's `alias` option
 *
 * A key starting `^` or ending `$` is a regular expression, whose groups a target takes as `\1`, `\2` and
 * on; any other matches itself and what is under it. A target starting `./` or `../` is a path from `cwd`.
 */
export type Aliases = Readonly<Record<string, string>>;

/**
 * What the first alias matching `specifier` rewrites it to in `file`, an absolute path, else null
 *
 * A path comes back relative to `file`, as the plugin writes it. A relative specifier is never rewritten.
 */
export type AliasFor = (file: string, specifier: string) => string | null;

/**
 * The aliases, to apply
 *
 * @throws TypeError where `alias` is not an object of strings, SyntaxError where a key is not a valid
 *   regular expression
 */
export function createAliases(alias: Aliases, cwd: string): AliasFor;
