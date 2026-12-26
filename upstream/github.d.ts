/**
 * A GitHub client that reads: repos, refs, files, trees and tarballs held to git's hashes, and advisories
 *
 * ```js
 * import { createClient } from '@preventive/upstream/github.js'
 * ```
 *
 * Every method checks its arguments before any request, and a bad one is a rejection naming the method: a repo is
 * `owner/name` by GitHub's rules, a branch or tag one git would take, a sha a full one, a path one with no empty,
 * `.`, `..` or `.git` part. Redirects are refused, so an answer is about the repo asked for, but for the tarballs'
 * and, where asked, `getRepo()`'s. A response is read up to 128 MiB of JSON within 30 seconds, or 512 MiB of bytes
 * within 5 minutes.
 *
 * @module @preventive/upstream/github.js
 */

/** `owner/name` */
export type RepoName = string;

/** How `createClient()` authenticates */
export interface ClientOptions {
  /** `null` for an anonymous client, which reads public repositories alone; required either way */
  token: string | null;
  /** Default: `'@preventive/upstream'` */
  userAgent?: string;
}

/** A pull request's state, a draft and a merged one told apart */
export type PullRequestStatus = 'open' | 'draft' | 'closed' | 'merged';

/**
 * An entry of a tree, as git has it: a file (`100644`, `100755` executable) or a symlink (`120000`) is a blob, a
 * directory (`040000`) a tree, a submodule (`160000`) the commit it is at
 *
 * A few trees of 2005 to 2012 have modes git writes no more: one with a `100664` file, or with `040000` for some of
 * its directories and `40000` for others, is refused as if GitHub's listing or tarball were not it.
 */
export interface RepoDirEntry {
  path: string;
  mode: '100644' | '100755' | '120000' | '040000' | '160000';
  type: 'blob' | 'tree' | 'commit';
  /** Its object's id */
  sha: string;
}

/**
 * A lockfile's format, by the tool that writes it, as `@preventive/lockfile` names its module for it where it has one
 *
 * `yarn`'s is yarn1.js, which reads Yarn 1's alone: only the text tells a later Yarn's apart.
 */
export type LockfileFormat =
  | 'pnpm' | 'npm' | 'yarn' | 'bun' | 'deno'
  | 'uv' | 'poetry' | 'pylock' | 'pipenv' | 'pdm' | 'pixi' | 'conda-lock'
  | 'bundler' | 'composer' | 'cargo' | 'soldeer' | 'foundry'
  | 'cocoapods' | 'swiftpm' | 'carthage'
  | 'go' | 'dep' | 'nuget' | 'paket' | 'gradle' | 'pub' | 'mix' | 'rebar' | 'julia'
  | 'stack' | 'cabal' | 'shards' | 'opam' | 'nix' | 'conan' | 'bazel' | 'helm' | 'renv' | 'terraform'

/** A file by a lockfile's name */
export interface RepoLockfile {
  /** From the repo's root, as `getRepoFile()` takes it */
  path: string;
  format: LockfileFormat;
  /** Its blob's id */
  sha: string;
}

/** A file by a project file's name, and the formats of the lockfiles that may lock its project */
export interface RepoProjectFile {
  /** From the repo's root, as `getRepoFile()` takes it */
  path: string;
  /** In `LockfileFormat`'s order: whether one does, and where, is the tool's to say, a workspace's at its root */
  formats: LockfileFormat[];
  /** Its blob's id */
  sha: string;
}

