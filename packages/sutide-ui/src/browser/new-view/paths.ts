// *****************************************************************************
// Paths as the New view writes them: from the project root, "/" between, "" for the root.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The folder a path is in ('' for the root's own children, and for the root). */
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** The last part of a path: the file's or folder's own name. */
export const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
