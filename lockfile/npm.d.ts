/**
 * package-lock.json, as npm 6 to 12 write it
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
  /** Which `overrides` need, called as npm calls it, not loose */
  intersects?(range1: string, range2: string): boolean;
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
  /**
   * The overrides of the project's package.json, which npm does not write into the lockfile: each key a name, or a
   * name, an `@` and a range, and each value the spec npm asks for in place of what a dependency of that name asks
   * for, where that meets the range; `$name` the project's own spec of that name, and `*` or `''` the spec as it is.
   * Nested ones are refused, and the overrides need `checkVersions`.
   *
   * Applied as npm 11.6.4 and later apply them: a dependency is met by the override's spec, or by its own where the
   * package is out of the override's range. Where npm takes one rule or another by where it reaches a package from,
   * or by its release, such as for what a workspace asks for, which npm passes the overrides on to from 11.14 at
   * times, a dependency met one way and not the other is refused. With `npm` before 11.6.4, a TypeError.
   */
  overrides?: Record<string, string>;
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

/** What a package of a lockfile of version 1 asks for: its dependencies and optional ones, peers left out */
export interface NpmLegacyEdge {
  spec: string;
  /** Where npm finds it from the node that asks; undefined for what a directory out of the project asks for */
  target: Target | undefined;
}

/** As written, npm 6 writing dev and optional alone; `devOptional` is also set where dev or optional is */
export interface NpmLegacyFlags {
  dev: boolean;
  optional: boolean;
  devOptional: boolean;
  peer: boolean;
}

/** A directory a link leads to, whose package.json npm reads from disk */
export interface NpmLegacyImporter extends NpmLegacyFlags {
  /** Its dev dependencies too, where npm 7 or later wrote it */
  requires: Record<string, NpmLegacyEdge>;
}

export interface NpmLegacyPackage extends NpmLegacyFlags {
  /** Of a registry package or an alias; undefined for a tarball or a repository, whose package.json it has not */
  name: string | undefined;
  version: string | undefined;
  /** Undefined for a package npm takes from the tarball of another, which bundles it */
  resolution: NpmResolution | undefined;
  requires: Record<string, NpmLegacyEdge>;
  inBundle: boolean;
}

/** The tree alone: no package.json, so no dependencies of the project, nor any package's peers, bin, engines or scripts */
export interface NpmLegacyLockfile {
  lockfileVersion: 1;
  name: string;
  version: string | undefined;
  /** By directory from the lockfile's: each a link leads to */
  importers: Record<string, NpmLegacyImporter>;
  /** By location: `node_modules/q`, `node_modules/a/node_modules/q` */
  packages: Record<string, NpmLegacyPackage>;
  /** By location, where each link there leads: a key of `importers` */
  links: Record<string, string>;
}

/**
 * Read a package-lock.json of `lockfileVersion` 3, 2 or 1
 *
 * Refuses what npm would not write, would read otherwise than other parsers, or would install otherwise
 * than the lockfile says: a package that does not say where it comes from, or with a shrinkwrap of its
 * own, a dependency not met where npm finds it. What npm reads beside the lockfile is not read but as
 * given: the overrides of package.json (`overrides`; without them, a dependency one explains is refused where
 * versions are checked), npm's config but `legacyPeerDeps`, and whether a package's os, cpu, libc and engines take
 * the host.
 *
 * Of version 1, each `requires` is held to be met where npm looks, a range met by a tarball, a repository or a
 * directory, of no version there, taken as met, and a path from what asks or, as npm 6 writes it, from the project;
 * a tarball by a path that is either is refused. `legacyPeerDeps` and `npm` are not read, and `overrides` refused.
 *
 * @throws LockfileError; TypeError for bad arguments, for `checkVersions` without `semver`, and for `overrides` without
 * `checkVersions` or `semver.intersects`
 */
export function parseNpmLockfile(text: string, options?: NpmOptions): NpmLockfile | NpmLegacyLockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the lockfile, `packages["node_modules/q"].resolved`, which the message leads with;
   * undefined for a syntax error, whose message has the line, or for the file as a whole
   */
  where: string | undefined;
}
