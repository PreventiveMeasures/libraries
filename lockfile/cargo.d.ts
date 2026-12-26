/**
 * Cargo.lock, Cargo.toml and cargo's config, read and linked as cargo resolves them
 *
 * ```js
 * import { parseCargoConfig, parseCargoLock, parseCargoManifest } from '@preventive/lockfile/cargo.js'
 * import { linkCargo, parseCargoChecksum, readCargoVendor } from '@preventive/lockfile/cargo.js'
 * import { matchCargoPlatform, patchesCargoSource, resolveCargoFeatures } from '@preventive/lockfile/cargo.js'
 * import { LockfileError, TomlError } from '@preventive/lockfile/cargo.js'
 * ```
 *
 * Nothing here reads a filesystem: each function takes texts, or what another made of them. Each throws a
 * TomlError where a text is not TOML, a LockfileError where it is but is not read here, or would be read
 * two ways (`where` says where, the message what), and a TypeError for anything but what it takes.
 *
 * Every Record has a null prototype, and is in the file's order. A package goes by its key, as a
 * Cargo.lock names it in full: `name version` for a path package, `name version (source)` for any other.
 *
 * @module @preventive/lockfile/cargo.js
 */

export { LockfileError } from './pnpm.js';
export { TomlError } from './toml.js';

export interface CargoLockPackage {
  name: string;
  /** SemVer, exactly */
  version: string;
  /**
   * `registry+URL`, `sparse+URL`, or `git+URL` with any `?branch=`, `?tag=` or `?rev=` asked for, then `#`
   * and the commit; undefined for a path package, of the workspace or a path dependency of it
   */
  source: string | undefined;
  /** The sha256 of a registry package's .crate; undefined for a git or path package */
  checksum: string | undefined;
  /** The keys of the packages it depends on, of every kind and platform */
  dependencies: string[];
}

export interface CargoLockfile {
  version: 3 | 4;
  packages: Record<string, CargoLockPackage>;
  /** [[patch.unused]]: what the workspace's [patch] offers that nothing takes */
  unusedPatches: { name: string; version: string; source: string | undefined; checksum: string | undefined }[];
}

/**
 * Where a dependency comes from: crates.io is `registry` with neither a registry nor an index named; a
 * path is as written, from the manifest's directory, or the workspace root's where inherited
 */
export type CargoSource =
  | { type: 'registry'; registry: string | undefined; index: string | undefined }
  | { type: 'git'; url: string; branch: string | undefined; tag: string | undefined; rev: string | undefined }
  | { type: 'path'; path: string };

/** What one entry of a dependency table says */
export interface CargoDependencySpec {
  /** The package's name: `package = ...`, or the entry's name */
  package: string;
  /** The version requirement, as written */
  version: string | undefined;
  source: CargoSource;
  optional: boolean;
  defaultFeatures: boolean;
  features: string[];
}

export interface CargoDependency extends CargoDependencySpec {
  /** The name the package goes by here, which features name it by */
  name: string;
  kind: 'normal' | 'dev' | 'build';
  /** The platform of its [target.<platform>] table, as written: a target's name or `cfg(...)` */
  target: string | undefined;
  /** From [workspace.dependencies], with this entry's features added */
  inherited: boolean;
}

export interface CargoPackage {
  name: string;
  /** `0.0.0` where none is given */
  version: string;
  edition: '2015' | '2018' | '2021' | '2024';
  /** As [package] gives it; the workspace root's decides */
  resolver: 1 | 2 | 3 | undefined;
  /** The native library it links, which no other package of one graph may */
  links: string | undefined;
  /**
   * Its build script's path from the manifest's directory, as written: `build.rs` for `build = true`, false
   * for `build = false`, undefined where neither is given (build.rs, if a filesystem has it)
   */
  build: string | false | undefined;
  /**
   * Cargo's feature map: [features] as written, and a feature for each optional dependency no `dep:` names
   * and no feature is named after, which turns it on (`name = ["dep:name"]`)
   */
  features: Record<string, string[]>;
  /** Of every kind and platform */
  dependencies: CargoDependency[];
  /**
   * Its library's name, `[lib] name` or the package's with `-` as `_`, and its path from the manifest's
   * directory, as written, undefined where none is given (src/lib.rs, if a filesystem has it); only a
   * filesystem says whether there is a library at all
   */
  lib: { name: string; path: string | undefined };
  /** Whether its library is a proc-macro */
  procMacro: boolean;
  /** Whether its library, an example, a test or a bench is a proc-macro */
  procMacroTarget: boolean;
}

export interface CargoWorkspace {
  members: string[];
  exclude: string[];
  defaultMembers: string[] | undefined;
  resolver: 1 | 2 | 3 | undefined;
  /** [workspace.package], as written, for members to inherit */
  package: Record<string, unknown>;
  dependencies: Record<string, CargoDependencySpec>;
}

