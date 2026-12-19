/**
 * The node_modules tree a frozen, script-less install of pnpm 10, 11 or 12 makes, built in memory from its
 * lockfile
 *
 * ```js
 * import { buildPnpmTree, findPnpmProjects } from '@preventive/deptree/pnpm.js'
 * ```
 *
 * The hoisted linker is built for pnpm 10 and 11, and for pnpm 12 from 12.23.0 without hoistingLimits,
 * externalDependencies or autoInstallPeers false. Packages come from https://registry.npmjs.org/ alone,
 * each tarball held to the lockfile's integrity. Whatever that pnpm would install otherwise, or this cannot
 * build exactly, is refused with a DeptreeError saying where.
 *
 * @module @preventive/deptree/pnpm.js
 */

import type { CacheOptions, PackageBugs, PackageRepository } from '@preventive/upstream/npm.js';
import type { NodeType, Vfs } from '@preventive/vfs';

/** What the lockfile and YAML readers throw, as the `cause` of a DeptreeError naming the file */
export { LockfileError, YamlError } from '@preventive/lockfile/pnpm.js';

/**
 * Sets the directory `@preventive/upstream` caches what it fetches in: `setCacheDir()` its default, `false`
 * none, as until set
 *
 * npm's and other tools' caches are read first, and never written.
 */
export { setCacheDir } from '@preventive/upstream/npm.js';

/** The machine pnpm would install on, which decides the optional packages left out; Windows is refused */
export interface PnpmHost {
  /**
   * A 10.x, 11.x or 12.x (default: the one the root package.json's packageManager pins); 12.23.0 or later
   * for a lockfile of 13.0
   */
  pnpm?: string;
  /** The exact Node pnpm runs on, or left out for any; where nodeVersion is set, engines are held to that */
  node?: string;
  /** As Node names it, such as `linux` */
  os: string;
  /** As Node names it, such as `x64` */
  cpu: string;
  /** As pnpm names it, `unknown` outside Linux */
  libc: 'glibc' | 'musl' | 'unknown';
}

/**
 * A read-only view of the lockfile's directory, by paths from `/`: a Vfs, or one of a directory on disk
 *
 * Each method throws an error whose `code` is ENOENT, ENOTDIR or ELOOP for a path that leads nowhere.
 */
export interface PnpmProject {
  readdir(path: string): string[];
  lstat(path: string): { type: NodeType; mode: number };
  stat(path: string): { type: NodeType };
  readFile(path: string): Uint8Array;
}

/** What both ways of giving the files take */
interface PnpmTreeCommon {
  host: PnpmHost;
  /**
   * A Vfs to mount the tree into at its root, beside what it holds (default: a new one)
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
  /** Lay out the directories and links alone, unpacking a package once `unpack` asks for it (default: false) */
  lazy?: boolean;
  /** Build the tree `--prod` makes, without each project's devDependencies (default: false) */
  production?: boolean;
}

/** The files given as text */
export interface PnpmTreeGiven extends PnpmTreeCommon {
  /** pnpm-lock.yaml */
  lockfile: string;
  /** Each project's package.json by its directory, `.` for the root, as findPnpmProjects lists them */
  manifests: Record<string, string> | Map<string, string>;
  /** pnpm-workspace.yaml */
  workspace?: string;
  /** The .npmrc beside the lockfile */
  npmrc?: string;
  /** Each patch patchedDependencies names, by the path it names it by */
  patches?: Record<string, string> | Map<string, string>;
  /** Read only for the directories a `link:` or an override leads to */
  project?: PnpmProject;
}

/** The files read from `project`, as pnpm reads them; none of them may be given */
export interface PnpmTreeRead extends PnpmTreeCommon {
  lockfile?: undefined;
  manifests?: undefined;
  workspace?: undefined;
  npmrc?: undefined;
  patches?: undefined;
  project: PnpmProject;
}

/**
 * The files an install reads, given as text or read from `project`
 *
 * Settings are read where `host.pnpm` reads them: pnpm 10 the .npmrc, pnpm-workspace.yaml and package.json's
 * `pnpm` field, pnpm 11 and 12 pnpm-workspace.yaml and the .npmrc's registries. Settings from anywhere else
 * are at their defaults. Each that can change the tree is followed or refused.
 */
export type PnpmTreeOptions = PnpmTreeGiven | PnpmTreeRead;

/** With `sizeEstimateOnly`, which takes no `vfs` */
export type PnpmLayoutOptions = PnpmTreeOptions & { sizeEstimateOnly: true; vfs?: undefined };

/** With `lazy`, which takes no `vfs` */
export type PnpmLazyOptions = PnpmTreeOptions & { lazy: true; sizeEstimateOnly?: false; vfs?: undefined };

/** What findPnpmProjects reads */
export interface PnpmProjectsOptions {
  project: PnpmProject;
  /** Default: the pnpm the root package.json's packageManager pins */
  host?: Pick<PnpmHost, 'pnpm'>;
}

