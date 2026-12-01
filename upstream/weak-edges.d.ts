/**
 * Curated weak loads: file edges to leave out of cycles and default inclusion explanations
 *
 * ```js
 * import { getWeakEdge, weakEdges } from '@preventive/upstream/weak-edges.js'
 * ```
 *
 * @module @preventive/upstream/weak-edges.js
 */

/** A resolved file, identified by its owning package rather than a display path */
export interface WeakEdgeFile {
  /** Exact npm package name, scope included; may be absent for own source */
  package?: string;
  /** Normalized, `/`-separated, relative to the owning package's or own source's root */
  path: string;
  /** Authoritative project ownership, not inferred from a package name or path */
  ownSource?: boolean;
}

/** The files one end of a rule matches */
export interface WeakEdgeSelector {
  /** A package name, or a pattern of them; absent for any package or own source */
  readonly package?: string | RegExp;
  readonly path: RegExp;
}

/** A weak load: an edge from a file `from` matches to one `to` matches */
export interface WeakEdgeRule {
  readonly id: string;
  readonly reason: string;
  readonly from: WeakEdgeSelector;
  readonly to: WeakEdgeSelector;
  /** Match only a `to` of own source */
  readonly ownSourceOnly?: boolean;
}

/** The inventory, frozen */
export const weakEdges: readonly WeakEdgeRule[];

/**
 * The inventory's rule for an edge, or undefined
 *
 * An edge from own source never matches, and a file of own source matches only a selector without `package`.
 * Resolve nested installations to their owning package first: an absolute, unnormalized or nested `node_modules`
 * path matches nothing.
 */
export function getWeakEdge(from: WeakEdgeFile, to: WeakEdgeFile): WeakEdgeRule | undefined;
