// A report of each product whose format the library reads.

export const CLAUDE_SECURITY = [
  '# Unsafe deserialization in the config loader', '',
  '## Details', 'The loader trusts input.', '',
  '## Evidence',
  '1. [src/config/load.ts:42](https://github.com/acme/app/blob/abc/src/config/load.ts#L42)',
  '   The tainted string reaches `yaml.load` here.', '',
  '## Impact', 'Remote code execution.', '',
  '## Reproduction steps', '1. Write a YAML file.', '2. Run the app.', '',
  '## Recommended fix', 'Use `safeLoad`.', '',
  '---', '**Severity:** critical', '**Status:** Open', '**Category:** insufficient verification of data authenticity',
  '**Repository:** acme/app', '**Branch:** main', '**Date created:** 2026-08-30', '',
  '# A second finding', '', '## Location', '[src/b.ts:7](https://github.com/acme/app/blob/abc/src/b.ts#L7)', '',
  '---', '**Severity:** low', '**Category:** Security', '**Repository:** acme/app',
].join('\n')

export const DEEPSEC = [
  '# Vulnerability Scan Report', '', '## HIGH (1)', '',
  '### Unsafe regex', '',
  '- **File:** `src/x.js`', '- **Lines:** 26, 28', '- **Slug:** unsafe-regex', '- **Confidence:** high', '',
  'A **catastrophic** backtracking pattern.', '',
  '**Recommendation:** Anchor the pattern.', '',
  '## BUG (1)', '', '### A plain bug', '', '- **File:** `src/y.js`', '',
].join('\n')

export const PIOLIUM = [
  '# Security Audit Report: example-project', '', '**Target:** acme/app', '**Commit audited:** deadbeef', '',
  '## Summary of Findings', '',
  '| ID | Title | Severity | PoC Status | Parent |', '|----|-------|----------|------------|--------|',
  '| [C1] | Command injection in the build hook | CRITICAL | executed | -- |', '',
  '## Technical Findings Detail', '',
  '### [C1] Command injection in the build hook',
  '- **Severity:** CRITICAL',
  '- **Summary:** The build hook shells out with an unsanitized branch name.',
  '- **Impact:** Any user who can open a PR gains code execution on CI.',
  '- **Root Cause:** String interpolation into `exec`.',
  '- **Key Code Reference:** src/build/hook.js:142 in runHook()',
  '- **PoC Status:** executed',
  '- **Detailed Report:** piolium/findings/C1-command-injection/report.md', '',
].join('\n')

export const CODEX = [
  'finding_url,repository,repository_url,title,description,severity,status,detected_at,committed_at,author_email,assignee_name,assignee_email,has_patch,configured_scan_id,commit_hash,relevant_paths,resolution_reason',
  'https://example.com/finding/1,alice/widget,https://github.com/alice/widget,A title,"A description, with a comma.",high,open,2026-01-15,2025-12-01,,,,false,scan-uuid:scan-1,abc1234deadbeef,src/main.js,',
  'https://example.com/finding/2,alice/widget,https://github.com/alice/widget,Another,"Line one.\n\nLine two.",low,open,2026-01-16,,,,,false,scan-uuid:scan-1,,src/other.js | src/more.js,',
].join('\n')

export const finding = (extra = {}) => ({
  id: 'f1', file: 'src/a.js', line: '7', severity: 'high',
  description: 'Token comparison is not constant-time.', ...extra,
})

// The smallest document for writeMarkdown with the header a caller usually supplies.
export function doc(groups, extra = {}) {
  return {
    title: 'r',
    reports: [{ name: 'r.json', source: null }],
    view: { bucket: null },
    filters: [],
    counts: { included: groups.length, total: groups.length },
    groups,
    ...extra,
  }
}
