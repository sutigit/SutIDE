// *****************************************************************************
// Git for the New view (rock 11): what changed since the last commit, read
// cheaply in one go for the whole project, and the last commit's text of a
// file. Paths are always from the project folder, '/' separated.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_GIT_PATH = '/services/sutide-git';

export interface GitSnapshot {
    /** false outside a git repository: everything else is empty */
    repo: boolean;
    /** the repository's folder name */
    name: string;
    /** the branch, or a short commit id when detached */
    branch: string;
    detached: boolean;
    /** commits to pull and to push (none without an upstream) */
    behind: number;
    ahead: number;
    upstream: boolean;
    /** the last commit's id ('' before the first commit) */
    head: string;
    /** any uncommitted change, inside or outside the project folder */
    dirty: boolean;
    /** changed files: [path, lines added, lines removed]; -1 for binary files */
    changed: [string, number, number][];
    /** new files, and new folders (with a trailing '/') when everything in them is new */
    added: string[];
    /** removed files whose folder still exists */
    removed: string[];
    /** removed folders (the top-most one that is gone), without a trailing '/' */
    removedDirs: string[];
}

/** The last commit's text of a file: `missing` when the file isn't in it, `skip` when binary or too large. */
export type HeadText = { text: string } | { missing: true } | { skip: string };

export const SutideGitServer = Symbol('SutideGitServer');
export interface SutideGitServer {
    /** What changed since the last commit, for the project folder `root` (absolute). */
    snapshot(root: string): Promise<GitSnapshot>;
    /** The last commit's text of `path` (from the project folder). */
    head(root: string, path: string): Promise<HeadText>;
    /** The last commit's entries of folder `dir` (from the project folder): [name, isDir]. */
    headList(root: string, dir: string): Promise<[string, boolean][]>;
}
