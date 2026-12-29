// *****************************************************************************
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { promises as fs } from 'fs';
import * as path from 'path';
import { SutideTreeServer, TreeListing } from '../common/sutide-tree-protocol.js';

const CONCURRENCY = 64;

@injectable()
export class SutideTreeServerImpl implements SutideTreeServer {

    async list(dirs: string[]): Promise<TreeListing[]> {
        const out: TreeListing[] = new Array(dirs.length).fill(null);
        let next = 0;
        const worker = async () => {
            while (next < dirs.length) {
                const i = next++;
                out[i] = await this.read(dirs[i]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, dirs.length) }, worker));
        return out;
    }

    protected async read(dir: string): Promise<TreeListing> {
        try {
            const entries = await fs.readdir(dir, { withFileTypes: true });
            return Promise.all(entries.map(async (e): Promise<[string, boolean]> => {
                if (e.isSymbolicLink()) {
                    try {
                        return [e.name, (await fs.stat(path.join(dir, e.name))).isDirectory()];
                    } catch {
                        return [e.name, false];
                    }
                }
                return [e.name, e.isDirectory()];
            }));
        } catch {
            return null;
        }
    }
}
