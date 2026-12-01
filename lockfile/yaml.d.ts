/**
 * The YAML pnpm writes lockfiles in, and GitHub reads workflows in
 *
 * ```js
 * import { parseYaml, parseYamlStream, YamlError } from '@preventive/lockfile/yaml.js'
 * ```
 *
 * @module @preventive/lockfile/yaml.js
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | YamlMapping;

/** A mapping, with a null prototype: `__proto__` and the like are ordinary keys */
export interface YamlMapping {
  [key: string]: YamlValue;
}

export interface YamlOptions {
  /**
   * Also read what GitHub reads in a workflow or an action's metadata (default: false)
   *
   * Empty values as null, `>` folded and multi-line scalars, flow collections over lines, anchors and
   * aliases in block context (an alias is the very value its anchor names; one inside that value, the same
   * anchor named again there, and a document they would expand past 2^20 nodes or 128 levels are refused),
   * and tabs in a block scalar's text. Scalars are typed as without it, and tags, merge keys, directives and
   * end markers are still refused.
   */
  workflow?: boolean;
  /**
   * Filled in for each block mapping and sequence read: a Map of each key, or an array of each entry, to
   * the line it is on, counting from zero
   */
  lines?: WeakMap<YamlMapping | YamlValue[], Map<string, number> | number[]>;
}

/**
 * Read one YAML document
 *
 * @throws YamlError for anything else pnpm does not write, a lone scalar, or nesting past 64 levels;
 *   TypeError for anything but a string or an option it does not know
 */
export function parseYaml(text: string, options?: YamlOptions): YamlMapping | YamlValue[];

/**
 * Read every document, each after `---`, as `parseYaml` reads one
 *
 * @throws YamlError or TypeError as `parseYaml`
 */
export function parseYamlStream(text: string, options?: YamlOptions): (YamlMapping | YamlValue[])[];

/** What is not read */
export class YamlError extends Error {
  constructor(detail: string, line?: number);
  /** Counting from zero; the message counts from one */
  line: number | undefined;
}
