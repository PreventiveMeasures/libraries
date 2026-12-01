/**
 * The pods' directories `pod install` makes in Pods/ from a Podfile.lock, built in memory
 *
 * ```js
 * import { buildCocoaPodsTree } from '@preventive/deptree/cocoapods.js'
 * ```
 *
 * Each podspec is held to the lockfile's checksum and each download to its commit or :sha256. Whatever
 * CocoaPods would install otherwise, or one release of it or of Ruby otherwise than another, or this cannot
 * build exactly, is refused with a DeptreeError or a LockfileError saying where.
 *
 * @module @preventive/deptree/cocoapods.js
 */

import type { Client } from '@preventive/upstream/github.js';
import type { NodeType, Vfs } from '@preventive/vfs';

export { LockfileError } from '@preventive/lockfile/cocoapods.js';

/**
 * Sets the directory `@preventive/upstream` caches podspecs, tarballs and archives in: `setCacheDir()` its
 * default, `false` none, as until set
 *
 * CocoaPods' own spec repos are read first for a podspec, and never written.
 */
export { setCacheDir } from '@preventive/upstream/npm.js';

/** The machine CocoaPods would install on */
export interface CocoaPodsHost {
  /** The exact CocoaPods that installs, 1.13.0 to 1.17.x */
  cocoapods: string;
  /** As Node names it, `darwin` or `linux` */
  os: string;
}

/** A platform the Podfile's targets are for, as CocoaPods names it */
export type CocoaPodsPlatform = 'ios' | 'osx' | 'tvos' | 'visionos' | 'watchos';

/**
 * The project's root, by paths from `/`: a Vfs, or anything with these methods; nothing is written to it
 *
 * Each method throws an error whose `code` is ENOENT, ENOTDIR or ELOOP for a path that leads nowhere.
 */
export interface CocoaPodsProject {
  readdir(path: string): string[];
  lstat(path: string): { type: NodeType };
  stat(path: string): { type: NodeType };
  readFile(path: string): Uint8Array;
}

/** A download, or what is left of one, by paths from the pod's directory */
export interface CocoaPodsContents {
  dirs: Iterable<string>;
  files: Map<string, { data: Uint8Array; mode: number }>;
  /** Each symlink's target */
  links: Map<string, string>;
}

/** What `prepare` is called with */
export interface CocoaPodsPrepare {
  name: string;
  version: string;
  /** The prepare_command, as the podspec gives it */
  command: string;
  /** A copy of the download */
  contents: CocoaPodsContents;
}

/** What both ways of giving the files take */
interface CocoaPodsTreeCommon {
  host: CocoaPodsHost;
  /**
   * What the Podfile's targets are for (default: any); a spec installed has to name the same files on each of
   * them it is for, as the lockfile does not say which it is installed for
   */
  platforms?: CocoaPodsPlatform[];
  /**
   * The podspecs of pods by :podspec, by name, as the JSON CocoaPods writes as Pods/Local
   * Podspecs/<name>.podspec.json (default: the project's, or none)
   */
  podspecs?: Record<string, string | Uint8Array>;
  /**
   * Write Pods/Manifest.lock too, as CocoaPods does (default: false); without it, `pod install` downloads every
   * pod again
   */
  manifest?: boolean;
  /**
   * Skip, rather than refuse, each pod refused for where it is downloaded from, listing it in `skipped` for
   * CocoaPods to download (default: false)
   */
  partial?: boolean;
  /** The pods to download, by the lockfile's names, each once; no other is looked at (default: every pod) */
  only?: string[];
  /**
   * Run a pod's prepare_command, which nothing here runs, giving back the contents as they are after it
   *
   * What it gives back is cleaned, but no hash holds it. Without it, such a pod is refused, or with `partial`
   * skipped.
   */
  prepare?: (pod: CocoaPodsPrepare) => CocoaPodsContents | Promise<CocoaPodsContents>;
  /**
   * A Vfs to mount the tree into, at the project's root, beside what it holds (default: a new one)
   *
   * One holding a `Pods` is refused before anything is fetched, and a refusal leaves it as it was.
   */
  vfs?: Vfs;
  /** From upstream's `createClient`; a TypeError where a pod is to be downloaded without it */
  github?: Client;
}

