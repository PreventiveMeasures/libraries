/**
 * pnpm-lock.yaml, as pnpm 9 to 12 write it, and of 13.0 as pnpm 12 writes it with `lockfile.format: v13`
 *
 * ```js
 * import { LockfileError, packageKeyOf, parsePnpmLockfile, YamlError } from '@preventive/lockfile/pnpm.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order.
 *
 * @module @preventive/lockfile/pnpm.js
 */

export { YamlError } from './yaml.js';

export interface PnpmOptions {
  /**
   * Read pnpm's current lockfile, node_modules/.pnpm/lock.yaml, rather than a pnpm-lock.yaml (default:
   * false): from pnpm 11.28 and 12.7.0, after an install without devDependencies, a snapshot's key there
   * may keep an optional peer whose snapshot is dropped. For a lockfile of 13.0, that copy is YAML in v9's
   * shape, under 13.0, with the directories' `specifiers`.
   */
  current?: boolean;
}

/** A key of `packages`, or `link:` and a directory from the lockfile's */
export type Target = string;

/** A setting at its default is absent */
export interface PnpmSettings {
  autoInstallPeers?: boolean;
  dedupePeers?: boolean;
  excludeLinksFromLockfile?: boolean;
  injectWorkspacePackages?: boolean;
  peersSuffixMaxLength?: number;
  /** Set where pnpm added the `@types` peers packages miss, as optional ones: by default from pnpm 13 */
  addMissingPeerTypes?: boolean;
  /**
   * Recorded in every lockfile of 13.0, and in 9.0 with `lockfile.includeResolutionSettings`; pnpm 13 records
   * no dedupePeerDependents, which it drops
   */
  autoDedupe?: boolean;
  dedupeInjectedDeps?: boolean;
  dedupePeerDependents?: boolean;
  linkWorkspacePackages?: boolean | 'deep';
}

export interface PnpmCatalogEntry {
  specifier: string;
  version: string;
}

export interface PnpmImporter {
  /** What the manifest asks for, by alias, of every kind */
  specifiers: Record<string, string>;
  dependencies: Record<string, Target>;
  devDependencies: Record<string, Target>;
  optionalDependencies: Record<string, Target>;
  /** `injected`: copied rather than linked; `node`: the Node its bins run on */
  dependenciesMeta: Record<string, { injected: boolean; node: string | undefined }>;
  /** The subdirectory linked in its place, unless `linkDirectory` is false */
  publishDirectory: string | undefined;
  linkDirectory: boolean;
}

/** A directory's package.json, by name: each specifier, and the dependencies it injects */
export interface PnpmDirectorySpecifiers {
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  injected: string[];
}

export interface PnpmEnvImporter {
  specifiers: Record<string, string>;
  configDependencies: Record<string, Target>;
  packageManagerDependencies: Record<string, Target>;
}

/**
 * Where a package comes from: `tarball` an http(s) URL or `file:` and a path from the lockfile's
 * directory, undefined for the registry's for its name; `path` a subdirectory within the package;
 * `directory` from the lockfile's, `.` for its own, without the `/` its key may have after a `(` or `)`
 */
export type PnpmResolution =
  | {
    type: 'tarball';
    integrity: string | undefined;
    tarball: string | undefined;
    path: string | undefined;
    gitHosted: boolean;
  }
  | { type: 'git'; repo: string; commit: string; path: string | undefined }
  | { type: 'directory'; directory: string };

