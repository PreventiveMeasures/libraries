/**
 * A node_modules tree built in memory from a package-lock.json, as npm 10 or 11 installs it with `npm ci`
 *
 * ```js
 * import { buildNpmTree, findNpmWorkspaces } from '@preventive/deptree/npm.js'
 * ```
 *
 * Packages come from npm's registry alone, each tarball held to the lockfile's sha512. Whatever that npm would
 * install otherwise, or this cannot build exactly, is refused with a DeptreeError or a LockfileError saying
 * where.
 *
 * @module @preventive/deptree/npm.js
 */

import type { CacheOptions, PackageBugs, PackageRepository } from '@preventive/upstream/npm.js';
import type { NodeType, Vfs } from '@preventive/vfs';

export { LockfileError } from '@preventive/lockfile/npm.js';

/**
 * Sets the directory `@preventive/upstream` caches what it fetches in: `setCacheDir()` its default, `false`
 * none, as until set
 *
 * npm's and other tools' caches are read first, and never written.
 */
export { setCacheDir } from '@preventive/upstream/npm.js';

/** The machine npm would install on, which decides the optional packages left out; Windows is refused */
export interface NpmHost {
  /** The npm that installs, exact: 10.9.3 to 10.9.9, or 11.11.1 to 11.21.0; no packageManager is read */
  npm: string;
  /** The exact Node npm runs on, or left out for any */
  node?: string;
  /** As Node names it, such as `linux` */
  os: string;
  /** As Node names it, such as `x64` */
  cpu: string;
  /** The C library npm finds on Linux, and left out elsewhere */
  libc?: 'glibc' | 'musl';
}

/**
 * A view of the lockfile's directory by paths from `/`, such as a Vfs; nothing is written to it
 *
 * Each method throws an error whose `code` is ENOENT, ENOTDIR or ELOOP for a path that leads nowhere.
 */
export interface NpmProject {
  readdir(path: string): string[];
  lstat(path: string): { type: NodeType };
  stat(path: string): { type: NodeType };
  readFile(path: string): Uint8Array;
}

/** What both ways of giving the files take */
interface NpmTreeShared {
  host: NpmHost;
  /**
   * A Vfs to mount the tree into, at the lockfile's directory, beside what it holds (default: a new one)
   *
   * One holding a node_modules is refused before anything is fetched, and a refusal leaves it as it was.
   */
  vfs?: Vfs;
  /** Fetch version documents, for `commit`, `repository`, `homepage` and `bugs` (default: true) */
  metadata?: boolean;
  /** Where tarballs and version documents are cached: setCacheDir's (default), a store, or false for none */
  cache?: CacheOptions['cache'];
  /**
   * Lay out the directories and links alone, fetching version documents and no tarball (default: false)
   *
   * A package's files go unchecked, so a lockfile refused for them may yet be laid out.
   */
  sizeEstimateOnly?: boolean;
  /**
   * Lay out the directories and links alone, fetching nothing until `unpack` asks for a package (default: false)
   *
   * A package never asked for is never fetched, nor refused.
   */
  lazy?: boolean;
  /** Build the tree `--omit=dev` makes (default: false) */
  production?: boolean;
}

/** The files given as text */
export interface NpmTreeGiven extends NpmTreeShared {
  /** package-lock.json */
  lockfile: string;
  /** Each project's package.json by its directory, `.` for the root, as findNpmWorkspaces lists them */
  manifests: Record<string, string> | Map<string, string>;
  /** The .npmrc beside the lockfile */
  npmrc?: string;
  project?: undefined;
}

/** The files read from `project`, as npm reads them; none of them may be given */
export interface NpmTreeRead extends NpmTreeShared {
  lockfile?: undefined;
  manifests?: undefined;
  npmrc?: undefined;
  project: NpmProject;
}

/**
 * The files `npm ci` reads, given as text or read from `project`
 *
 * Settings from anywhere but the .npmrc are at their defaults, NODE_ENV among them. Of the .npmrc, each
 * setting that can change the tree is followed (legacy-peer-deps, engine-strict, bin-links) or refused, and
 * the rest passed over.
 */
export type NpmTreeOptions = NpmTreeGiven | NpmTreeRead;

/** With `sizeEstimateOnly`, which takes no `vfs` */
export type NpmLayoutOptions = NpmTreeOptions & { sizeEstimateOnly: true; vfs?: undefined };

/** With `lazy`, which takes no `vfs` */
export type NpmLazyOptions = NpmTreeOptions & { lazy: true; sizeEstimateOnly?: false; vfs?: undefined };

/** What findNpmWorkspaces reads */
export interface NpmWorkspacesOptions {
  project: NpmProject;
  /** `darwin` matches the globs whatever the case, as npm's glob does on macOS */
  os?: string;
}

