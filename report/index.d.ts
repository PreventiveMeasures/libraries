/**
 * Security-scan report parsers and a round-trip markdown writer
 *
 * ```js
 * import { loadFindings, readReport } from '@preventive/report'
 * ```
 *
 * Partial: only what TypeScript callers import is declared here; an export missing here is undeclared, not gone.
 *
 * @module @preventive/report
 */

/**
 * Recognize a report's format and parse it: JSON with a `findings` or `groups` array, then each markdown format
 *
 * @param content - The report's text
 * @returns The report and its format, `'json'` or a markdown format's name; where `data` is null, `reason` says why
 *   in a sentence a caller can show as is
 */
export function readReport(content: string): { data: any, format: string | null, reason: string | null };

/**
 * `readReport`'s format, but `'codex'` for a `.csv` file name, as nothing in a CSV's text says whose it is
 *
 * @returns The format, or null where none recognizes the text
 */
export function detectFormat(content: string, filename?: string): string | null;

/**
 * A report's entries: its `findings`, or a deduplicated dump's `groups`, each a finding or an array of them
 *
 * @returns The entries, or null where `data` is no report
 */
export function reportEntries(data: unknown): unknown[] | null;

/**
 * Read a report and give every finding an id: the whole read path in one call
 *
 * @returns The format, the report and its findings, groups flattened: the report's own objects, severities
 *   normalized and ids filled in; or null where `readReport` reads nothing
 */
export function loadFindings(content: string): Promise<{ format: string, data: unknown, findings: unknown[] } | null>;

/**
 * Normalize each finding's severity and give each without an `id` one derived from its contents, in place
 *
 * Without `crypto.subtle`, a finding is left without one.
 */
export function backfillFindingIds(findings: Record<string, unknown>[]): Promise<void>;

/**
 * Split a Codex Security CSV export into its scans, a report each
 *
 * @returns The scans, each named `<repository>:<scan id>`
 * @throws Error where it cannot read the CSV, a scan of more than one repository among it
 */
export function parseCodexCsvToScans(content: string): { displayName: string, data: { type: string, source: string, findings: unknown[] } }[];

/**
 * Split a generic markdown report, a summary table and a section a finding, into a report a product
 *
 * Findings keep paths from the repository root; a report's `repo.directory` is its findings' common directory.
 *
 * @returns The reports, or null where the text is not in this format
 * @throws Error where it is but holds something unsupported; the message says what
 */
export function parseGenericMarkdownToReports(content: string): { displayName: string, data: { type: string, source: string, product: string, repo: { github: string, directory: string }, findings: any[] } }[] | null;

/**
 * The `owner/name` of a report's `repo.github`, a GitHub URL or a slug, or null
 */
export function reportRepoGithub(data: any): string | null;

/**
 * Where in the repository a report's paths are rooted, as npm's `repository.directory`, cleaned
 *
 * @param repo - A report's `repo`
 * @returns The directory, or `''` for the root and for anything a link would break on
 */
export function repoDirectory(repo: any): string;

/**
 * Copy a report's run fields (`type`, `model`, `think`, `effort`, `exportsMode`) onto a finding that lacks them
 *
 * Null counts as absent. A report with a `source`, one external analyzer's, gives none.
 */
export function inheritReportMeta(finding: Record<string, unknown>, data: Record<string, unknown>): void;

/**
 * Whether a finding is of the app layer: an external scanner's (Claude Security, Codex Security, DeepSec, Piolium,
 * generic markdown), or a revalidation pass's own row
 *
 * @param source - The finding's source, resolved against its report's (default: the finding's `source`)
 */
export function isAppFinding(finding: unknown, source?: unknown): boolean;

/**
 * Set each finding's `isSecurity`: whether any finding in its row, or in a row linked to it, is a security finding
 *
 * @param groups - The rows, each an array of findings
 * @param options - `linkedIds`: the ids an id is linked to
 * @returns Whether any finding's `isSecurity` changed
 */
export function stampSecurityGroups(groups: Record<string, unknown>[][], options?: { linkedIds?: (id: string) => Iterable<string> }): boolean;
