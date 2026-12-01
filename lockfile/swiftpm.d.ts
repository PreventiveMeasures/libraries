/**
 * Package.resolved, as SwiftPM 5.0 to 6.4 write it, and Xcode with it
 *
 * ```js
 * import { LockfileError, parsePackageResolved } from '@preventive/lockfile/swiftpm.js'
 * ```
 *
 * @module @preventive/lockfile/swiftpm.js
 */

export interface PackageResolvedOptions {
  /**
   * The root package's manifest SwiftPM read, Package.swift or the Package@swift-<version>.swift it picks,
   * as text or bytes: `originHash` must be its sha256. A lockfile of version 1 or 2, which has none, is
   * refused with it, and so is one of an Xcode project or of several root packages, which hash more.
   */
  manifest?: string | Uint8Array;
}

/** A repository at a commit, by a version, a branch or the commit alone */
export interface RepositoryPin {
  /**
   * As SwiftPM finds it from `location`: its last component in lowercase, less `.git`, `swift-log` of
   * `https://github.com/Apple/swift-log.git`
   */
  identity: string;
  kind: 'remoteSourceControl';
  /** The repository, as the manifest gives it, not a mirror's */
  location: string;
  /** Of version 1, the package's name, as its own manifest gives it; undefined of 2 and 3 */
  name: string | undefined;
  originalLocation: undefined;
  /** The version of the tag checked out, `v1.2` as `1.2.0`: SemVer's form, an identifier empty or zero-led too */
  version: string | undefined;
  /** A branch the manifest gives, or a revision it gives short, `0a5bc04`, which SwiftPM keeps as a branch */
  branch: string | undefined;
  /** The commit checked out, in full, in lowercase hex */
  revision: string;
}

/** A registry's package at a version */
export interface RegistryPin {
  /** `scope.name`, in the case the manifest gives it */
  identity: string;
  kind: 'registry';
  /** SwiftPM writes `""`, read as none */
  location: undefined;
  name: undefined;
  /** The repository URL SwiftPM looked the package up from, under `--replace-scm-with-registry` */
  originalLocation: string | undefined;
  version: string;
  branch: undefined;
  revision: undefined;
}

export type Pin = RepositoryPin | RegistryPin;

export interface PackageResolved {
  version: 1 | 2 | 3;
  /**
   * Of version 3, the hex sha256 of the root package's manifest, by which SwiftPM tells the lockfile is of
   * the manifest as it is, else resolves anew; undefined of 1 and 2
   */
  originHash: string | undefined;
  /**
   * Every package resolved, directly or not, by identity, with a null prototype: in the file's order, but
   * for an identity of digits alone, which JavaScript puts first
   */
  pins: Record<string, Pin>;
}

/**
 * Read a Package.resolved, version 1, 2 or 3
 *
 * Refuses a file not laid out as its version's writer lays it out, and what SwiftPM would not write, or
 * would read otherwise: a second pin of one identity in any case, a pin SwiftPM writes where a mirror is
 * configured, and one by a path or a file URL, which reads on the machine that wrote it alone.
 *
 * @throws LockfileError; TypeError for bad arguments (both as rejections)
 */
export function parsePackageResolved(text: string, options?: PackageResolvedOptions): Promise<PackageResolved>;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the lockfile, `pins[2].state.revision`, `object.pins[0].repositoryURL`, which the message
   * leads with; undefined for the file's layout, whose message has the line
   */
  where: string | undefined;
}
