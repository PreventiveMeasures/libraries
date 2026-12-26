/**
 * The vendor directory `cargo vendor` makes from a Cargo.lock, built in memory
 *
 * ```js
 * import { buildCargoTree, findCargoMembers } from '@preventive/deptree/cargo.js'
 * ```
 *
 * Packages come from crates.io alone, each .crate held to the lockfile's checksum. Whatever that cargo would
 * vendor otherwise, or this cannot build exactly, is refused with a DeptreeError, a LockfileError or a
 * TomlError saying where.
 *
 * @module @preventive/deptree/cargo.js
 */

import type { NodeType, Vfs } from '@preventive/vfs';

export { LockfileError, TomlError } from '@preventive/lockfile/cargo.js';

/**
 * Sets the directory `@preventive/upstream` caches .crate files in: `setCacheDir()` its default, `false`
 * none, as until set
 *
 * Cargo's own cache ($CARGO_HOME/registry/cache) is read first, and never written.
 */
export { setCacheDir } from '@preventive/upstream/npm.js';

/** The machine cargo would vendor on; Windows is refused */
export interface CargoHost {
  /**
   * The exact cargo that vendors, 1.94.0 to 1.99.x; from 1.97 each .cargo-checksum.json has a `$comment`, and
   * before 1.99 a 2024 edition member that turns off default features its workspace leaves on is refused
   */
  cargo: string;
  /** As Node names it, such as `linux` */
  os: string;
}

/**
 * The project's root, by paths from `/`: a Vfs, or anything with these methods; nothing is written to it
 *
 * Each method throws an error whose `code` is ENOENT, ENOTDIR or ELOOP for a path that leads nowhere.
 */
export interface CargoProject {
  readdir(path: string): string[];
  lstat(path: string): { type: NodeType };
  stat(path: string): { type: NodeType };
  readFile(path: string): Uint8Array;
}

/** What both ways of giving the files take */
interface CargoTreeCommon {
  host: CargoHost;
  /**
   * A Vfs to mount the tree into, at the project's root, beside what it holds (default: a new one)
   *
   * One holding a `vendor` is refused before anything is fetched, and a refusal leaves it as it was.
   */
  vfs?: Vfs;
}

/** The files given as text */
export interface CargoTreeGiven extends CargoTreeCommon {
  /** Cargo.lock */
  lockfile: string;
  /** Each Cargo.toml cargo reads, and no other, by its directory: `.` for the root, else its path from there */
  manifests: Record<string, string> | Map<string, string>;
  /** .cargo/config.toml */
  config?: string;
  project?: undefined;
}

/** The files read from `project`, as cargo reads them; none of them may be given */
export interface CargoTreeRead extends CargoTreeCommon {
  lockfile?: undefined;
  manifests?: undefined;
  config?: undefined;
  project: CargoProject;
}

/**
 * The files `cargo vendor` reads, given as text or read from `project`
 *
 * The project's root is taken to be the workspace's, with no workspace above it. Of the config, `[patch]` is
 * followed and `paths` and `include` refused; settings from anywhere else are at their defaults.
 */
export type CargoTreeOptions = CargoTreeGiven | CargoTreeRead;

/** What findCargoMembers reads */
export interface CargoMembersOptions {
  project: CargoProject;
  /** `darwin` refuses a member path that names a directory there only in another case, as buildCargoTree does */
  os?: string;
}

/** What was vendored */
export interface CargoTreeStats {
  /** The lockfile's packages */
  packages: number;
  /** Those copied into vendor/, each a .crate fetched */
  vendored: number;
  /** Files written, each .cargo-checksum.json among them */
  files: number;
  /** Bytes written */
  bytes: number;
}

/** A package as an SBOM would list it; all of it the publisher's word, held to no repository */
export interface CargoInstalled {
  /** `vendor/<name>`, or `vendor/<name>-<version>` for all but the greatest version of a name */
  path: string;
  name: string;
  version: string;
  source: string;
  /** The hex sha256 its .crate is held to */
  checksum: string;
  /** The full commit its .cargo_vcs_info.json names, where `cargo package` packed a clean checkout */
  commit: string | undefined;
  /** Its packed Cargo.toml's */
  repository: string | undefined;
  /** Its packed Cargo.toml's */
  homepage: string | undefined;
}

/** The tree built */
export interface CargoTree {
  /** The one given, the tree mounted into it, or a new one */
  vfs: Vfs;
  stats: CargoTreeStats;
  /** In the lockfile's order */
  installed: CargoInstalled[];
}

/**
 * Build the vendor directory `cargo vendor` makes, with `host.cargo` and none of its options, in a project
 * with no vendor directory yet: a directory in vendor/ for each package but path ones, and nothing else
 *
 * The lockfile is held to the manifests, as cargo resolves anew one out of date with them, and each .crate is
 * unpacked as cargo unpacks it, with the .cargo-checksum.json cargo writes.
 *
 * @param options - The files and where to build
 * @returns The tree, what it holds, and its packages
 * @throws DeptreeError, LockfileError or TomlError saying where; TypeError for options of the wrong type
 */
export function buildCargoTree(options: CargoTreeOptions): Promise<CargoTree>;

/**
 * The directories of the members `cargo build --workspace` builds, `project` taken to be the workspace's
 * root; refused as buildCargoTree refuses them, as is a root with no Cargo.toml
 *
 * @returns Each member with a [package], `.` first where the root has one, then in code point order: each
 * directory `workspace.members` takes that `exclude` doesn't, and each path dependency of a member it doesn't;
 * the root alone where `exclude` takes that itself
 * @throws DeptreeError saying where; TypeError for a `project` of the wrong type
 */
export function findCargoMembers(options: CargoMembersOptions): string[];

/** A refusal */
export class DeptreeError extends Error {
  constructor(detail: string, where?: string, options?: { cause?: unknown });
  /** What it is about, such as `crates/a/Cargo.toml`, which the message leads with; undefined for the call */
  where: string | undefined;
}
