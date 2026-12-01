/**
 * POSIX paths as `node:path.posix` reads them, with no working directory: `resolve()` starts from `/`
 *
 * ```js
 * import { join, normalize, resolve } from '@preventive/vfs/path.js'
 * ```
 *
 * The same names and answers as node's, but for `basename()` with a suffix, which answers the name less the suffix
 * where node slips on a path of only slashes or with a trailing slash. All of it is lexical: nothing here consults a
 * filesystem, and a Vfs walks the spelling it is given rather than a folded one.
 *
 * @module @preventive/vfs/path.js
 */

/** The separator */
export const sep: '/';

/** Whether `path` starts with `/` */
export function isAbsolute(path: string): boolean;

/** The non-empty components of a spelling, `.` and `..` kept */
export function segments(path: string): string[];

/** `.` and `..` folded and runs of slashes made one, a trailing slash kept; `.` for nothing */
export function normalize(path: string): string;

/** The paths joined and normalized, empty ones left out; `.` for none */
export function join(...paths: string[]): string;

/** The absolute path, from the last absolute one given, else from `/` */
export function resolve(...paths: string[]): string;

/** The path from `from` to `to`, each resolved */
export function relative(from: string, to: string): string;

/** The path less its last name: `.` or `/` where nothing is left */
export function dirname(path: string): string;

/** The last name, less `suffix` where it ends in it */
export function basename(path: string, suffix?: string): string;

/** The last name's extension, from its last `.` but a leading one, else `''` */
export function extname(path: string): string;

/** Code point order, which is UTF-8 byte order: a sort key for names */
export function compareNames(a: string, b: string): number;