/** What a build counts */
export interface PnpmTreeStats {
  /** The importers */
  projects: number;
  /** The lockfile's snapshots */
  snapshots: number;
  /** The snapshots in the tree */
  installed: number;
  /** The optional ones left out, as the host cannot run them or only such reach them */
  skipped: number;
  /** Those installed though the host does not take their platform or engines, which pnpm warns of */
  incompatible: number;
  /** The packages fetched, each once; with `sizeEstimateOnly` by version document, with `lazy` as unpacked */
  tarballs: number;
  /** The snapshots a patch is applied to */
  patched: number;
  /** The files written; 0 with `sizeEstimateOnly`, and with `lazy` those unpacked */
  files: number;
  /** Their bytes; with `sizeEstimateOnly`, the sizes of the copies installed */
  bytes: number;
  /** The symlinks */
  links: number;
}

/** A snapshot in the tree, as an SBOM would list it */
export interface PnpmInstalled {
  /** Where its files are, from the lockfile's directory */
  path: string;
  /** The lockfile's snapshot key */
  key: string;
  /** The package's own */
  name: string;
  /** Undefined for a package installed from a directory */
  version: string | undefined;
  /** The sha512 its tarball is held to; undefined for a directory */
  integrity: string | undefined;
  /** The directory a `file:` override installs it from, from the lockfile's (`.` for its own) */
  directory: string | undefined;
  /** The gitHead of its version document, where `metadata` fetched it and it is a full commit id */
  commit: string | undefined;
  /** As its version document gives it: the publisher's word, held to no repository */
  repository: string | PackageRepository | undefined;
  homepage: string | undefined;
  bugs: string | PackageBugs | undefined;
  /** Whether `--prod` would leave it out */
  dev: boolean;
  /** Whether optional dependencies alone reach it, as the lockfile records */
  optional: boolean;
  /** The patch applied: pnpm's hash of it, and the path the settings name it by */
  patch: { hash: string; path: string } | undefined;
}

/** The tree built */
export interface PnpmTree {
  /** The one given, the tree mounted into it, or a new one */
  vfs: Vfs;
  stats: PnpmTreeStats;
  /** Each snapshot in the tree, in lockfile order; with the hoisted linker, each copy */
  installed: PnpmInstalled[];
}

/** A snapshot laid out, with its size */
export interface PnpmLaidOut extends PnpmInstalled {
  /** Its version document's dist.unpackedSize, or a directory's files' bytes */
  size: number | undefined;
}

/** With `sizeEstimateOnly`: a new Vfs of the tree's directories and links */
export interface PnpmLayout {
  vfs: Vfs;
  stats: PnpmTreeStats;
  installed: PnpmLaidOut[];
}

/** With `lazy`: a new Vfs of the tree's directories and links, which `unpack` writes packages into */
export interface PnpmLazyTree extends PnpmTree {
  /**
   * Unpack the packages at `paths`, as `installed` lists them
   *
   * Each is unpacked once, however often asked for, and whole or not at all. One refused rejects this call
   * and each later one asking for it, as the full tree is refused; a path with no package is a TypeError.
   *
   * @returns Their entries in that order, now with what each version document says
   */
  unpack(paths: Iterable<string>): Promise<PnpmInstalled[]>;
}

/**
 * Build the node_modules tree `pnpm install --frozen-lockfile --ignore-scripts` makes with `host.pnpm`
 *
 * Rooted at the lockfile's directory, with relative links, a `link:` one to a directory the tree does not
 * hold. No .bin is written, nor pnpm's state. The lockfile is held to the settings and to each project's
 * package.json as a frozen install holds it, and each package to the lockfile. A lockfile of 13.0
 * (`lockfile.format: v13`) is refused where it records a directory's package.json, which pnpm checks its
 * own way.
 *
 * @param options - The files, the host, and how to build
 * @returns The tree, its counts, and the snapshots installed
 * @throws DeptreeError, naming where; TypeError for options of the wrong type
 */
export function buildPnpmTree(options: PnpmLayoutOptions): Promise<PnpmLayout>;
export function buildPnpmTree(options: PnpmLazyOptions): Promise<PnpmLazyTree>;
export function buildPnpmTree(options: PnpmTreeOptions): Promise<PnpmTree>;

/**
 * The directories of the projects pnpm finds, by which buildPnpmTree takes their package.json given
 *
 * @returns `.` first, then each other project's directory
 * @throws DeptreeError where pnpm refuses the workspace, or this cannot find its projects as pnpm does
 */
export function findPnpmProjects(options: PnpmProjectsOptions): string[];

/** What anything here is refused with */
export class DeptreeError extends Error {
  constructor(detail: string, where?: string, options?: { cause?: unknown });
  /**
   * What the refusal is about, which the message leads with: `pnpm-workspace.yaml: nodeLinker`,
   * `.npmrc:3: node-linker`, a package's key; undefined for the call as a whole
   */
  where: string | undefined;
}
