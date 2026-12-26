/**
 * poetry.lock, as Poetry 1.5 to 2 write it
 *
 * ```js
 * import { LockfileError, parsePoetryLock, TomlError } from '@preventive/lockfile/poetry.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order.
 *
 * @module @preventive/lockfile/poetry.js
 */

export { LockfileError } from './pnpm.js';
export { TomlError } from './toml.js';

/** A dependency, by version or by where it comes from */
export type PoetryDependency = {
  extras: string[];
  /** Asked for only for an extra of the package */
  optional: boolean;
  /** `<empty>`, which is not PEP 508's, for one no environment meets */
  markers: string | undefined;
} & (
  /** A Poetry constraint, `^1.2`, as written */
  | { type: 'version'; version: string }
  /** From the directory of the package it is a dependency of, where that is of a `directory` source, else the lockfile's */
  | { type: 'path'; path: string; develop: boolean }
  | { type: 'url'; url: string }
  | {
    type: 'git';
    git: string;
    reference: { kind: 'branch' | 'tag' | 'rev'; name: string } | undefined;
    subdirectory: string | undefined;
  }
);

/**
 * Where a package comes from, but PyPI: paths are from the lockfile's directory, `/` between segments,
 * and a subdirectory is within the repository or the archive
 */
export type PoetrySource =
  /** An index, by its URL and the name the project gives it */
  | { type: 'legacy'; url: string; name: string }
  /** `reference` is what was asked for, a branch, a tag or a commit, and `commit` the full one it came to */
  | {
    type: 'git';
    url: string;
    reference: string | undefined;
    commit: string;
    subdirectory: string | undefined;
  }
  | { type: 'url'; url: string; subdirectory: string | undefined }
  | { type: 'file' | 'directory'; path: string };

export interface PoetryPackage {
  /** As the index or the package has it */
  name: string;
  version: string;
  description: string;
  /** Installed only for an extra of the project */
  optional: boolean;
  /** A Poetry constraint */
  pythonVersions: string;
  /** Of lock-version 2.1, the groups that need it, in normal form as Poetry 2.2 and later write them; undefined of 2.0 */
  groups: string[] | undefined;
  /**
   * Of lock-version 2.1, by group in normal form, the marker it is needed under, undefined for always; undefined of 2.0.
   * `<empty>`, which is not PEP 508's, is one no environment meets: the package is locked, but not installed for the group.
   */
  markers: Record<string, string | undefined> | undefined;
  /** The files Poetry may install it from, hashes as `algorithm:hex`; none for a directory or a repository */
  files: { file: string; hash: string }[];
  /** By name as written, so one the metadata spells two ways is two keys: one entry for each marker it is asked for under */
  dependencies: Record<string, PoetryDependency[]>;
  /**
   * By extra: what it adds, in PEP 508's text, but for versions Poetry writes as a union, with a `||` PEP 508 has
   * none of: `coverage[toml] (>=5.0,<6.0.dev0 || >=6.2.dev0)` for `>=5.0,!=6.0.*,!=6.1.*`
   */
  extras: Record<string, string[]>;
  /** Undefined for PyPI */
  source: PoetrySource | undefined;
  /** Of a directory or a git source: whether installed as editable */
  develop: boolean | undefined;
}

export interface PoetryLockfile {
  lockVersion: '2.0' | '2.1';
  /** The project's, as a Poetry constraint */
  pythonVersions: string;
  /** The sha256 of what pyproject.toml asks for, by which Poetry tells the lockfile is fresh */
  contentHash: string;
  /**
   * The project's extras, by name in normal form: the packages each turns on, as declared, so one Poetry left
   * unlocked, as no Python the project takes meets its markers, may be named
   */
  extras: Record<string, string[]>;
  /** A name may be listed more than once, at other versions or from other sources, each for its own markers */
  packages: PoetryPackage[];
}

/**
 * Read a poetry.lock of lock-version 2.0, as Poetry 1.5 to 1.8 write it, or 2.1, as Poetry 2 does
 *
 * Refuses lock-version 1, a field Poetry does not write, a name, version or marker PEP 508 and PEP 440 do
 * not read, a git source without its full commit, a package listed twice. Poetry's own version constraints
 * are handed back as written.
 *
 * @throws TomlError where the text is not TOML; LockfileError where it is but is not read here, whose
 *   `where` is a path into the lockfile, `package[3].source.url`; TypeError for anything but a string
 */
export function parsePoetryLock(text: string): PoetryLockfile;