/** A client that reads only, as `createClient()` makes it */
export interface Client {
  /**
   * How `head` stands to `base` (each a full commit sha, or a branch or tag name), as GitHub's compare tells it
   *
   * `ahead` where `base` is in `head`'s history, `behind` the other way round, `identical`, or `diverged`; with the
   * commits each has that the other hasn't, and their merge base. GitHub answers for a commit of any fork of the
   * repo too, through the repo's own name: whether one is the repo's own is whether a ref of the repo (its default
   * branch, say) is ahead of it or the same.
   */
  compareCommits(options: { repo: RepoName; base: string; head: string }): Promise<{
    status: 'ahead' | 'behind' | 'identical' | 'diverged';
    aheadBy: number;
    behindBy: number;
    mergeBase: string;
  }>;
  /**
   * Every file by a lockfile's name, and every project file of a tool that writes one, in the full commit `sha`, or
   * under its `directory`, each list sorted by path
   *
   * Also a project file no name tells, by a lockfile beside it named after it: a Python script `uv lock --script`
   * locked, or a Stack or Cabal project file of another name. Read from GitHub's listings, each hashed back to its
   * tree's id, so none is left out or changed. Not looked in: a submodule, or a `node_modules`. A symlink is no
   * file. Refused where a path found is one `getRepoFile()` does not take.
   */
  findRepoLockfiles(options: {
    repo: RepoName;
    sha: string;
    directory?: string;
  }): Promise<{ lockfiles: RepoLockfile[]; projects: RepoProjectFile[] }>;
  /**
   * An advisory by its GHSA id, refused unless it is that one, and published
   *
   * With `repo`, that repository's copy: the maintainer's latest text, there before GitHub reviews it, shaped as a
   * repository advisory (`state`, `patched_versions`, no `type`). Without `repo`, or where the repository is gone,
   * renamed or blocked (301, 404, 410, 451), GitHub's global database's, which has it only once reviewed.
   */
  getAdvisory(options: { ghsa: string; repo?: RepoName }): Promise<{ ghsa_id: string } & Record<string, any>>;
  /**
   * GitHub's `{ permission, role_name, user }` for `username` on `repo`, team, organization and enterprise grants
   * included
   */
  getCollaboratorPermission(options: {
    repo: RepoName;
    username: string;
  }): Promise<{ permission: string; role_name?: string; user: { login: string; id: number } } & Record<string, any>>;
  /** GitHub's `GET /user`: the token's user */
  getCurrentUser(): Promise<any>;
  /** A pull request's title and status, refused unless GitHub answers with that pull request in that repo */
  getPullRequest(options: { repo: RepoName; number: number }): Promise<{ title: string; status: PullRequestStatus }>;
  /**
   * GitHub's repository object, refused unless it is the repo asked for
   *
   * With `followRedirect`, a repository renamed or transferred is asked for once more, by its id: the repository as
   * it is now, whose `full_name` is the name to ask its other calls with. A redirect not followed is an `HttpError`
   * with its status.
   */
  getRepo(options: { repo: RepoName; followRedirect?: boolean }): Promise<any>;
  /**
   * A file's text at `ref`, or on the default branch, held to the blob GitHub names for it
   *
   * With its byte order mark where it has one, which `JSON.parse()` refuses, so that it encodes to the same bytes.
   * Refused for a directory, a symlink or a submodule, and for anything but UTF-8.
   */
  getRepoFile(options: { repo: RepoName; path: string; ref?: string }): Promise<string>;
  /** The commit at the head of `branch`, or of the default branch */
  getRepoHead(options: { repo: RepoName; branch?: string }): Promise<{ branch: string; oid: string }>;
  /**
   * The commit `tag` names, an annotated tag followed through up to 8 tags of tags
   *
   * Refused for a tag of anything but a commit.
   */
  getRepoTag(options: { repo: RepoName; tag: string }): Promise<{ tag: string; oid: string }>;
  /**
   * The tree of the full commit `sha` (a sha1), read off the commit's own object, hashed back to `sha`
   *
   * So the tree is the commit's, whatever GitHub's API, which the other methods read it from, says. The commit alone
   * is fetched as git fetches it, the client's token sent as git sends one. A repository renamed or transferred is
   * an `HttpError` with the redirect's status, for `getRepo()` to follow.
   */
  getCommitTree(options: { repo: RepoName; sha: string }): Promise<string>;
  /**
   * The repo's gzipped tarball at the full commit `sha`: `getRepoTreeTarball()`'s, of the tree GitHub names for it
   *
   * GitHub is asked for the commit's tree on every call, tarball cached or not. The tarball's top directory is named
   * for the tree, and files marked `export-subst` are as committed.
   */
  getRepoTarball(options: { repo: RepoName; sha: string; symlinksAbove?: number }): Promise<Uint8Array>;
  /**
   * The id of the tree at `directory` in the full commit `sha`, or of its root, down GitHub's listings, each hashed
   * back to its id
   *
   * Refused where `directory` is none.
   */
  getRepoTreeId(options: { repo: RepoName; sha: string; directory?: string }): Promise<string>;
  /**
   * GitHub's gzipped tarball of a tree, the repo's or a subdirectory's, by its id, held to it
   *
   * Its files are hashed back into git's tree, which must come out `tree`, whether downloaded or read from
   * `setCacheDir()`'s cache (npm.js), where it is kept by the id for good. The bytes are the tree as a checkout with
   * no `core.autocrlf` writes it: a submodule an empty directory, a file marked `eol=crlf` with CRLF. Refused where
   * that cannot be held to the tree, as for files marked `export-ignore`, `.gitattributes` rules not read here, or a
   * repo set to put Git LFS objects in archives; and for anything `@preventive/archive` refuses in a tarball.
   * `symlinksAbove` lets a symlink climb that many levels above the tarball's root (default: 0): a subdirectory's,
   * its links reaching the repo's root as a monorepo package's LICENSE does, needs as many as it is deep, less one.
   */
  getRepoTreeTarball(options: { repo: RepoName; tree: string; symlinksAbove?: number }): Promise<Uint8Array>;
  /**
   * The repository's published security advisories, as GitHub's repository advisory objects
   *
   * More than 100 pages of 100 is an error.
   */
  listRepoAdvisories(options: { repo: RepoName }): Promise<any[]>;
  /**
   * The entries of `directory` in the full commit `sha`, or of its root, `path` each one's name: GitHub's listing,
   * hashed back to the tree's id, so none is left out or changed
   */
  listRepoDir(options: { repo: RepoName; sha: string; directory?: string }): Promise<RepoDirEntry[]>;
  /**
   * Every entry of the full commit `sha`'s tree, `path` the one from its root, hashed back to the trees' ids, so none
   * is left out, changed or added
   *
   * Where GitHub cuts its listing short (past 100,000 entries or 7 MB), each tree is listed in turn: with `paths`,
   * only the trees those paths are in. Past `maxTrees` trees (default: 500) the rest are left out, and `cut` is true.
   */
  listRepoTree(options: {
    repo: RepoName;
    sha: string;
    paths?: string[];
    maxTrees?: number;
  }): Promise<{ entries: RepoDirEntry[]; cut: boolean }>;
  /**
   * Every branch, with the commit at its head
   *
   * More than `maxPages` (default: 100) pages of 100 is an error.
   */
  listRepoBranches(options: { repo: RepoName; maxPages?: number }): Promise<{ branch: string; oid: string }[]>;
  /**
   * Every tag, with the commit GitHub names for it, an annotated tag's included
   *
   * More than `maxPages` (default: 100) pages of 100 is an error.
   */
  listRepoTags(options: { repo: RepoName; maxPages?: number }): Promise<{ tag: string; oid: string }[]>;
  /**
   * Every page of `GET /user/repos`, as GitHub's repository objects
   *
   * More than `maxPages` (default: 100) pages of 100 is an error.
   */
  listUserRepos(options?: { maxPages?: number }): Promise<any[]>;
}

/** A failed request: `status` is the HTTP status GitHub answered with */
export class HttpError extends Error {
  name: 'HttpError';
  status: number;
  /** The response's, a redirect's `location` among them; on every call but a GraphQL one (github/write.js) */
  headers?: Headers;
}

/** Make a client that reads only */
export function createClient(options: ClientOptions): Client;
