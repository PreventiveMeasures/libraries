/**
 * A React Native project's assets as Metro 0.87 finds and builds them
 *
 * ```js
 * import { assetData, assetModule, assetRecord, isAssetFile } from '@preventive/rn/metro-assets.js'
 * ```
 *
 * @module @preventive/rn/metro-assets.js
 */

import type { Host } from './metro-resolver.js';

/** Where and for which platform an asset is read */
export interface AssetOptions {
  /** Takes the asset's `.<platform>` files over its others, where it has any */
  platform?: string | null;
  /** Default: the disk */
  host?: Host;
}

/** Metro's AssetData, with no asset data plugins */
export interface AssetData {
  __packager_asset: true;
  /** The asset's directory */
  fileSystemLocation: string;
  /** `publicPath` and the directory of `urlPath` */
  httpServerLocation: string;
  /** At 1x, or undefined for an asset that is not an image */
  width: number | undefined;
  height: number | undefined;
  /** Smallest first */
  scales: number[];
  /** One per scale */
  files: string[];
  /** MD5 of the files' contents, hex */
  hash: string;
  /** The file name without its scale, platform suffix or extension */
  name: string;
  /** The extension */
  type: string;
}

/** Whether the file name ends in `.<ext>` for one of `assetExts` (default: Metro's) */
export function isAssetFile(filePath: string, assetExts?: Iterable<string>): boolean;

/**
 * The asset's files and their scales, smallest first: the platform's own where it has any
 *
 * @throws Error where the asset has no file
 */
export function assetRecord(assetPath: string, options?: AssetOptions): { files: string[]; scales: number[] };

/**
 * The asset's AssetData
 *
 * @throws Error where the asset has no file, or an image's size cannot be read
 */
export function assetData(assetPath: string, options: AssetOptions & {
  /** The asset's path below `publicPath`, posix */
  urlPath: string;
  /** Default: `/assets` */
  publicPath?: string;
}): AssetData;

/**
 * The source of the module registering the asset with the asset registry at `assetRegistryPath`
 *
 * React Native's is `react-native/Libraries/Image/AssetRegistry` up to 0.86, `react-native/asset-registry`
 * on 0.87 and later.
 */
export function assetModule(data: AssetData, assetRegistryPath: string): string;
