/**
 * The dependencies folder `soldeer install` makes from a soldeer.lock, built in memory
 *
 * ```js
 * import { buildSoldeerTree } from '@preventive/deptree/soldeer.js'
 * ```
 *
 * Each zip is held to the lockfile's sha256, and each git dependency fetched from GitHub by its commit.
 * Whatever Soldeer would install otherwise, or this cannot build exactly, is refused with a DeptreeError, a
 * LockfileError or a TomlError saying where.
 *
 * @module @preventive/deptree/soldeer.js
 */

import type { Client } from '@preventive/upstream/github.js';
import type { NodeType, Vfs } from '@preventive/vfs';

export { LockfileError, TomlError } from '@preventive/lockfile/soldeer.js';

/**
 * Sets the directory `@preventive/upstream` caches zips and GitHub's tarballs in: `setCacheDir()` its default,
 * `false` none, as until set
 *
 * Soldeer's own folders are never read.
 */
export { setCacheDir } from '@preventive/upstream/npm.js';

/** The machine Soldeer would install on; Windows is refused */
export interface SoldeerHost {
  /** The Soldeer that installs, alone or as `forge soldeer`: 0.12.0 */
  soldeer: string;
  /** As Node names it, such as `linux` */
  os: string;
}

/**
 * The project's root, by paths from `/`: a Vfs, or anything with these methods; nothing is written to it
 *
 * Each method throws an error whose `code` is ENOENT, ENOTDIR or ELOOP for a path that leads nowhere.
 */
export interface SoldeerProject {
  readdir(path: string): string[];
  lstat(path: string): { type: NodeType };
  stat(path: string): { type: NodeType };
  readFile(path: string): Uint8Array;
}

/** What both ways of giving the files take */
interface SoldeerTreeCommon {
  host: SoldeerHost;
  /**
   * A Vfs to mount the tree into, at the project's root, beside what it holds (default: a new one)
   *
   * One holding a `dependencies` is refused before anything is fetched, and a refusal leaves it as it was.
   */
  vfs?: Vfs;
  /** From upstream's `createClient`, for each git dependency; a TypeError where one needs it and it is missing */
  github?: Client;
}

/** The files given as text */
export interface SoldeerTreeGiven extends SoldeerTreeCommon {
  /** soldeer.lock */
  lockfile: string;
  /** foundry.toml */
  foundry?: string;
  /** soldeer.toml, read only without `foundry` */
  soldeer?: string;
  project?: undefined;
}

/** The files read from `project`, as Soldeer reads them; none of them may be given */
export interface SoldeerTreeRead extends SoldeerTreeCommon {
  lockfile?: undefined;
  foundry?: undefined;
  soldeer?: undefined;
  project: SoldeerProject;
}

/**
 * The files an install reads, given as text or read from `project`
 *
 * The config is foundry.toml, which needs a `[dependencies]` table, or where there is no foundry.toml,
 * soldeer.toml. Each dependency has to have its lockfile entry, and each entry a dependency.
 */
export type SoldeerTreeOptions = SoldeerTreeGiven | SoldeerTreeRead;

/** What was installed */
export interface SoldeerTreeStats {
  /** Dependencies installed, each a zip or a tarball fetched */
  dependencies: number;
  /** Files written */
  files: number;
  /** Bytes written */
  bytes: number;
  /** Symlinks, which git dependencies alone have: a zip's are written as files */
  links: number;
}

/** A dependency from Soldeer's registry */
export interface SoldeerInstalledZip {
  /** `dependencies/<name>-<version>`, from the project's root */
  path: string;
  name: string;
  version: string;
  /** The hex sha256 its zip is held to */
  checksum: string;
}

/** A dependency from a git repository */
export interface SoldeerInstalledGit {
  /** `dependencies/<name>-<version>`, from the project's root */
  path: string;
  /** The config's */
  name: string;
  /** The config's */
  version: string;
  /** The repository's URL, as the lockfile has it */
  git: string;
  /** The commit, as the lockfile has it */
  rev: string;
  /** `rev` again, as the other trees name a commit */
  commit: string;
}

/** A dependency as an SBOM would list it */
export type SoldeerInstalled = SoldeerInstalledZip | SoldeerInstalledGit;

/** The tree built */
export interface SoldeerTree {
  /** The one given, the tree mounted into it, or a new one */
  vfs: Vfs;
  stats: SoldeerTreeStats;
  /** In the lockfile's order */
  installed: SoldeerInstalled[];
}

/**
 * Build the dependencies folder `soldeer install` makes, with `host.soldeer`, in a project with no
 * dependencies folder yet: `dependencies/<name>-<version>` for each dependency, and nothing else
 *
 * What Soldeer writes beside it (the lockfile again, remappings, foundry.toml's libs) is not written. A zip
 * is fetched from Soldeer's registry and extracted as Soldeer extracts it; a git dependency is fetched from
 * GitHub by `github`, as the tarball of its commit, and written as git checks it out.
 *
 * @param options - The files and where to build
 * @returns The tree, what it holds, and its dependencies
 * @throws DeptreeError, LockfileError or TomlError saying where; TypeError for options of the wrong type
 */
export function buildSoldeerTree(options: SoldeerTreeOptions): Promise<SoldeerTree>;

/** A refusal */
export class DeptreeError extends Error {
  constructor(detail: string, where?: string, options?: { cause?: unknown });
  /** What it is about, such as `dependencies["forge-std"]`, which the message leads with; undefined for the call */
  where: string | undefined;
}