export interface CargoManifest {
  /** Undefined for a virtual manifest, which has only [workspace] */
  package: CargoPackage | undefined;
  workspace: CargoWorkspace | undefined;
  /** [patch.<registry or URL>], by the name each is patched under */
  patch: Record<string, Record<string, CargoDependencySpec>>;
}

export interface CargoConfig {
  /** [patch.<registry or URL>], by the name each is patched under */
  patch: Record<string, Record<string, CargoDependencySpec>>;
}

export interface CargoChecksum {
  /** The sha256 of the .crate it was unpacked from; undefined for a copy of a git checkout */
  checksum: string | undefined;
  /** As `CargoVendored`'s */
  files: Record<string, string>;
}

export interface CargoVendored {
  directory: string;
  /** The sha256 of each file, by its path within the directory, which cargo checks before it builds */
  files: Record<string, string>;
}

export interface CargoLinkedDependency extends CargoDependency {
  /**
   * The key of the package it is, among the lockfile's edges from this one; undefined where none or more
   * than one could be, and for a dev-dependency of a package outside the workspace, which no build has
   */
  resolved: string | undefined;
  /**
   * Whether the lockfile has it, as cargo's resolve with every member's every feature on turns it on; an
   * optional dependency nothing turns on is not
   */
  active: boolean;
}

export interface CargoGraphPackage {
  name: string;
  version: string;
  source: string | undefined;
  checksum: string | undefined;
  manifest: CargoPackage;
  dependencies: CargoLinkedDependency[];
}

export interface CargoGraph {
  /**
   * The workspace's: [workspace]'s, the root package's, or its edition's (1 before 2021, 2 for 2021, 3 for
   * 2024); 1 for a virtual workspace that names none
   */
  resolver: 1 | 2 | 3;
  /** The root package's key; undefined for a virtual workspace */
  root: string | undefined;
  members: string[];
  packages: Record<string, CargoGraphPackage>;
}

/**
 * A platform as `rustc -vV` names it, with the cfgs that hold on it, as `rustc --print cfg` prints them
 *
 * One may be known in part: `name` undefined where unknown, and `decides` the names of the cfgs `cfg`
 * lists every value of (default: all). A table for a platform by name, where `name` is undefined, or by a
 * `cfg(...)` that what is undecided could turn either way, is undecided.
 */
export interface CargoPlatform {
  name: string | undefined;
  cfg: string[];
  decides?: string[];
}

/** The flags of a cargo command */
export interface CargoCommand {
  /** `-p`: the keys of the members built; all of `graph.members` for `--workspace` */
  packages: string[];
  /** `--features`, as given; cargo's rules hand them out among the members */
  features?: string[];
  /** `--all-features` */
  allFeatures?: boolean;
  /** `--no-default-features` */
  noDefaultFeatures?: boolean;
  /**
   * The key of the member cargo runs in, which resolver 1 with a root package gives `--features` to
   * (default: the root package); it is resolved whether it is built or not
   */
  current?: string;
  /** Whether a dev target is built: `cargo test`, `--all-targets` */
  dev?: boolean;
}

/**
 * A command and what it builds for: `targets` (each a `--target`) default to the host, and `'all'` reads
 * every platform at once, as `cargo metadata` does, and needs no host
 *
 * Where a platform is known in part, `undecided` is needed: `'on'` takes an undecided table as on, for
 * what a build may turn on, and `'off'` as off, for what it turns on for certain.
 */
export type CargoBuild = CargoCommand & (
  | { host: CargoPlatform; targets?: CargoPlatform[]; undecided?: 'on' | 'off' }
  | { host?: CargoPlatform; targets: 'all' }
);

/**
 * Read a Cargo.lock of `version = 3` or `4`, as cargo 1.53 and later write it
 *
 * Refuses versions 1, 2 and 5, a field or table this reader does not know, a source other than a
 * registry, a sparse registry or git at a commit, and a lockfile cargo would read one way of two: a package
 * listed twice, a dependency that names no package or could be either of two, a package no path package
 * reaches.
 */
export function parseCargoLock(text: string): CargoLockfile;

/**
 * Read a Cargo.toml for what resolution takes of it
 *
 * Refuses what cargo reads and this does not (cargo-features, [replace], artifact dependencies, path
 * bases, what only a nightly cargo takes), a key cargo does not know, and what cargo refuses of a manifest
 * without a filesystem. [badges], [lints], [profile], [[bin]] and metadata are not looked into.
 *
 * @param workspace - The workspace root's manifest, for a member that inherits from it; a root inherits
 *   from its own [workspace]
 */
export function parseCargoManifest(text: string, workspace?: CargoManifest): CargoManifest;

