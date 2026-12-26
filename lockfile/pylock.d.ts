/**
 * pylock.toml, as PEP 751 lays it out and uv, pip and PDM write it
 *
 * ```js
 * import { LockfileError, parsePylock, TomlError } from '@preventive/lockfile/pylock.js'
 * ```
 *
 * Every Record has a null prototype.
 *
 * @module @preventive/lockfile/pylock.js
 */

import type { TomlTable } from './toml.js';

export { LockfileError } from './pnpm.js';
export { TomlError } from './toml.js';

/**
 * A repository: paths are from the lockfile's directory, `/` between segments, and a subdirectory is within
 * the repository
 */
export interface PylockVcs {
  type: 'git' | 'hg' | 'bzr' | 'svn';
  url: string | undefined;
  path: string | undefined;
  requestedRevision: string | undefined;
  /** A git or hg commit in full */
  commitId: string;
  subdirectory: string | undefined;
}

/** A source tree, by path from the lockfile's directory; one above it, which uv writes `../`, is `..` */
export interface PylockDirectory {
  path: string;
  editable: boolean;
  subdirectory: string | undefined;
}

/** A file, by URL, path, or both */
export interface PylockFile {
  url: string | undefined;
  path: string | undefined;
  size: number | undefined;
  /** RFC 3339, in UTC */
  uploadTime: string | undefined;
  /** By algorithm, the digest in hex */
  hashes: Record<string, string>;
}

export interface PylockArchive extends PylockFile {
  subdirectory: string | undefined;
}

export interface PylockDistribution extends PylockFile {
  /** The file's: as given, or the last segment of its path or URL */
  name: string;
}

export interface PylockPackage {
  /** In normal form */
  name: string;
  /** As written; undefined where the lockfile does not say */
  version: string | undefined;
  /** Installed where it is met; everywhere where undefined */
  marker: string | undefined;
  requiresPython: string | undefined;
  /** The indexes into `packages` of the entries it depends on, which an installer does not read */
  dependencies: number[];
  /** One of `vcs`, `directory` and `archive`, or else an sdist, wheels or both, from `index` */
  vcs: PylockVcs | undefined;
  directory: PylockDirectory | undefined;
  archive: PylockArchive | undefined;
  /** An http(s) URL, or the `file:` one of a local directory, which uv writes for one of --find-links */
  index: string | undefined;
  sdist: PylockDistribution | undefined;
  /** A name may be listed more than once, by other places or hashes, of which packaging takes the first */
  wheels: PylockDistribution[];
  /** Each as written, with its `kind` */
  attestationIdentities: TomlTable[];
  tool: TomlTable | undefined;
}

export interface Pylock {
  lockVersion: string;
  /** Markers, one of which the environment must meet */
  environments: string[] | undefined;
  requiresPython: string | undefined;
  /** The extras a multi-use lockfile can install, which markers test as `extras` */
  extras: string[];
  /** The dependency groups it can install, which markers test as `dependency_groups` */
  dependencyGroups: string[];
  /** The groups installed by default */
  defaultGroups: string[];
  createdBy: string;
  /** A name may be listed more than once, each for its own marker */
  packages: PylockPackage[];
  tool: TomlTable | undefined;
}

/**
 * Read a pylock.toml of `lock-version` 1.x
 *
 * Refuses, past what packaging's `Pylock` refuses: a key the specification does not name, a name not in
 * normal form, a hash not of a fixed-size algorithm hashlib guarantees, a git or hg commit not in full,
 * an absolute path, two entries of one name with no marker, a dependency that names no entry or more than
 * one.
 *
 * @throws TomlError where the text is not TOML; LockfileError where it is but is not read here, whose
 *   `where` is a path into the lockfile, `packages[3].wheels[0]`; TypeError for anything but a string
 */
export function parsePylock(text: string): Pylock;