/** What buildNpmTree counts */
export interface NpmTreeStats {
  /** The lockfile's, each a copy in a node_modules */
  packages: number;
  /** Those in the tree */
  installed: number;
  /** Those left out as the host cannot run them, or only such need them; not those `production` leaves out */
  skipped: number;
  /** Those fetched, each once; with `sizeEstimateOnly` by their document, with `lazy` as unpacked */
  tarballs: number;
  /** Written; 0 with `sizeEstimateOnly`, and with `lazy` as unpacked */
  files: number;
  /** Written; with `sizeEstimateOnly` the sizes of those installed, with `lazy` as unpacked */
  bytes: number;
  /** The workspaces linked */
  links: number;
}

/** A package in the tree, as an SBOM would list it */
export interface NpmInstalled {
  /** Its key in the lockfile: where its files are, from the lockfile's directory */
  path: string;
  /** The package's own, whatever alias it is installed as */
  name: string;
  version: string;
  /** The sha512 its tarball is held to */
  integrity: string;
  /** Its version document's gitHead, where fetched and a full commit id: the publisher's word */
  commit: string | undefined;
  /** Its version document's, where fetched: the publisher's word, held to no repository */
  repository: string | PackageRepository | undefined;
  homepage: string | undefined;
  bugs: string | PackageBugs | undefined;
  /** Whether only dev dependencies reach it, as --omit=dev leaves out; none with `production` */
  dev: boolean;
  /** Whether only optional dependencies reach it, as --omit=optional leaves out */
  optional: boolean;
  /** Whether either does, or both together, as --omit=dev with --omit=optional leaves out */
  devOptional: boolean;
  /** Whether only peer dependencies reach it, as --omit=peer leaves out */
  peer: boolean;
}

/** The tree built */
export interface NpmTree {
  /** The Vfs given, the tree mounted into it, or a new one */
  vfs: Vfs;
  stats: NpmTreeStats;
  /** Each package in the tree, in the lockfile's order; no workspace, whose files the tree does not hold */
  installed: NpmInstalled[];
}

/** A package laid out, with its size */
export interface NpmLaidOut extends NpmInstalled {
  /** Its version document's dist.unpackedSize, or undefined where it names none */
  size: number | undefined;
}

/** With `sizeEstimateOnly`: a new Vfs of the tree's directories and links */
export interface NpmLayout {
  vfs: Vfs;
  stats: NpmTreeStats;
  installed: NpmLaidOut[];
}

/** With `lazy`: a new Vfs of the tree's directories and links, which `unpack` writes packages into */
export interface NpmLazyTree extends NpmTree {
  /**
   * Unpack the packages at `paths`, as `installed` lists them
   *
   * Each is unpacked once, however often asked for, and whole or not at all. One refused rejects this call
   * and each later one asking for it, as the full tree is refused; a path with no package is a TypeError.
   *
   * @returns Their entries in that order, now with what each version document says
   */
  unpack(paths: Iterable<string>): Promise<NpmInstalled[]>;
}

/**
 * Build the node_modules tree `npm ci --ignore-scripts` makes with `host.npm`, into a project with no
 * node_modules yet
 *
 * Each package is unpacked where the lockfile puts it, and each workspace linked as node_modules/<its name>;
 * nothing else of the projects is in the tree. No .bin or .package-lock.json is written, but unless bin-links
 * is false each bin's target is changed as linking it changes it. The lockfile is held to each project's
 * package.json, and each package to the lockfile, as the root's `overrides` make what it asks for, which npm 11
 * applies as npm 11.6.4 and later do; nested overrides, any with npm 10, and a `$name` one whose spec the
 * package.json and the lockfile give otherwise, are refused.
 *
 * @param options - The files, the host and where the tree goes
 * @returns The tree, its counts, and the packages installed
 * @throws DeptreeError or LockfileError, naming where; TypeError for options of the wrong type
 */
export function buildNpmTree(options: NpmLayoutOptions): Promise<NpmLayout>;
export function buildNpmTree(options: NpmLazyOptions): Promise<NpmLazyTree>;
export function buildNpmTree(options: NpmTreeOptions): Promise<NpmTree>;

/**
 * The directories of the projects npm finds in `project`, by which buildNpmTree takes their package.json
 * given; refused as buildNpmTree refuses them, as is a root with no package.json
 *
 * @returns `.` first, then each directory with a package.json a glob of the root's `workspaces` takes
 */
export function findNpmWorkspaces(options: NpmWorkspacesOptions): string[];

/** A refusal; `cause` is what a package beneath refused with, where one did */
export class DeptreeError extends Error {
  constructor(detail: string, where?: string, options?: { cause?: unknown });
  /** What it is about, which the message leads with (`.npmrc:3`, `packages["node_modules/a"]`), or undefined */
  where: string | undefined;
}
