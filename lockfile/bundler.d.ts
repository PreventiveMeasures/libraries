/**
 * Gemfile.lock, as Bundler 2.2 to 4.0 write it
 *
 * ```js
 * import { LockfileError, parseGemfileLock } from '@preventive/lockfile/bundler.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order.
 *
 * @module @preventive/lockfile/bundler.js
 */

export { LockfileError } from './pnpm.js';

/**
 * A gem's source; `glob`, of a git or path source, is what Bundler finds its gemspecs by, where not the
 * default, a gemspec up to two directories down
 */
export type BundlerSource =
  /**
   * A gem server by its URL, a directory of gems by a `file:///` one, or an S3 bucket by an `s3://` one,
   * ending in `/`; undefined for the Gemfile's own source where it names none, which then has no gems
   */
  | { type: 'gem'; remote: string | undefined }
  /**
   * A repository by URL or path, as the Gemfile has it, less a `/` at the end: `revision` the full commit it
   * resolved to, and `ref`, `branch` and `tag` what was asked for, as written
   */
  | {
    type: 'git';
    remote: string;
    revision: string;
    ref: string | undefined;
    branch: string | undefined;
    tag: string | undefined;
    submodules: boolean;
    glob: string | undefined;
  }
  /** A directory, relative to the lockfile's, `/` between segments */
  | { type: 'path'; path: string; glob: string | undefined };

export interface BundlerSpec {
  name: string;
  version: string;
  /** `ruby` for a gem of no platform, which may build an extension where it is installed */
  platform: string;
  /** An index into `sources` */
  source: number;
  /**
   * Its runtime dependencies by name, each a name of `gems`, or `bundler`: their requirements, all of which
   * a version must meet, together where it depends on one name twice
   */
  dependencies: Record<string, string[]>;
  /** `sha256=` and the hex digest of its .gem, from CHECKSUMS; undefined without, and for a git or path gem */
  checksum: string | undefined;
}

/** A dependency of the Gemfile */
export interface BundlerDependency {
  /** Each `op version`, `~> 1.4`, all of which a version must meet; none for any version */
  requirements: string[];
  /**
   * Written with `!`: the Gemfile names its source, whose gems it then comes from; otherwise it comes from
   * Bundler's default source
   */
  pinned: boolean;
}

export interface GemfileLock {
  /** The git and path sources, then the GEM ones, the Gemfile's own always among them */
  sources: BundlerSource[];
  /** By full name, as RubyGems names a gem's file: `name-version`, or `name-version-platform` */
  specs: Record<string, BundlerSpec>;
  /** By name: the keys of `specs` locked under it, one for each platform, all from one source */
  gems: Record<string, string[]>;
  /**
   * What it is resolved for, sorted; `ruby` stands for any platform by gems of no platform alone. Those serve
   * every platform, so may be locked without `ruby` here; each other gem's platform is one that one of these
   * takes: `x86_64-linux-gnu` of `x86_64-linux`, `arm64-darwin` of `arm64-darwin-23`.
   */
  platforms: string[];
  /**
   * What the Gemfile asks for, by name; one for a platform not locked has no gem, or the one another gem
   * depends on, at a version that may not meet its requirements
   */
  dependencies: Record<string, BundlerDependency>;
  /**
   * Whether there is a CHECKSUMS section, which Bundler 2.6 and later write where asked, and 4.0 for a new
   * lockfile: Bundler then checks each gem it fetches, and each gem has its line there
   */
  checksums: boolean;
  /** Bundler's own gem, at the version it was locked with, from CHECKSUMS, as Bundler 4 writes it */
  bundlerChecksum: { version: string; checksum: string } | undefined;
  /** RUBY VERSION, where the Gemfile asks for a Ruby: `ruby 3.3.6p108`, `ruby 3.1.4p0 (jruby 9.4.5.0)` */
  rubyVersion: string | undefined;
  /** BUNDLED WITH: the Bundler that wrote it, which Bundler 2.3 and later switch to */
  bundledWith: string | undefined;
}

/**
 * Read a Gemfile.lock, or a gems.locked
 *
 * Refuses what Bundler would not write, or would read otherwise, and a lock that leaves what is installed
 * open: a GEM source of two remotes, a gem from one of none, a git source without its full commit, a gem
 * nothing depends on, a dependency a gem locked under its name does not meet, but for one of the Gemfile's
 * where another gem depends on that gem.
 *
 * @throws LockfileError whose `where` is a path into the result, `specs["rack-2.2.8"].dependencies`, or
 *   undefined where the message gives the line; TypeError for anything but a string
 */
export function parseGemfileLock(text: string): GemfileLock;
