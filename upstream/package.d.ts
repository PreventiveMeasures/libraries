/**
 * A package's GitHub repo, read off its package.json or a registry document of a version
 *
 * ```js
 * import { getRepo } from '@preventive/upstream/package.js'
 * ```
 *
 * @module @preventive/upstream/package.js
 */

/** Where a package's GitHub repo is */
export interface PackageRepoLink {
  /** `owner/name`, by GitHub's own rules */
  github?: string;
  /**
   * Where in the repo the package sits, as a tree path: `/`-separated, decoded, `''` at its root
   *
   * From `repository.directory`, else the `tree/<ref>/` path of `repository` or of `homepage`; absent where none
   * names one in the repo (a `..` names none).
   */
  directory?: string;
  /** `https://github.com/<github>` */
  url?: string;
}

/**
 * The GitHub repo `pkg` names in `repository`, `bugs` or `homepage`, the first that does
 *
 * Empty where none does.
 *
 * @throws Unless `pkg` is an object, and not an array
 */
export function getRepo(pkg: object): PackageRepoLink;
