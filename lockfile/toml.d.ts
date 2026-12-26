/**
 * TOML 1.0, as Cargo, uv, Poetry and Foundry files are written
 *
 * ```js
 * import { isInlineTable, parseToml } from '@preventive/lockfile/toml.js'
 * import { TomlDateTime, TomlError, TomlFloat } from '@preventive/lockfile/toml.js'
 * ```
 *
 * @module @preventive/lockfile/toml.js
 */

/** A table, with a null prototype: `__proto__` and the like are ordinary keys */
export interface TomlTable {
  [key: string]: TomlValue;
}

/**
 * A value: an integer is a number, or a bigint past +/-(2^53 - 1); a float is a `TomlFloat`, so that
 * `1.0` is not the integer `1`
 */
export type TomlValue = string | number | bigint | boolean | TomlFloat | TomlDateTime | TomlValue[] | TomlTable;

/** An offset date-time, kept as written; frozen */
export class TomlDateTime {
  /** Throws a TypeError for what `parseToml` would not read */
  constructor(text: string);
  readonly text: string;
  toString(): string;
  toJSON(): string;
  /** To the millisecond */
  toDate(): Date;
}

/** A float, kept as written; frozen */
export class TomlFloat {
  /** Throws a TypeError for what `parseToml` would not read */
  constructor(text: string);
  readonly text: string;
  /** The double */
  readonly value: number;
  valueOf(): number;
  toString(): string;
  toJSON(): number;
}

/**
 * Read a TOML document
 *
 * Refused: local dates and times, TOML 1.1 (inline tables across lines among it), numbers past 64 bits,
 * a double or 2^20 characters, nesting past 64 levels.
 *
 * @param text - Decoded strictly, a byte order mark kept for this to refuse:
 *   `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`
 * @returns The root table
 * @throws TomlError for what is not read; TypeError for anything but a string
 */
export function parseToml(text: string): TomlTable;

/**
 * Whether `value` is a table `parseToml` read written inline, `{ ... }`
 *
 * Some readers take one apart from a table a header or a dotted key makes: toml_edit gives it as a value.
 */
export function isInlineTable(value: unknown): boolean;

/** What is not read */
export class TomlError extends Error {
  constructor(detail: string, line?: number);
  /** Counting from zero; the message counts from one */
  line: number | undefined;
}
