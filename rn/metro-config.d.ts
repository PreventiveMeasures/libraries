/**
 * The asset extensions a metro.config.js adds, read off its source without running it
 *
 * ```js
 * import { metroAssetExts, scanMetroAssetExts } from '@preventive/rn/metro-config.js'
 * ```
 *
 * @module @preventive/rn/metro-config.js
 */

/**
 * The extensions a metro.config.js adds to Metro's assetExts, from its ESTree program (oxc-parser's)
 *
 * One the config filters out is still listed.
 */
export function metroAssetExts(program: object): string[];

/**
 * The same from its source, where it names assetExts only as
 * `assetExts: [...defaultConfig.resolver.assetExts, 'riv']`; else null, for `metroAssetExts` to read
 */
export function scanMetroAssetExts(source: string): string[] | null;
