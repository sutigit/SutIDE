// *****************************************************************************
// Git for the New view (rock 11). One `git status` and one `git diff --numstat`
// per snapshot, whatever the size of the project; the window asks again only
// when files or the repository change (see git-state.ts).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { GitSnapshot, HeadText, SutideGitServer } from '../common/sutide-git-protocol.js';

/** the last commit's text of a file is shown up to this size */
const HEAD_MAX = 10 * 1024 * 1024;
const NONE: GitSnapshot = {
    repo: false, name: '', branch: '', detached: false, behind: 0, ahead: 0, upstream: false, head: '', dirty: false,
    changed: [], added: [], removed: [], removedDirs: []
};

interface Run { out: Buffer; err?: Error; stderr: string }

function git(cwd: string, args: string[], timeout = 60000, maxBuffer = 512 * 1024 * 1024): Promise<Run> {
    return new Promise(resolve => {
        execFile('git', ['--no-pager', '-c', 'core.quotepath=off', ...args], {
            cwd, timeout, maxBuffer, encoding: 'buffer',
            /* never take git's index lock: status runs next to the user's own git commands */
            env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
        }, (err, out, stderr) => resolve({ out: out ?? Buffer.alloc(0), err: err ?? undefined, stderr: stderr?.toString() ?? '' }));
    });
}

@injectable()
export class SutideGitServerImpl implements SutideGitServer {

    /** the repository's top folder and the project's place in it, per project folder */
    protected readonly tops = new Map<string, Promise<{ top: string; prefix: string } | undefined>>();

    protected where(root: string): Promise<{ top: string; prefix: string } | undefined> {
        let w = this.tops.get(root);
        if (!w) {
            w = git(root, ['rev-parse', '--show-toplevel', '--show-prefix'], 10000).then(r => {
                if (r.err) {
                    return undefined;
                }
                const [top, prefix = ''] = r.out.toString().split('\n');
                return top ? { top, prefix } : undefined;
            });
            this.tops.set(root, w);
            /* a folder can become a repository (git init) or stop being one */
            setTimeout(() => this.tops.delete(root), 15000);
        }
        return w;
    }

    async snapshot(root: string): Promise<GitSnapshot> {
        const at = await this.where(root);
        if (!at) {
            return NONE;
        }
        const [st, num] = await Promise.all([
            git(root, ['status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=normal', '--ignore-submodules=dirty', '--', '.']),
            git(root, ['diff', '--numstat', '-z', '--no-renames', '--relative', 'HEAD', '--', '.'])
        ]);
        if (st.err) {
            return NONE;
        }
        const snap: GitSnapshot = { ...NONE, repo: true, name: path.basename(at.top), changed: [], added: [], removed: [], removedDirs: [] };
        const fromTop = (p: string) => p.startsWith(at.prefix) ? p.slice(at.prefix.length) : undefined;
        const gone: string[] = [], skip = new Set<string>();
        const recs = st.out.toString('utf8').split('\0');
        for (let i = 0; i < recs.length; i++) {
            const r = recs[i];
            if (!r) {
                continue;
            }
            if (r.startsWith('# ')) {
                const [key, ...v] = r.slice(2).split(' ');
                if (key === 'branch.oid') {
                    snap.head = v[0] === '(initial)' ? '' : v[0];
                } else if (key === 'branch.head') {
                    snap.detached = v[0] === '(detached)';
                    snap.branch = snap.detached ? snap.head.slice(0, 7) : v.join(' ');
                } else if (key === 'branch.upstream') {
                    snap.upstream = true;
                } else if (key === 'branch.ab') {
                    snap.ahead = Math.abs(parseInt(v[0], 10)) || 0;
                    snap.behind = Math.abs(parseInt(v[1], 10)) || 0;
                }
                continue;
            }
            snap.dirty = true;
            const kind = r[0];
            if (kind === '?') {
                const p = fromTop(r.slice(2));
                if (p) {
                    snap.added.push(p);
                }
                continue;
            }
            if (kind === '2') {
                i++; /* a rename's original path follows (renames are off, but just in case) */
            }
            if (kind !== '1' && kind !== '2' && kind !== 'u') {
                continue;
            }
            const fields = kind === 'u' ? 10 : kind === '2' ? 9 : 8;
            const parts = r.split(' '), p = fromTop(parts.slice(fields).join(' '));
            const x = parts[1][0], y = parts[1][1];
            if (!p) {
                continue;
            }
            if (x === 'A' && y !== 'D') {
                snap.added.push(p);
                skip.add(p);
            } else if ((x === 'D' || y === 'D') && x !== 'A') {
                gone.push(p);
                skip.add(p);
            }
        }
        /* a removed file whose folder is gone too: the top-most gone folder stands for all of it */
        const exists = new Map<string, Promise<boolean>>();
        const there = (d: string) => {
            let e = exists.get(d);
            if (!e) {
                e = fs.stat(path.join(root, d)).then(() => true, () => false);
                exists.set(d, e);
            }
            return e;
        };
        const dirs = new Set<string>();
        for (const p of gone) {
            let top: string | undefined;
            for (let d = path.posix.dirname(p); d !== '.' && d !== ''; d = path.posix.dirname(d)) {
                if (await there(d)) {
                    break;
                }
                top = d;
            }
            if (top) {
                dirs.add(top);
            } else {
                snap.removed.push(p);
            }
        }
        snap.removedDirs = [...dirs];
        if (!num.err) {
            const n = num.out.toString('utf8').split('\0');
            for (const r of n) {
                const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(r.replace(/^\n/, ''));
                if (m && !skip.has(m[3])) {
                    snap.changed.push([m[3], m[1] === '-' ? -1 : +m[1], m[2] === '-' ? -1 : +m[2]]);
                }
            }
        }
        return snap;
    }

    async head(root: string, rel: string): Promise<HeadText> {
        if (!await this.where(root)) {
            return { missing: true };
        }
        const r = await git(root, ['show', `HEAD:./${rel}`], 20000, HEAD_MAX);
        if (r.err) {
            if (/maxBuffer/i.test(r.err.message)) {
                return { skip: 'too large' };
            }
            return { missing: true };
        }
        if (r.out.subarray(0, 8000).includes(0)) {
            return { skip: 'binary' };
        }
        return { text: r.out.toString('utf8') };
    }

    async headList(root: string, dir: string): Promise<[string, boolean][]> {
        if (!await this.where(root)) {
            return [];
        }
        const r = await git(root, ['ls-tree', '-z', 'HEAD', '--', `./${dir}/`], 20000);
        if (r.err) {
            return [];
        }
        const out: [string, boolean][] = [];
        for (const rec of r.out.toString('utf8').split('\0')) {
            const tab = rec.indexOf('\t');
            if (tab < 0) {
                continue;
            }
            const [, type] = rec.slice(0, tab).split(' ');
            const p = rec.slice(tab + 1);
            out.push([p.slice(p.lastIndexOf('/') + 1), type === 'tree']);
        }
        return out;
    }
}
