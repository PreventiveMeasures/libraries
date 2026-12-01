/**
 * foundry.lock, as forge writes it, and the .gitmodules beside it
 *
 * ```js
 * import { LockfileError, parseFoundryLockfile, parseGitmodules } from '@preventive/lockfile/foundry.js'
 * ```
 *
 * Every Record has a null prototype, and is in its source's order.
 *
 * @module @preventive/lockfile/foundry.js
 */

export interface GitmodulesOptions {
  /**
   * Whether each submodule must have a url, of a host (default: true)
   *
   * False takes a url as written, a path or one relative to the superproject's remote among them, and a
   * submodule without one. A url git or ssh would read as an option, or that names a remote helper, is
   * refused all the same.
   */
  checkUrls?: boolean;
}

/** `directory` and `checkUrls` need `gitmodules` */
export interface FoundryOptions extends GitmodulesOptions {
  /**
   * The text of the repository's .gitmodules: each dependency must be a submodule there, and takes its
   * url. A submodule the lockfile does not record is let be.
   */
  gitmodules?: string;
  /** The lockfile's directory, from the root of the repository (default: `.`) */
  directory?: string;
}

export interface Gitmodule {
  /** From the root of the repository */
  path: string;
  /**
   * An http(s), ssh or git URL, or `user@host:path`; with `checkUrls` false, as written, or undefined where
   * there is none
   */
  url: string | undefined;
  /** What `git submodule update --remote` follows: a branch, or `.` for the superproject's own */
  branch: string | undefined;
}

export interface FoundryDependency {
  /** Pinned to a tag, to a branch, which `forge update` moves along, or to a commit alone */
  type: 'tag' | 'branch' | 'rev';
  /** The tag's or branch's; undefined for a rev */
  name: string | undefined;
  /** The full commit hash */
  rev: string;
  /** As .gitmodules has it; undefined without `gitmodules`, or where it has none with `checkUrls` false */
  url: string | undefined;
}

export interface FoundryLockfile {
  /**
   * By path from the lockfile's directory, as `git submodule status` there gives it: `lib/forge-std`, or
   * `../../lib/x` outside the project
   */
  dependencies: Record<string, FoundryDependency>;
}

/**
 * Read a foundry.lock
 *
 * Refuses what forge would not write, would read otherwise than other readers, or would not check out
 * as the lockfile says, a short commit hash among it.
 *
 * @throws LockfileError; TypeError for bad arguments
 */
export function parseFoundryLockfile(text: string, options?: FoundryOptions): FoundryLockfile;

/**
 * Read a .gitmodules
 *
 * Refuses what git does not read, reads otherwise from one version or command to another, or passes over
 * with a warning, and a path out of the repository.
 *
 * @returns The submodules, by name
 * @throws LockfileError; TypeError for bad arguments
 */
export function parseGitmodules(text: string, options?: GitmodulesOptions): Record<string, Gitmodule>;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the result, `["lib/forge-std"].tag.rev`, or into `gitmodules` by submodule name, which the
   * message leads with; undefined for a syntax error, whose message has the line
   */
  where: string | undefined;
}
