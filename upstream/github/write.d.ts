/**
 * A GitHub client that also writes: forks, branches, signed commits and pull requests
 *
 * ```js
 * import { createWriteClient } from '@preventive/upstream/github/write.js'
 * ```
 *
 * Arguments are checked as `@preventive/upstream/github.js` checks them.
 *
 * @module @preventive/upstream/github/write.js
 */

import type { Client, RepoName } from '../github.js';

export { HttpError } from '../github.js';

/** How `createWriteClient()` authenticates */
export interface WriteClientOptions {
  /** Never anonymous */
  token: string;
  /** Default: `'@preventive/upstream'` */
  userAgent?: string;
}

/** A commit's headline alone, or a headline and a body */
export type CommitMessage = string | { headline: string; body?: string };

/** A `Client` that also writes, as `createWriteClient()` makes it */
export interface WriteClient extends Client {
  /** Fork `repo` into the token's user's account, or `organization`: GitHub's repo object, `full_name` the fork's */
  forkRepo(options: {
    repo: RepoName;
    name?: string;
    organization?: string;
    defaultBranchOnly?: boolean;
  }): Promise<any>;
  /** Make `branch` at the full commit `oid`, or at the head of the default branch */
  createBranch(options: { repo: RepoName; branch: string; oid?: string }): Promise<any>;
  /**
   * A signed commit on an existing branch, through GraphQL's `createCommitOnBranch`
   *
   * `expectedHeadOid` defaults to the branch's head.
   */
  createCommit(options: {
    repo: RepoName;
    branch: string;
    message: CommitMessage;
    additions?: { path: string; contents: string | Uint8Array }[];
    deletions?: (string | { path: string })[];
    expectedHeadOid?: string;
  }): Promise<{ oid: string; url: string }>;
  /** Open a pull request; `head` is `owner:branch` for one from a fork */
  createPR(options: {
    repo: RepoName;
    title: string;
    head: string;
    base: string;
    body?: string;
    draft?: boolean;
  }): Promise<any>;
}

/** Make a client that reads and writes */
export function createWriteClient(options: WriteClientOptions): WriteClient;

/**
 * A GraphQL response's `data`
 *
 * @throws An `HttpError` for a status other than 2xx, as a REST failure is, and an `Error` for malformed JSON or an
 *   `errors` array; the message carries what GitHub answered
 */
export function parseGraphQLResponse(status: number, text: string): any;
