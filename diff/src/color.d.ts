/**
 * What part each line of a diff plays, for the caller to paint
 *
 * ```js
 * import { diffFormat, diffLineStyles } from '@preventive/diff/color.js'
 * ```
 *
 * Read from markers a real diff emits and ordinary text does not, so a file full of `+` bullets or `---`
 * rules stays plain.
 *
 * @module @preventive/diff/color.js
 */

/** A diff's format */
export type DiffFormat = 'unified' | 'context' | 'normal';

/** A line's part, as node:util's styleText names styles */
export type DiffStyle = 'bold' | 'cyan' | 'green' | 'red' | 'yellow' | 'gray';

/**
 * The format of the diff a text holds, quoted or not
 *
 * @returns The format, or null for text that holds no diff
 */
export function diffFormat(text: string): DiffFormat | null;

/**
 * Each line's style
 *
 * @returns One entry per line of `text.split('\n')`, null where a line takes none; null for text that holds no diff
 */
export function diffLineStyles(text: string): (DiffStyle | null)[] | null;
