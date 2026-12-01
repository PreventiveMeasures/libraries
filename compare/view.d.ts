/**
 * What a view of changes needs, as `@preventive/compare` gives it, without what pairs files or finds the root
 *
 * ```js
 * import { lineBlocks, pairLines, wordRanges } from '@preventive/compare/view.js'
 * ```
 *
 * For a view whose files are paired elsewhere, a server's say: it loads none of the pairing.
 *
 * @module @preventive/compare/view.js
 */

export {
  hidesMixedWhitespace,
  layoutDir,
  lineBlocks,
  pairLines,
  renameParts,
  rootLabel,
  wordRanges,
} from './compare.js';
export type { Layout, Root } from './compare.js';
