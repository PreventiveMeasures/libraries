/**
 * Where `react-native bundle --assets-dest` and `--asset-catalog-dest` put a bundle's assets, as React
 * Native 0.88's CLI does, as data
 *
 * ```js
 * import { assetCatalogFiles, assetDestPath, assetsDestFiles, filterPlatformAssetScales } from '@preventive/rn/assets-dest.js'
 * ```
 *
 * @module @preventive/rn/assets-dest.js
 */

import type { AssetData } from './metro-assets.js';

/** What placing an asset reads of its AssetData */
export type DestAsset = Pick<AssetData, 'httpServerLocation' | 'name' | 'type' | 'scales' | 'files'>;

/** The scales copied for the platform: on iOS 1x to 3x, or one other where it has none of those; all elsewhere */
export function filterPlatformAssetScales(platform: string, scales: readonly number[]): number[];

/** Where the asset's file at `scale` goes, a path from the assets directory */
export function assetDestPath(asset: Omit<DestAsset, 'scales' | 'files'>, scale: number, platform: string): string;

/**
 * The files `--assets-dest` writes, each a copy of `src` or the `contents` given, at `dest` from the assets
 * directory
 *
 * For Android, `raw/keep.xml` is one. A file reached twice goes where it is last sent.
 */
export function assetsDestFiles(
  assets: readonly DestAsset[],
  platform: string
): Array<{ src: string; dest: string } | { dest: string; contents: string }>;

/** iOS's asset catalog: the files of its PNG and JPEG assets, at `dest` from RNAssets.xcassets, and the rest */
export function assetCatalogFiles<Asset extends DestAsset>(assets: readonly Asset[]): {
  files: Array<{ src: string; dest: string } | { dest: string; contents: string }>;
  rest: Asset[];
};
