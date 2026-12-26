/**
 * The asset extensions a React Native project builds with, its Metro config read without being run
 *
 * ```js
 * import { readMetroAssetExts } from '@preventive/rn/asset-exts.js'
 * ```
 *
 * @module @preventive/rn/asset-exts.js
 */

/**
 * Metro's default asset extensions, then those the project adds
 *
 * The additions are rn.config.json's `assetExts` where it has them, with no Metro config read; else those
 * the Metro config adds. No Metro config (none at metro.config.js, or `metroConfig: false`) means Metro's
 * defaults alone.
 *
 * @throws Error where a config named is not there, the config does not parse, or needs a parser to read and
 *   there is none, or rn.config.json is not one rn-bundle takes
 */
export function readMetroAssetExts(projectRoot: string, options?: {
  /** The Metro config, a path from `projectRoot` (default: rn.config.json's `metroConfig`, else metro.config.js) */
  file?: string | null;
  /** oxc-parser, to read the config (default: the project's, else rn's); null reads it as `scanMetroAssetExts` does */
  oxc?: { parseSync(filename: string, source: string, options?: object): { program: object; errors?: readonly { message: string }[] } } | null;
}): string[];
