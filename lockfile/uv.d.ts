/**
 * uv.lock, as uv 0.3 and later write it
 *
 * ```js
 * import { LockfileError, parseUvLock, TomlError } from '@preventive/lockfile/uv.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order. A package goes by its key, as uv shows
 * it: `name==version @ source`, the source as `UvSource`'s `id`, or `name @ source` for a source tree of a
 * dynamic version.
 *
 * @module @preventive/lockfile/uv.js
 */

export { LockfileError } from './pnpm.js';
export { TomlError } from './toml.js';

/** An extra or a group of a package; neither is the package as a whole, which uv 0.12 writes as a preview */
export interface UvConflictItem {
  package: string;
  extra: string | undefined;
  group: string | undefined;
}

/**
 * Where a package comes from: paths are from the workspace root, `/` between segments, and a subdirectory
 * or a git source's `path` is within the repository or the archive. `id` is the source as uv shows it:
 * `registry+URL`, `git+URL`, `direct+URL`, a subdirectory added as `#subdirectory=`, or the kind, `+`,
 * and the path. A directory above, which uv writes `../`, is `..`.
 */
export type UvSource =
  /** A registry by its index URL, or a local one by its directory */
  | { type: 'registry'; url: string | undefined; path: string | undefined; id: string }
  /** `url` as written, `repository` without its query and fragment; `path` an archive in it, the package */
  | {
    type: 'git';
    url: string;
    repository: string;
    reference: { kind: 'branch' | 'tag' | 'rev'; name: string } | undefined;
    commit: string;
    subdirectory: string | undefined;
    path: string | undefined;
    lfs: boolean;
    id: string;
  }
  /** An archive, an sdist or a wheel, by URL, with any credentials it was given: uv leaves them out of an index's and a repository's alone */
  | { type: 'url'; url: string; subdirectory: string | undefined; id: string }
  /** An archive by path */
  | { type: 'path'; path: string; id: string }
  /** A source tree: built, built as editable, or not built at all */
  | { type: 'directory' | 'editable' | 'virtual'; path: string; id: string };

export type UvRequirementSource =
  | {
    type: 'registry';
    specifier: string | undefined;
    index: string | undefined;
    conflict: UvConflictItem | undefined;
  }
  | {
    type: 'git';
    url: string;
    repository: string;
    reference: { kind: 'branch' | 'tag' | 'rev'; name: string } | undefined;
    commit: string | undefined;
    subdirectory: string | undefined;
    path: string | undefined;
    lfs: boolean;
  }
  | { type: 'url'; url: string; subdirectory: string | undefined }
  | { type: 'path' | 'directory' | 'editable' | 'virtual'; path: string };

/** A requirement as a package or the workspace asked for it */
export interface UvRequirement {
  name: string;
  extras: string[];
  groups: string[];
  marker: string | undefined;
  source: UvRequirementSource;
  /** A build constraint's alone */
  hashes?: string[];
}

/** An edge to a package of the lockfile */
export interface UvDependency {
  /** Its key */
  package: string;
  /** Extras of it turned on, each one of its `optionalDependencies` */
  extras: string[];
  /** Relative to the resolution's own markers and requires-python */
  marker: string | undefined;
}

/**
 * A registry's file by `url`, with any credentials the index has in it, a local registry's by `path` from
 * its directory; a URL's, a path's or a git archive's by neither
 */
export interface UvSdist {
  url: string | undefined;
  path: string | undefined;
  /** `algorithm:hex` */
  hash: string | undefined;
  size: number | undefined;
  /** RFC 3339, in UTC */
  uploadTime: string | undefined;
}

export interface UvWheel extends UvSdist {
  filename: string;
}

/** What the package asked for when it was locked; empty for a registry's */
export interface UvMetadata {
  requiresDist: UvRequirement[];
  providesExtras: string[];
  /** By dependency group */
  requiresDev: Record<string, UvRequirement[]>;
}

