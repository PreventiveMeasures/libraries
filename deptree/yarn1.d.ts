/**
 * A node_modules tree built in memory from a yarn.lock, as yarn 1.22 installs it with its node_modules
 * linker
 *
 * ```js
 * import { buildYarn1Tree, findYarn1Workspaces } from '@preventive/deptree/yarn1.js'
 * ```
 *
 * Packages come from npm's registry, each tarball held to the lockfile's hash, or from a directory of the
 * project. Whatever that yarn would install otherwise, or this cannot build exactly, is refused with a
 * DeptreeError or a LockfileError saying where.
 *
 * @module @preventive/deptree/yarn1.js
 */

import type { CacheOptions, PackageBugs, PackageRepository } from '@preventive/upstream/npm.js';
import type { NodeType, Vfs } from '@preventive/vfs';

export { LockfileError } from '@preventive/lockfile/yarn1.js';

/**
 * Sets the directory `@preventive/upstream` caches what it fetches in: `setCacheDir()` its default, `false`
 * none, as until set
 *
 * npm's and other tools' caches are read first, and never written; yarn's is never read.
 */
export { setCacheDir } from '@preventive/upstream/npm.js';

/**
 * The machine yarn would install on; Windows is refused
 *
 * A package whose os, cpu or engines the host does not take is left out where optional, and refused where
 * not, as yarn fails on it.
 */
export interface Yarn1Host {
  /** The yarn that installs, a 1.22.x (default: what the root's packageManager pins, which it has to be) */
  yarn?: string;
  /** The exact Node yarn runs on, or left out for any */
  node?: string;
  /** As Node names it, such as `linux` */
  os: string;
  /** As Node names it, such as `x64` */
  cpu: string;
}

/**
 * A view of the lockfile's directory by paths from `/`, such as a Vfs; nothing is written to it
 *
 * Each method throws an error whose `code` is ENOENT, ENOTDIR or ELOOP for a path that leads nowhere.
 */
export interface Yarn1Project {
  readdir(path: string): string[];
  lstat(path: string): { type: NodeType; mode: number };
  stat(path: string): { type: NodeType };
  readFile(path: string): Uint8Array;
}

/** What both ways of giving the files take */
interface Yarn1TreeShared {
  host: Yarn1Host;
  /**
   * A Vfs to mount the tree into, at the lockfile's directory, beside what it holds (default: a new one)
   *
   * One holding a node_modules is refused before anything is fetched, and a refusal leaves it as it was.
   */
  vfs?: Vfs;
  /**
   * Fetch version documents, for `commit`, `repository`, `homepage` and `bugs` (default: true)
   *
   * One is fetched either way for a package whose sha512 the lockfile does not record.
   */
  metadata?: boolean;
  /** Where tarballs and version documents are cached: setCacheDir's (default), a store, or false for none */
  cache?: CacheOptions['cache'];
  /**
   * The tree `--production` makes (default: false)
   *
   * The root's devDependencies are fetched, checked and hoisted all the same, taking the places they hoist to.
   */
  production?: boolean;
}

/**
 * The files given as text
 *
 * A .yarnclean or a .yarnrc.yml beside them goes unseen, where one is refused with the files read from `project`.
 */
export interface Yarn1TreeGiven extends Yarn1TreeShared {
  /** yarn.lock */
  lockfile: string;
  /**
   * Each project's package.json by its directory, `.` for the root, as findYarn1Workspaces lists them; every
   * workspace yarn would find has to be among them
   */
  manifests: Record<string, string> | Map<string, string>;
  /** The .yarnrc beside the lockfile */
  yarnrc?: string;
  /** The .npmrc beside the lockfile */
  npmrc?: string;
  /**
   * Read only for the directories `file:` packages are copied from, and to tell whether a tag names a
   * directory of the project, which yarn would install instead
   */
  project?: Yarn1Project;
}

/** The files read from `project`, as yarn reads them; none of them may be given */
export interface Yarn1TreeRead extends Yarn1TreeShared {
  lockfile?: undefined;
  manifests?: undefined;
  yarnrc?: undefined;
  npmrc?: undefined;
  project: Yarn1Project;
}

/**
 * The files an install reads, given as text or read from `project`
 *
 * Settings from anywhere but the .yarnrc and the .npmrc are at their defaults. Of those, ignore-engines and
 * ignore-platform are followed, any other that can change the tree is refused, and the rest passed over.
 */
export type Yarn1TreeOptions = Yarn1TreeGiven | Yarn1TreeRead;

/** What findYarn1Workspaces reads */
export interface Yarn1WorkspacesOptions {
  project: Yarn1Project;
}

/** What buildYarn1Tree counts */
export interface Yarn1TreeStats {
  /** The packages yarn resolves, each fetched from the registry or read from a directory of the project */
  packages: number;
  /** The optional ones left out, as the host cannot run them */
  skipped: number;
  /** Their copies in the tree */
  installed: number;
  /** Written */
  files: number;
  /** Written */
  bytes: number;
  /** The workspaces linked */
  links: number;
}

/** A copy of a package in the tree, as an SBOM would list it */
export interface Yarn1Installed {
  /** Where its files are, from the lockfile's directory */
  path: string;
  /** The package's own, whatever alias it is installed as */
  name: string;
  version: string;
  /** The sha512 a registry package's tarball is held to */
  integrity?: string;
  /** The directory of the project a `file:` package is copied from */
  directory?: string;
  /** Its version document's gitHead, where fetched and a full commit id: the publisher's word */
  commit?: string;
  /** Its version document's, where fetched: the publisher's word, held to no repository */
  repository?: string | PackageRepository;
  homepage?: string;
  bugs?: string | PackageBugs;
  /** Whether only dev dependencies reach this copy; none with `production` */
  dev: boolean;
  /** Whether only optional dependencies reach this copy */
  optional: boolean;
}

/** The tree built */
export interface Yarn1Tree {
  /** The Vfs given, the tree mounted into it, or a new one */
  vfs: Vfs;
  stats: Yarn1TreeStats;
  /** Each copy once per path, by path in code point order; no workspace, whose files the tree does not hold */
  installed: Yarn1Installed[];
}

/**
 * Build the node_modules tree `yarn install --frozen-lockfile --ignore-scripts` makes with `host.yarn`, into
 * a project with no node_modules yet
 *
 * Each package is copied, and each workspace linked, where yarn hoists it; nothing else of the projects is in
 * the tree. No .bin or .yarn-integrity is written, but each bin's target is made 0o755, as yarn's fetcher
 * makes it. The lockfile is held to each project's package.json as a frozen install holds it, and each
 * package to the lockfile.
 *
 * @param options - The files, the host and where the tree goes; `sizeEstimateOnly` or `lazy` is a TypeError
 * @returns The tree, its counts, and the copies installed
 * @throws DeptreeError or LockfileError, naming where; TypeError for options of the wrong type
 */
export function buildYarn1Tree(options: Yarn1TreeOptions): Promise<Yarn1Tree>;

/**
 * The directories of the projects yarn finds in `project`, by which buildYarn1Tree takes their
 * package.json given; refused as buildYarn1Tree refuses them, as is a root with no package.json
 *
 * @returns `.` first, then each directory with a package.json a glob of the root's `workspaces` takes
 */
export function findYarn1Workspaces(options: Yarn1WorkspacesOptions): string[];

/** A refusal; `cause` is what a package beneath refused with, where one did */
export class DeptreeError extends Error {
  constructor(detail: string, where?: string, options?: { cause?: unknown });
  /** What it is about, which the message leads with (`.yarnrc:3`, `manifests["."]`, a pattern), or undefined */
  where: string | undefined;
}