/** A snapshot; those of one package share its resolution and manifest fields, as the same objects */
export interface PnpmPackage {
  name: string;
  /** Undefined for a directory */
  version: string | undefined;
  resolution: PnpmResolution;
  /** Where patched: the hash patchedDependencies gives it, by name and version or by name */
  patchHash: string | undefined;
  /** By alias, the peers resolved for this snapshot among them */
  dependencies: Record<string, Target>;
  optionalDependencies: Record<string, Target>;
  /**
   * How it is depended on, by what reaches it from the importers: `dev` only through devDependencies
   * (left out by `--prod`); `optional` only through optional dependencies, devDependencies counting as
   * required (left out by `--no-optional`); `devOptional` only through either (left out by both). In a
   * current lockfile `optional` is of the whole graph still; in the env document, all are false.
   */
  dev: boolean;
  optional: boolean;
  devOptional: boolean;
  transitivePeerDependencies: string[];
  engines: Record<string, string>;
  /** Absent means any */
  os: string[] | undefined;
  /** Absent means any */
  cpu: string[] | undefined;
  /** Absent means any */
  libc: string[] | undefined;
  /** Never set from a lockfile of 13.0, which keeps none */
  deprecated: string | undefined;
  hasBin: boolean;
  /** true means all */
  bundledDependencies: string[] | true | undefined;
  peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional: boolean }>;
  /**
   * A directory's, in a lockfile of 13.0: what its package.json declared when the lockfile was written,
   * which pnpm holds a frozen install to; undefined where pnpm recorded none
   */
  specifiers: PnpmDirectorySpecifiers | undefined;
}

export interface PnpmLockfile {
  lockfileVersion: '9.0' | '13.0';
  settings: PnpmSettings;
  /** By catalog, then by name */
  catalogs: Record<string, Record<string, PnpmCatalogEntry>>;
  /** By selector, `foo`, `foo@1` or `bar>foo`: what to install instead */
  overrides: Record<string, string>;
  /**
   * By selector, `foo@1.0.0` or `foo` (a range is refused): `path` from the lockfile's directory, absent
   * from pnpm 11 and in 13.0
   */
  patchedDependencies: Record<string, { hash: string; path: string | undefined }>;
  /** Set where packageExtensions rewrote manifests: then a package's dependencies may not be what it publishes */
  packageExtensionsChecksum: string | undefined;
  /** Set where a pnpmfile rewrote manifests: then a package's dependencies may not be what it publishes */
  pnpmfileChecksum: string | undefined;
  ignoredOptionalDependencies: string[];
  /** By package key, publish times, with `resolution-mode=time-based` */
  time: Record<string, string>;
  /** By directory from the lockfile's, `.` for its own */
  importers: Record<string, PnpmImporter>;
  /** By snapshot key: a package with two sets of peers is two entries */
  packages: Record<string, PnpmPackage>;
}

/** The env document, of config dependencies and the package manager a project pins */
export interface PnpmEnvLockfile {
  lockfileVersion: '9.0';
  importers: { '.': PnpmEnvImporter };
  packages: Record<string, PnpmPackage>;
}

/**
 * The file's documents: the env one pnpm 11 and later write first, in v9 whatever the project's is in, and
 * the project's; either may be absent
 */
export interface PnpmLockfileFile {
  lockfile: PnpmLockfile | undefined;
  env: PnpmEnvLockfile | undefined;
}

/**
 * Read a pnpm-lock.yaml of `lockfileVersion: '9.0'`, or of `'13.0'`, which pnpm writes in JSON
 *
 * A lockfile of 13.0 comes back as the v9 one pnpm installs from: keyed alike, each snapshot by its peers,
 * as pnpm 12.23 and later read it. Only the format's latest variant is read; an earlier one, which records
 * no resolution settings, is refused. Its importers keep `injected` alone of their dependenciesMeta.
 *
 * Asynchronous, as a peer suffix too long to write in a key of 13.0 is hashed with WebCrypto.
 *
 * @throws YamlError for YAML or JSON pnpm would not write; LockfileError for what this reader does not know,
 *   or a lockfile that contradicts itself; TypeError for anything but a string, or bad options (all as
 *   rejections)
 */
export function parsePnpmLockfile(text: string, options?: PnpmOptions): Promise<PnpmLockfileFile>;

/**
 * The key in `packages` of a snapshot key, its patch hash and peers dropped
 *
 * `react-dom@18.2.0(react@18.2.0)` is `react-dom@18.2.0`.
 *
 * @throws TypeError for anything but a string
 */
export function packageKeyOf(key: string): string;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /** The message without the `where` it leads with. */
  detail: string;
  /**
   * A path, `packages["q@1.5.1"].resolution`, under `env` for the env document, which the message leads
   * with; undefined for the file as a whole. In a lockfile of 13.0, a path into the file as 13.0 lays it
   * out: `projects` for `importers`, `settings.catalogs` and the like, a snapshot by its package's entry.
   */
  where: string | undefined;
}