export interface UvPackage {
  name: string;
  /** In normal form; undefined for a source tree of a dynamic version */
  version: string | undefined;
  source: UvSource;
  /** The forks it is in, where not all */
  resolutionMarkers: string[];
  dependencies: UvDependency[];
  /** By extra: what each adds */
  optionalDependencies: Record<string, UvDependency[]>;
  /** By group: what each adds */
  devDependencies: Record<string, UvDependency[]>;
  /**
   * The groups the workspace's own package has uv install by default; undefined for uv's own default,
   * `dev`, and of a revision before 5, which does not say
   */
  defaultGroups: string[] | 'all' | undefined;
  /**
   * By group, the Python it needs, as specifiers: its own requires-python and those of the groups it includes;
   * without a group that has neither, and none of a revision before 5
   */
  groupRequiresPython: Record<string, string>;
  sdist: UvSdist | undefined;
  /** A name may be listed more than once, where the index lists it so */
  wheels: UvWheel[];
  metadata: UvMetadata;
}

/** The resolver's settings; one at its default is uv's default */
export interface UvOptions {
  resolutionMode: 'highest' | 'lowest' | 'lowest-direct';
  prereleaseMode: 'disallow' | 'allow' | 'if-necessary' | 'explicit' | 'if-necessary-or-explicit';
  forkStrategy: 'fewest' | 'requires-python';
  /** RFC 3339, in UTC; undefined where a span is set instead */
  excludeNewer: string | undefined;
  /** ISO 8601, `P3W` */
  excludeNewerSpan: string | undefined;
  /** By name: false where the cutoff is lifted */
  excludeNewerPackage: Record<string, { timestamp: string; span: string | undefined } | false>;
  prereleasePackage: Record<string, UvOptions['prereleaseMode']>;
  minimumLibcVersion: { glibc: string | undefined; musl: string | undefined } | undefined;
}

/** What the workspace asked for beside its members' own requirements */
export interface UvManifest {
  members: string[];
  requirements: UvRequirement[];
  constraints: UvRequirement[];
  overrides: UvRequirement[];
  excludes: string[];
  buildConstraints: UvRequirement[];
  dependencyGroups: Record<string, UvRequirement[]>;
  /** As a package's, of a workspace root that is no package */
  defaultGroups: string[] | 'all' | undefined;
  groupRequiresPython: Record<string, string>;
  /** Metadata given in place of a package's own; `requiresDist` in PEP 508's text */
  dependencyMetadata: {
    name: string;
    version: string | undefined;
    requiresDist: string[];
    requiresPython: string | undefined;
    providesExtras: string[];
  }[];
}

export interface UvLockfile {
  version: 1;
  /** 0 where none is written, as by uv 0.5 and older */
  revision: 0 | 1 | 2 | 3 | 5;
  requiresPython: string;
  /** The forks the resolution split into, as markers */
  resolutionMarkers: string[];
  /** `environments`, as markers */
  supportedMarkers: string[];
  /** `required-environments`, as markers */
  requiredMarkers: string[];
  /** Sets of extras and groups that cannot be installed together */
  conflicts: UvConflictItem[][];
  options: UvOptions;
  manifest: UvManifest;
  /** The keys of the workspace's own packages: of `manifest.members`, else the project at the root, if any */
  members: string[];
  packages: Record<string, UvPackage>;
}

/**
 * Read a uv.lock of `version = 1`, revision 3 or older or 5, which uv 0.12.22 and later write
 *
 * Refuses a field uv would drop, a name, extra, group or version not in the normal form uv writes, an
 * absolute path, a git source without its commit, a file without the hash uv writes of it, a package
 * listed twice, an edge that names no package or could be any of two, an override or an exclusion of one
 * package's dependencies, and what uv writes only as a preview: revision 4 and `requires-preview-features`.
 *
 * @throws TomlError where the text is not TOML; LockfileError where it is but is not read here, whose
 *   `where` is a path into the lockfile, `package[3].dependencies[1]`; TypeError for anything but a string
 */
export function parseUvLock(text: string): UvLockfile;