/**
 * Read cargo's config files for what resolution takes of them: [patch], which cargo reads beside the
 * root manifest's
 *
 * They are merged as cargo merges them; a table or array against another kind of value is refused. The
 * rest is not read: [source] changes where a package is fetched from, not what the lockfile names it by.
 * Nor is `include` followed, which cargo 1.94 and later do: a [patch] in a file one names is read only
 * where `texts` has the file.
 *
 * @param texts - The closest to where cargo runs first: `.cargo/config.toml` there, then in each directory
 *   up, then in cargo's home, with a `--config` value before them all; and after each, the files its
 *   `include` names, the last of them first, each with its own after it
 */
export function parseCargoConfig(texts: string[]): CargoConfig;

/**
 * Read a vendored copy's `.cargo-checksum.json`, as `readCargoVendor` does
 *
 * Refuses a key given twice, a key but `files`, `package` and `$comment`, a path out of the directory, and
 * a checksum that is not a sha256.
 */
export function parseCargoChecksum(text: string): CargoChecksum;

/**
 * Which vendored copy is which package, as cargo's directory source finds it: by the name and version in
 * its Cargo.toml, not by the directory's name
 *
 * Every package of the lockfile but a path one must be there, with the lockfile's checksum, as cargo
 * checks. Two directories of one version of one package are refused; more than the lockfile needs are not.
 *
 * @param vendor - By directory, every one cargo reads (each not starting with `.` that holds a
 *   Cargo.toml): the texts of its Cargo.toml and its `.cargo-checksum.json`
 * @returns By package key; a dependent uses the copy of its `resolved` key in `linkCargo`'s graph
 */
export function readCargoVendor(
  lock: CargoLockfile,
  vendor: Record<string, { manifest: string; checksum: string }>
): Record<string, CargoVendored>;

/**
 * The lockfile's graph, each package's manifest laid over it: every dependency declared, with the package
 * the lockfile resolves it to
 *
 * Cargo ties a declaration to a package by name, version requirement and source, [patch] aside; so does
 * this. A lockfile out of date with its manifests is refused (a declaration two packages could be, one
 * resolved where cargo would not, an edge no declaration is, a package no member reaches, a [patch] that
 * does not agree), and so is what cargo refuses, such as two members of one name, two packages linking
 * one native library, or a feature asked of a package that has none of the name.
 *
 * @param manifests - By key, one for every package of the lockfile: a member's own, a vendored package's
 *   from its directory
 * @param options - `workspace` the root's manifest; `members` the members' keys, which the lockfile
 *   resolves with every feature on, dev-dependencies and all; `config` cargo's, whose [patch] cargo reads
 *   with the root's
 */
export function linkCargo(
  lock: CargoLockfile,
  manifests: Record<string, CargoManifest>,
  options: { workspace: CargoManifest; members: string[]; config?: CargoConfig }
): CargoGraph;

/**
 * The features a build turns on, by cargo's feature resolver: what `cargo build` with these flags compiles
 * each package with, for the target and for the host (build scripts, proc-macros and what they depend on)
 *
 * Resolver 2 and 3 keep the two apart, and turn nothing on for a platform not built for, or for
 * dev-dependencies where no dev target is built; resolver 1 unifies it all. Where only a filesystem would
 * tell which targets a package has, it is taken to have them: a proc-macro member is listed for the target
 * too, and a build-dependency though there may be no build script.
 *
 * @returns By key, each package the build reaches: its features, sorted, for the target (`normal`) and
 *   for the host, undefined where it is not built so
 * @throws LockfileError where cargo refuses to build, as of a crate that depends on one package by two names
 */
export function resolveCargoFeatures(
  graph: CargoGraph,
  build: CargoBuild
): Record<string, { normal: string[] | undefined; host: string[] | undefined }>;

/**
 * Whether a [target.<platform>] table is for `platform`, as `resolveCargoFeatures` decides it
 *
 * @returns A function of the table's platform, as written: undefined where what `platform` leaves
 *   undecided could make it either; it throws a LockfileError for one cargo does not read
 * @throws LockfileError for a line of `cfg` or a name of `decides` that is not one
 */
export function matchCargoPlatform(platform: CargoPlatform): (target: string) => boolean | undefined;

/**
 * Whether [patch.<key>] patches a dependency of `source`, as `linkCargo` and cargo match them
 *
 * By URL, each made canonical (no trailing `/`, and for all but a `sparse+` one no `.git`, and github.com's
 * in https and lower case), whatever the kind or git reference. `crates-io` and
 * https://github.com/rust-lang/crates.io-index patch crates.io, whichever protocol cargo fetches it by;
 * `sparse+https://index.crates.io` does not. A registry named by name alone is patched by a table of that
 * name alone; a path dependency by none.
 */
export function patchesCargoSource(key: string, source: CargoSource): boolean;
