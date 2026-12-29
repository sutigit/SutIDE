// *****************************************************************************
// Fast folder listings for the New view: many folders read in one round trip,
// so the Atlas View can hold a whole enterprise project.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_TREE_PATH = '/services/sutide-tree';

/** One folder's entries as [name, isDir] pairs; null when it could not be read. */
export type TreeListing = [string, boolean][] | null;

export const SutideTreeServer = Symbol('SutideTreeServer');
export interface SutideTreeServer {
    /** Lists the folders at `dirs` (absolute file system paths), in the same order. */
    list(dirs: string[]): Promise<TreeListing[]>;
}
