/**
 * Metro's module resolution, as metro-resolver 0.87 resolves in Metro's own context, over any host's files
 *
 * ```js
 * import { createMetroResolver, defaults } from '@preventive/rn/metro-resolver.js'
 * ```
 *
 * No Haste and no scheme resolvers.
 *
 * @module @preventive/rn/metro-resolver.js
 */

/** The files resolution reads, synchronously, by absolute path, links followed; a Vfs from @preventive/vfs is one */
export interface Host {
  isFile(path: string): boolean;
  isDirectory(path: string): boolean;
  realpath(path: string): string;
  readFile(path: string): Uint8Array;
  readdir(path: string): string[];
}

/** Metro's `resolver` config, by Metro's names; `defaults` for what is left out */
export interface MetroResolverOptions {
  /** Default: the disk */
  host?: Host;
  sourceExts?: readonly string[];
  assetExts?: Iterable<string>;
  assetResolutions?: readonly string[];
  mainFields?: readonly string[];
  conditionNames?: readonly string[];
  conditionsByPlatform?: Readonly<Record<string, readonly string[]>>;
  /** Try `.native` files after the platform's, as Metro always does and Expo does not on web (default: true) */
  preferNativePlatform?: boolean;
  /** Absolute paths */
  nodeModulesPaths?: readonly string[];
  /** Absolute paths, each read by name at each lookup, as Metro reads them, so a Proxy works too */
  extraNodeModules?: Readonly<Record<string, string>> | null;
  disableHierarchicalLookup?: boolean;
  /**
   * Metro's unstable_enablePackageExports: whether a package's `exports` are read, its `imports` being read
   * either way (default: true, as from Metro 0.82)
   */
  packageExports?: boolean;
  /**
   * A metro-resolver module, 0.81 or later, to resolve with in place of the built-in one, such as the
   * project's own for its Metro's exact rules
   */
  metroResolver?: { resolve(context: object, specifier: string, platform: string | null): Resolution } | null;
  /** A Metro config's resolver.resolveRequest, which `metroResolver` runs for each request; needs `metroResolver` */
  resolveRequest?: ((context: object, specifier: string, platform: string | null) => Resolution) | null;
  /** Whether the bundle is a dev one, as Metro's context has it */
  dev?: boolean;
}

/** What a resolution is for */
export interface ResolveOptions {
  platform?: string | null;
  isESMImport?: boolean;
}

/**
 * metro-resolver's Resolution, by real paths
 *
 * An asset's module is made from the first of its `filePaths`, its lowest scale.
 */
export type Resolution =
  | { type: 'sourceFile'; filePath: string }
  | { type: 'assetFiles'; filePaths: string[] }
  | { type: 'empty' };

/**
 * What `specifier` imported from the file at `originModulePath`, an absolute path, resolves to; null where
 * Metro fails
 *
 * Each result is kept for the resolver's life, and each package.json read once.
 */
export type MetroResolve = (originModulePath: string, specifier: string, options?: ResolveOptions) => Resolution | null;

/** React Native's Metro config defaults, as @react-native/metro-config 0.88 sets them */
export const defaults: Readonly<{
  sourceExts: readonly string[];
  assetExts: readonly string[];
  assetResolutions: readonly string[];
  mainFields: readonly string[];
  conditionNames: readonly string[];
  conditionsByPlatform: Readonly<Record<string, readonly string[]>>;
}>;

/**
 * A resolver
 *
 * @throws TypeError where a path option is not absolute, `metroResolver` has no `resolve`, or `resolveRequest`
 *   comes without `metroResolver`
 */
export function createMetroResolver(options?: MetroResolverOptions): MetroResolve;
