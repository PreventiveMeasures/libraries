/**
 * package-lock.json, as npm 7 to 12 write it
 *
 * ```js
 * import { LockfileError, parseNpmLockfile } from '@preventive/lockfile/npm.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order.
 *
 * @module @preventive/lockfile/npm.js
 */

/** The functions of the semver package npm reads ranges with */
export interface NpmSemver {
  valid(version: string, loose: boolean): string | null;
  validRange(range: string, loose: boolean): string | null;
  satisfies(version: string, range: string, loose: boolean): boolean;
}

export interface NpmOptions {
  /** Check versions, ranges and tags of the registry, with `semver` (default: true) */
  checkVersions?: boolean;
  /** The semver package, which `checkVersions` needs; another release may read ranges otherwise at the edges */
  semver?: NpmSemver;
  /** npm's legacy-peer-deps, with which npm loads no peer dependency (default: false) */
  legacyPeerDeps?: boolean;
  /**
   * The npm, 9 or later, such as `11.12.1`, whose way of working out the flags is held to, as versions
   * differ; without it, any one version's is. 11.6.1 and 11.6.2 are refused.
   */
  npm?: string;
}

/** A key of `packages`, or `link:` and where a link leads: a key of `importers`, or now and then of `packages` */
export type Target = string;

/**
 * A dependency, from the last of peerDependencies, dependencies, optionalDependencies and, of an importer,
 * devDependencies to name it; the root's workspaces before all
 */
export interface NpmEdge {
  type: 'workspace' | 'peer' | 'peerOptional' | 'prod' | 'optional' | 'dev';
  /** As the manifest has it; a workspace's `file:` and its directory */
  spec: string;
  /** From acceptDependencies: a second spec that is met too */
  accept: string | undefined;
  /**
   * Where npm finds it from the node that asks, which meets it, but for an optional peer; undefined for an
   * optional peer found nowhere, what a package bundles, and what a directory out of the project asks for
   */
  target: Target | undefined;
}

/** A URL, or a source's type and URL */
export type NpmFunding = string | { type: string | undefined; url: string | undefined };

/**
 * A node as its manifest has it, but for the flags, which npm works out from what depends on it:
 * `--omit=dev` leaves out what is `dev`, `--omit=optional` what is `optional`, and the two together what is
 * `devOptional`, which is set where either is
 */
export interface NpmManifest {
  /** The name a package is published under: an alias's is not its folder's */
  name: string;
  /** None where the package.json has none, as of a directory or a git repository */
  version: string | undefined;
  /** By name */
  edges: Record<string, NpmEdge>;
  bundleDependencies: string[];
  /** Old packages list engines in an array, in which npm finds none */
  engines: Record<string, string> | string[];
  /** Absent means any */
  os: string[] | undefined;
  /** Absent means any */
  cpu: string[] | undefined;
  /** Absent means any */
  libc: string[] | undefined;
  /** Each name one segment, each target a path within the package, as npm-normalize-package-bin leaves them */
  bin: Record<string, string>;
  /** Old packages list licenses in an array */
  license: string | string[] | undefined;
  funding: NpmFunding | NpmFunding[] | undefined;
  deprecated: string | undefined;
  hasInstallScript: boolean;
  dev: boolean;
  optional: boolean;
  devOptional: boolean;
  peer: boolean;
}

/** The project, or a directory a link leads to */
export interface NpmImporter extends Omit<NpmManifest, 'name'> {
  /** The project's may have none; any other's is its folder's where npm writes none */
  name: string | undefined;
  /** One of the project's workspaces */
  workspace: boolean;
  /** Its workspace globs, as written; npm reads the project's alone */
  workspaces: string[];
}

/**
 * Where a package comes from: `tarball` an http(s) URL or `file:` and a path from the lockfile's directory,
 * undefined where npm, set to, leaves out the registry's; `repo` a URL npm clones with git
 */
export type NpmResolution =
  | { type: 'tarball'; tarball: string | undefined; integrity: string }
  | { type: 'git'; repo: string; commit: string };

export interface NpmPackage extends NpmManifest {
  /** Undefined for a package npm takes from the tarball of another, which bundles it */
  resolution: NpmResolution | undefined;
  /** Bundled by the project or by a package it is under */
  inBundle: boolean;
}

export interface NpmLockfile {
  /** Of 2, the tree for npm 6 is checked against the rest, and not returned */
  lockfileVersion: 2 | 3;
  /** The project's, or, where its package.json has none, its directory's */
  name: string;
  version: string | undefined;
  /** By directory from the lockfile's, `.` for its own: the project, and each directory a link leads to */
  importers: Record<string, NpmImporter>;
  /** By location: `node_modules/q`, `node_modules/a/node_modules/q` */
  packages: Record<string, NpmPackage>;
  /** By location, where each link there leads: a key of `importers`, or now and then of `packages` */
  links: Record<string, string>;
}

/**
 * Read a package-lock.json of `lockfileVersion` 3, or 2
 *
 * Refuses what npm would not write, would read otherwise than other parsers, or would install otherwise
 * than the lockfile says: a package that does not say where it comes from, or with a shrinkwrap of its
 * own, a dependency not met where npm finds it. What npm reads beside the lockfile is not read: the
 * overrides of package.json (a dependency one explains is refused where versions are checked), npm's
 * config but `legacyPeerDeps`, and whether a package's os, cpu, libc and engines take the host.
 *
 * @throws LockfileError; TypeError for bad arguments, and for `checkVersions` without `semver`
 */
export function parseNpmLockfile(text: string, options?: NpmOptions): NpmLockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the lockfile, `packages["node_modules/q"].resolved`, which the message leads with;
   * undefined for a syntax error, whose message has the line, or for the file as a whole
   */
  where: string | undefined;
}
