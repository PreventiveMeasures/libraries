/**
 * The edges of Metro's output alone, read with no parser
 *
 * ```js
 * import { bundleEdges } from '@preventive/sourcemap/edges-lite.js'
 * ```
 *
 * @module @preventive/sourcemap/edges-lite.js
 */

import type { Edge } from './edges.js';
import type { SourceMap } from './sourcemap.js';

export type { Edge } from './edges.js';

/**
 * `edges.js`'s `bundleEdges` for a Metro bundle or map alone
 *
 * @throws Error for any other bundle or map, and where `edges.js`'s throws
 */
export function bundleEdges(map: SourceMap, code?: string | null): { edges: Edge[] };
