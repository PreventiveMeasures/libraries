/**
 * Podfile.lock, as CocoaPods 1.5 to 1.17 write it
 *
 * ```js
 * import { LockfileError, parsePodfileLock } from '@preventive/lockfile/cocoapods.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order.
 *
 * @module @preventive/lockfile/cocoapods.js
 */

export interface PodfileLockOptions {
  /**
   * The Podfile the lockfile was written for, its text or its bytes: PODFILE CHECKSUM must be its sha1,
   * text hashed as UTF-8, a byte order mark included. The Podfile is not read otherwise.
   */
  podfile?: string | Uint8Array;
}

export interface PodDependency {
  name: string;
  /** Each `operator version`, as CocoaPods writes them: `~> 5.0`, `= 1.2`; none for any version */
  requirements: string[];
}

/** A dependency of the Podfile; one of an external source has no requirements, as the source is its root's */
export interface PodfileDependency extends PodDependency {
  external: boolean;
}

/** An installed pod: a root, `Firebase`, or a subspec, `Firebase/Core` */
export interface Pod {
  name: string;
  /** The name before the first `/` */
  root: string;
  /** Its podspec's, the same for a root and its subspecs */
  version: string;
  /**
   * What its podspec depends on, on every platform it names, each once; a name may be in two, asked for
   * by two requirements. A name may be of no pod of `pods`, as CocoaPods installs for fewer platforms.
   */
  dependencies: PodDependency[];
}

/**
 * What cocoapods-downloader fetches a pod by, an option left out undefined
 *
 * A git commit or an hg revision is a hash in hex, short where the Podfile gives it so, and an svn
 * revision a number. `sha1` and `sha256` are the file's in hex, and `fileType` is `:type`, whether the
 * Podfile gives a symbol or a string.
 */
export type PodDownload =
  | {
    type: 'git';
    url: string;
    commit: string | undefined;
    tag: string | undefined;
    branch: string | undefined;
    submodules: boolean | undefined;
  }
  | { type: 'hg'; url: string; revision: string | undefined; tag: string | undefined; branch: string | undefined }
  | {
    type: 'svn';
    url: string;
    revision: string | undefined;
    tag: string | undefined;
    folder: string | undefined;
    externals: boolean | undefined;
    checkout: boolean | undefined;
  }
  | {
    type: 'http' | 'scp';
    url: string;
    fileType: 'zip' | 'tgz' | 'tar' | 'tbz' | 'txz' | 'dmg' | undefined;
    flatten: boolean | undefined;
    sha1: string | undefined;
    sha256: string | undefined;
    headers: string[] | undefined;
  };

/**
 * Where the Podfile says a pod comes from
 *
 * `:path` from the Podfile's directory, as written; `:podspec` such a path or an http(s) URL. `options`
 * are the others given beside either, which CocoaPods carries and does not read, by name.
 */
export type PodExternalSource =
  | { type: 'path'; path: string; options: Record<string, string | boolean> }
  | { type: 'podspec'; podspec: string; options: Record<string, string | boolean> }
  | PodDownload;

/** A root pod and where it comes from */
export interface PodRoot {
  name: string;
  version: string;
  /** Its pods by name: the root itself, its subspecs, or both */
  pods: string[];
  /** The hex sha1 of the podspec CocoaPods read: a spec repo's, or the JSON it wrote of an external one */
  checksum: string;
  /** The spec repo, by URL, or `trunk` for the CDN; undefined for an external source */
  repo: string | undefined;
  external: PodExternalSource | undefined;
  /**
   * What CocoaPods downloads it by again: `external`'s options where they name a commit, a revision or a
   * tag, else the full commit or revision they came to; for `:podspec`, its podspec's source; for
   * `:path`, undefined
   */
  checkout: PodDownload | undefined;
}

export interface PodfileLock {
  /** COCOAPODS: the CocoaPods that wrote it */
  cocoapods: string;
  /** The hex sha1 of the Podfile; undefined where it was not read from a file, as `pod install` reads it */
  podfileChecksum: string | undefined;
  /** By name: every pod installed */
  pods: Record<string, Pod>;
  /** By root name: where its pods come from */
  roots: Record<string, PodRoot>;
  /** What the Podfile asks for: a name may be listed once for each target that asks */
  dependencies: PodfileDependency[];
}

/**
 * Read a Podfile.lock
 *
 * Its text is held to what CocoaPods writes and Psych reads back alike, and its sections to each other:
 * every pod reached from the Podfile's dependencies, each root at one version with a checksum and one
 * source. Requirements are read, not held to the versions locked. Refused too: a path that reads on the
 * machine that wrote it alone, absolute or from `~`, and a revision CocoaPods keeps but that locks none,
 * such as `main` or `HEAD`.
 *
 * @throws LockfileError; TypeError for bad arguments (both as rejections)
 */
export function parsePodfileLock(text: string, options?: PodfileLockOptions): Promise<PodfileLock>;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the lockfile, `PODS[3]`, `["EXTERNAL SOURCES"].Then[":branch"]`, which the message leads
   * with; undefined for the layout, whose message has the line
   */
  where: string | undefined;
}
