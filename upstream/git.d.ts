/**
 * The git checkout a directory is in, read without running git
 *
 * ```js
 * import { findGitCheckout } from '@preventive/upstream/git.js'
 * ```
 *
 * @module @preventive/upstream/git.js
 */

/** A checkout in the shape `getRepo()` (package.js) answers in, and HEAD's commit; a field is absent where unread */
export interface GitCheckout {
  /** `owner/name`, where the origin remote is on GitHub; never the remote's URL, which can carry a token */
  github?: string;
  /** Where the directory sits in its checkout, `/`-separated; `''` at the root */
  directory?: string;
  /** `https://github.com/<github>`, whenever there is a `github` */
  url?: string;
  /** HEAD's commit sha */
  commit?: string;
}

/**
 * The checkout at or above `dir`, found by its closest `.git` (a directory, or a `gitdir:` file)
 *
 * Empty where there is none.
 */
export function findGitCheckout(dir: string): Promise<GitCheckout>;
