/**
 * Advisories on packages' versions, from npm's registry, OSV, Packagist, ruby-advisory-db and packages' repositories
 *
 * ```js
 * import { advisories } from '@preventive/upstream/advisories.js'
 * ```
 *
 * @module @preventive/upstream/advisories.js
 */

import type { Client, RepoName } from './github.js';
import type { CacheStore } from './npm.js';

export { HttpError } from './npm.js';
export type { CacheStore } from './npm.js';

/** purl's package types, and `ruby` for Ruby interpreters */
export type Ecosystem =
  | 'npm'
  | 'cargo'
  | 'composer'
  | 'gem'
  | 'ruby'
  | 'pypi'
  | 'swift'
  | 'cocoapods'
  | 'soldeer'
  | 'github';

/** A package, and the versions of it to look up */
export interface Package {
  ecosystem: Ecosystem;
  /**
   * As its lockfile names it: a pod by its root (`Firebase`), a Swift package by its repository in any case
   * (`github.com/vapor/vapor`), a `github` package by `owner/name`, a Ruby by its engine (`ruby`, `jruby`)
   */
  name: string;
  /** Its repository, where known, so it need not be looked up; not for a `github` package */
  github?: RepoName;
  /**
   * As its lockfile writes them, matched by the ecosystem's own rules: a Ruby's as Bundler writes it (`3.3.6p108`);
   * a `github` package's a tag (`v4` its whole line), a branch or a commit
   */
  versions: string[];
  /**
   * A `github` package only: ask its repository alone, its name sent to no other source (OSV)
   *
   * Without it, OSV is asked only of a repository github.com serves without credentials, which is cached a month;
   * any other answer than yes or no from github.com throws.
   */
  internal?: boolean;
}

/** What else `advisories()` asks, and where it caches */
export interface AdvisoryOptions {
  /**
   * Required for `ruby`, `cocoapods`, `soldeer` and `github` packages and for `repoAdvisories`; with it, gems are
   * also checked against ruby-advisory-db
   */
  github?: Client;
  /** Also read advisories each package's repository has published that GitHub hasn't reviewed yet; needs `github` */
  repoAdvisories?: boolean;
  /** Default: `setCacheDir()`'s cache. A store takes its place; `false` still reads it, but writes nothing. */
  cache?: CacheStore | false;
  /**
   * Also return each advisory's full text, as `details`; and for npm, from OSV's record of each GHSA, which this reads
   * anyway, its other ids (`aliases`, `related`), and, where the registry gives no `cvssVector`, the record's and its
   * score
   */
  details?: boolean;
  /**
   * Also ask OSV about npm packages: malware and taken-down releases, which npm's registry has no advisories of
   *
   * Only a package npm serves without a token is asked of OSV; any other answer counts as private.
   */
  osv?: boolean;
  /**
   * Read GitHub's own record of each GHSA OSV reports, or whose record `details` reads, to tell apart the advisories
   * OSV joins as aliases (default: true)
   *
   * With `false`, raw.githubusercontent.com is asked nothing, no row has `related`, and GHSAs OSV joins are one row.
   */
  githubAliases?: boolean;
}

