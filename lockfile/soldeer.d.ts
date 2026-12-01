/**
 * soldeer.lock, as Soldeer 0.4 to 0.12 write it
 *
 * ```js
 * import { LockfileError, parseSoldeerLockfile, TomlError } from '@preventive/lockfile/soldeer.js'
 * ```
 *
 * @module @preventive/lockfile/soldeer.js
 */

export { TomlError } from './toml.js';

export interface SoldeerOptions {
  /**
   * soldeer.toml, or foundry.toml where Soldeer reads that, as `parseToml` gives it
   *
   * Each of its `dependencies` then needs an entry Soldeer 0.12 would install it from, and each entry a
   * dependency. An inline `dependencies`, from which Soldeer reads none, `recursive_deps`, and a
   * `[soldeer]` setting Soldeer 0.12 does not have are refused.
   */
  config?: object;
}

/**
 * An entry: `version` is the registry's, as resolved, or the config's as written for a git repository or a
 * URL it names; `checksum` is the hex sha256 of the zip, and `integrity` of the files it extracts to
 */
export type SoldeerDependency =
  /** From the registry, or the config's URL: Soldeer 0.11 and older fetch `url`, 0.12 asks the registry again */
  | { type: 'http'; name: string; version: string; url: string; checksum: string; integrity: string }
  /** A repository at a full commit */
  | { type: 'git'; name: string; version: string; git: string; rev: string }
  /** From the registry, privately, at a URL it gives at each install */
  | { type: 'private'; name: string; version: string; checksum: string; integrity: string };

export interface SoldeerLockfile {
  /** 1 for a lockfile of Soldeer 0.11 and older, whose integrity hashes 0.12 recomputes as it installs */
  lockfileVersion: 1 | 2;
  /**
   * By name, with a null prototype, which lists a name like `9` first; Soldeer installs each in
   * `dependencies/<name>-<version>`, sanitized
   */
  dependencies: Record<string, SoldeerDependency>;
}

/**
 * Read a soldeer.lock
 *
 * Refuses a lockfile not laid out as Soldeer lays it out, and what Soldeer would not write, or would
 * install otherwise than the lockfile says.
 *
 * @throws TomlError for what is not TOML; LockfileError; TypeError for bad arguments
 */
export function parseSoldeerLockfile(text: string, options?: SoldeerOptions): SoldeerLockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the result, `dependencies["forge-std"].checksum`, or into `config`, which the message leads
   * with; undefined for the file's layout, whose message has the line
   */
  where: string | undefined;
}