/** The files given */
export interface CocoaPodsTreeGiven extends CocoaPodsTreeCommon {
  /** Podfile.lock */
  lockfile: string;
  /** The Podfile, which is held to PODFILE CHECKSUM where given */
  podfile?: string | Uint8Array;
  project?: undefined;
}

/** The files read from `project`, as CocoaPods reads them; none of them may be given */
export interface CocoaPodsTreeRead extends CocoaPodsTreeCommon {
  lockfile?: undefined;
  podfile?: undefined;
  project: CocoaPodsProject;
}

/**
 * The files `pod install` reads, given or read from `project`
 *
 * The Podfile is held to PODFILE CHECKSUM and not read otherwise: its install! options, hooks, targets and
 * platforms are taken to be as CocoaPods' defaults leave them, with no hook that changes a download.
 */
export type CocoaPodsTreeOptions = CocoaPodsTreeGiven | CocoaPodsTreeRead;

/** What was installed */
export interface CocoaPodsTreeStats {
  /** The lockfile's roots */
  pods: number;
  /** Those written into Pods/, each a podspec and a tarball or archive fetched; the rest by :path, or skipped */
  downloaded: number;
  /** Files written, Manifest.lock among them */
  files: number;
  /** Bytes written */
  bytes: number;
  /** Symlinks written */
  links: number;
}

/** What a pod's entry has, wherever it is downloaded from */
export interface CocoaPodsInstalledPod {
  /** `Pods/<name>`, from the project's root */
  path: string;
  /** The root's, as the lockfile has it */
  name: string;
  version: string;
  /** The hex sha1 its podspec is held to, SPEC CHECKSUMS' */
  checksum: string;
  /** The specs installed, as PODS names them */
  pods: string[];
}

/** A pod downloaded from GitHub by a commit */
export interface CocoaPodsInstalledGit extends CocoaPodsInstalledPod {
  /** The repository's URL, as the podspec gives it */
  git: string;
  /** The commit the podspec names, which is checked out */
  commit: string;
}

/** A pod downloaded as an archive */
export interface CocoaPodsInstalledHttp extends CocoaPodsInstalledPod {
  /** The archive's URL, as the podspec gives it */
  http: string;
  /** The podspec's hash of it, which it is held to */
  sha256: string;
}

/** A pod as an SBOM would list it */
export type CocoaPodsInstalled = CocoaPodsInstalledGit | CocoaPodsInstalledHttp;

/** A pod `partial` skips */
export interface CocoaPodsSkipped {
  name: string;
  version: string;
  /** What the call would throw without `partial`, leading with `pods["<name>"]` */
  reason: string;
}

/** The tree built */
export interface CocoaPodsTree {
  /** The one given, the tree mounted into it, or a new one */
  vfs: Vfs;
  stats: CocoaPodsTreeStats;
  /** In the lockfile's order */
  installed: CocoaPodsInstalled[];
  /** In the lockfile's order; none without `partial` */
  skipped: CocoaPodsSkipped[];
}

/**
 * Build the pods' directories `pod install` makes, with `host.cocoapods`, in a project with no Pods directory
 * yet: `Pods/<name>` for each root CocoaPods downloads, and nothing else but Manifest.lock with `manifest`
 *
 * A pod is downloaded from trunk or by :podspec, from GitHub by a full commit or as an archive with a
 * :sha256 from GitHub or Maven Central's com/facebook/, and cleaned as CocoaPods cleans it. Any other is
 * refused, or with `partial` skipped; a pod by :path is left where it is.
 *
 * @param options - The files and where to build
 * @returns The tree, what it holds, its pods, and those skipped
 * @throws DeptreeError or LockfileError saying where; TypeError for options of the wrong type, or a pod
 *   to download without `github`
 */
export function buildCocoaPodsTree(options: CocoaPodsTreeOptions): Promise<CocoaPodsTree>;

/** A refusal */
export class DeptreeError extends Error {
  constructor(detail: string, where?: string, options?: { cause?: unknown });
  /** What it is about, such as `pods["Alamofire"]`, which the message leads with; undefined for the call */
  where: string | undefined;
}