/** One advisory on one package: one row per id, however many sources have it */
export interface Advisory {
  ecosystem: Ecosystem;
  name: string;
  /**
   * npm's registry, OSV, Packagist, ruby-advisory-db or the package's repository (the only source for `cocoapods`
   * and `soldeer`)
   */
  source: 'registry' | 'osv' | 'packagist' | 'rubysec' | 'repository';
  /**
   * By preference RustSec's for a crate, then the GHSA, else its source's (`PYSEC-...`, `MAL-...`, `CVE-...`), or
   * `npm:<id>`
   */
  id: string;
  ghsa?: string;
  url?: string;
  /**
   * Its other ids. npm's registry gives none: with `details` or `osv`, an npm row takes those of OSV's record of its
   * GHSA, as `githubAliases` tells them apart.
   */
  aliases: string[];
  /**
   * Ids of other advisories OSV joins with this GHSA that GitHub's record tells apart, each an advisory of its own,
   * which these versions may not be of; none with `githubAliases: false`
   */
  related?: string[];
  title?: string;
  /** With `details`: its full text, in Markdown */
  details?: string;
  /**
   * `critical`, `high`, `moderate`, `low` or `info`: the worst its sources give, with the records of its advisory
   * whose versions it reports. An OSV record without GitHub's word gives its CVSS vector's rating, else the worst its
   * GHSAs give; `info` for an `unmaintained` one none gives another; none where none gives one.
   */
  severity?: string;
  /**
   * Its CVSS vector's score: its source's, or, for an OSV record with that one vector alone, as the vector's
   * specification computes it, CVSS 4.0's from every metric the vector gives; an npm row's too where it takes that
   * record's vector (see `cvssVector`). Of several sources, the highest scored, with its vector; else one of a record
   * of its advisory whose versions it reports, where it has neither or the same one of the two.
   */
  cvss?: number;
  /**
   * Its CVSS vector, 3.x before 4.0 where a source gives both; `cvss`, where both are given, is its score. npm's
   * registry gives none of an advisory scored in CVSS 4.0 alone: with `details` or `osv`, an npm row takes that of
   * OSV's record of its GHSA, and the score OSV gives it.
   */
  cvssVector?: string;
  /** Of every source, and of each record of its advisory whose versions it reports */
  cwe: string[];
  /**
   * The affected range as its source writes it, where it has one; OSV's as GitHub writes one (`>= 1.0.0, < 1.2.6`),
   * from the first version (RustSec's `0.0.0-0`) as `< 1.2.6`, or `>= 0` for every version. A GHSA's ends where
   * GitHub's own range does, as `last_known_affected_version_range` gives it, where that is below the next patched
   * version: borsh's GHSA-fjx5-qpf4-xjf2 is `<= 0.10.3`, not `< 1.0.0-alpha.1`, and leaves out 0.10.4, a backport.
   *
   * A repository's range with no end of its own ends below each version it names as patched, a range per release
   * line: `>=9.5.0` patched in `15.5.13, 16.1.7` is `>=9.5.0, < 15.5.13` and `>= 16.0.0-0, < 16.1.7`. Its
   * `2.0.0-beta.1+`, that version and later, is `>= 2.0.0-beta.1`, and a patched `2.0.0-rc.2+` is `2.0.0-rc.2`.
   */
  range?: string;
  /**
   * RustSec's `unmaintained`, `unsound` or `notice`: not a vulnerability as such
   *
   * A yanked crate is no advisory: see `yankedVersions()` (cargo.js).
   */
  informational?: string;
  /** Malware, not a vulnerability */
  malware?: true;
  /**
   * Whether its only impact is a denial of service, by `dosOnly()`: `false` where it is told to have another, none
   * where neither is told, nor on malware and RustSec's informational advisories. With `details`, its text can put it
   * in doubt too.
   */
  dosOnly?: boolean;
  /** The asked versions it affects, never none */
  versions: string[];
}

/**
 * Whether an advisory's only impact is a denial of service, as `advisories()` tells it in `dosOnly`, for one it didn't
 * return (a Dependabot alert's, say)
 *
 * Of three signals, a CVSS vector of availability alone (3.x, or 4.0's `VA`/`SA`), a CWE of a denial of service
 * (resource exhaustion, uncontrolled recursion, an uncaught exception) and a title saying so:
 *
 * - `true` where two of them agree, or RustSec files it under `denial-of-service` alone
 * - `false` where its vector, a RustSec category or its title names another impact (a title naming prototype
 *   pollution, an escape, stolen funds outweighs an availability-only vector, as GitHub often scores one), or where
 *   a CWE of another impact (XSS, injection, deserialization, memory corruption) meets none of the three
 * - `undefined` where it isn't told: one signal alone (a title alone never makes it one), a CWE of another impact
 *   meeting any of them (React Server Components' CWE-502 denials of service), a memory fault that may be more in
 *   native code (an over-read, a NULL dereference, a segfault), a contract or chain, a Solidity package, a limit on
 *   authentication attempts (CWE-307, brute force, an auth rate limit), regex injection, incorrect values, or an npm
 *   advisory of CWE-400 alone titled by its name ("Uncontrolled Resource Consumption in ..."), as GitHub filed some
 *   prototype pollution, malware or a RustSec notice (`informational`); or, given its text, where a sentence of it names an impact on data, prototype pollution, a
 *   51% attack, a segfault or memory corruption, a CWE of another impact, or brute force (but not a protection against
 *   it), and doesn't deny it
 *
 * A title says it is a denial of service by naming one (DoS, ReDoS, an infinite loop, a decompression bomb) or how
 * (exhaustion, quadratic or exponential cost, unbounded growth, CPU, the event loop, a deadlock).
 */
export function dosOnly(advisory: {
  /** Where `soldeer`, never `true`; where `npm`, not by CWE-400 and that CWE's name for a title alone */
  ecosystem?: Ecosystem | undefined;
  /** With `aliases`, `cwe` and `title`, what tells malware */
  id?: string | undefined;
  aliases?: readonly string[] | undefined;
  /** As `Advisory.cvssVector`, CVSS 3.x or 4.0 */
  cvssVector?: string | undefined;
  cwe?: readonly string[] | undefined;
  title?: string | undefined;
  /** As `Advisory.details`, which can only put it in doubt */
  details?: string | undefined;
  /** RustSec's categories, where it is RustSec's advisory */
  categories?: readonly string[] | undefined;
  /** As `Advisory.informational`, a RustSec notice */
  informational?: string | undefined;
}): boolean | undefined;

/**
 * The advisories on the asked versions, sorted by ecosystem and name
 *
 * Input is checked before any request; a failed or malformed answer throws rather than leaving anything out.
 */
export function advisories(packages: Iterable<Package>, options?: AdvisoryOptions): Promise<Advisory[]>;
