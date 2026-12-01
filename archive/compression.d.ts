/**
 * Bytes through the platform's `CompressionStream` and `DecompressionStream`, whole
 *
 * ```js
 * import { compress, decompress, supports } from '@preventive/archive/compression.js'
 * ```
 *
 * @module @preventive/archive/compression.js
 */

import { ArchiveError } from './src/error.js';

export { ArchiveError };

/** Options for `compress()` and `decompress()` */
export interface Options {
  /** Most bytes of output; past it, rejects with `limited` set (default: no limit) */
  limit?: number;
}

/**
 * Whether this runtime can both compress and decompress a format
 *
 * @param format - `'gzip'`, `'deflate'` and `'deflate-raw'` are everywhere, `'brotli'` on some runtimes
 */
export function supports(format: string): boolean;

/**
 * Compress bytes
 *
 * @param format - A `CompressionStream` format; one the runtime lacks rejects with the platform's error
 */
export function compress(bytes: Uint8Array, format: string, options?: Options): Promise<Uint8Array>;

/**
 * Decompress bytes
 *
 * Zeros after gzip's last member are passed over as padding, as gzip(1) does; nothing else after the end is.
 *
 * @param format - A `DecompressionStream` format; one the runtime lacks rejects with the platform's error
 */
export function decompress(bytes: Uint8Array, format: string, options?: Options): Promise<Uint8Array>;

/** What `compress()` and `decompress()` reject with where the stream fails or the output passes `limit` */
export class CompressionError extends ArchiveError {
  constructor(detail: string, options: { bytes: Uint8Array; limited?: boolean; cause?: unknown });
  /** The output made before the failure */
  bytes: Uint8Array;
  /** The platform's error, unless `limited` */
  cause: unknown;
}
