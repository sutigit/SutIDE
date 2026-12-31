// *****************************************************************************
// What git says about the open project (rock 11): the +N −N of each changed
// file, new and removed files and folders, the branch and its sync. Read in one
// snapshot for the whole project, again only when files or the repository change,
// and never more often than the last read can afford (huge repositories stay calm).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { GitSnapshot, HeadText, SutideGitServer } from '../../common/sutide-git-protocol.js';

export type GitMark = 'new' | 'gone' | '';

/** at least this long between two reads, and at least three times as long as the last one took */
const MIN_GAP = 800;
/** wait this long after a change, so a burst of saves is read once */
const SETTLE = 250;

@injectable()
export class GitState {

    @inject(SutideGitServer) readonly server: SutideGitServer;
    @inject(WorkspaceService) protected readonly workspace: WorkspaceService;
    @inject(FileService) protected readonly fileService: FileService;

    protected readonly changed = new Emitter<void>();
    /** the snapshot changed */
    readonly onDidChange: Event<void> = this.changed.event;

    protected rootUri: URI | undefined;
    protected root: string | undefined;
    snap: GitSnapshot | undefined;
    protected nums = new Map<string, { add: number; del: number }>();
    protected news = new Set<string>();
    protected gones = new Set<string>();
    protected marks = new Map<string, GitMark>();
    protected sig = '';
    protected heads = new Map<string, Promise<HeadText>>();

    protected timer = 0;
    protected running = false;
    protected again = false;
    protected lastEnd = 0;
    protected lastTook = 0;

    @postConstruct()
    protected init(): void {
        this.workspace.roots.then(r => this.setRoot(r[0]?.resource));
        this.workspace.onWorkspaceChanged(r => this.setRoot(r[0]?.resource));
        /* saves, the AI's writes, git's own files (a commit, a checkout): read again */
        this.fileService.onDidFilesChange(e => {
            if (this.rootUri && e.changes.some(c => this.rootUri!.isEqualOrParent(c.resource) || c.resource.path.toString().includes('/.git/'))) {
                this.schedule();
            }
        });
        /* git run in a terminal outside the app */
        window.addEventListener('focus', () => this.schedule());
    }

    protected setRoot(uri: URI | undefined): void {
        if (uri?.toString() === this.rootUri?.toString()) {
            return;
        }
        this.rootUri = uri;
        this.root = uri?.path.fsPath();
        this.snap = undefined;
        this.apply(undefined);
        this.schedule(0);
    }

    /** Reads git again soon (after the last read, never sooner than it can afford). */
    schedule(delay = SETTLE): void {
        if (!this.root) {
            return;
        }
        if (this.running) {
            this.again = true;
            return;
        }
        window.clearTimeout(this.timer);
        const gap = Math.max(MIN_GAP, this.lastTook * 3) - (performance.now() - this.lastEnd);
        this.timer = window.setTimeout(() => this.run(), Math.max(delay, gap, 0));
    }

    protected async run(): Promise<void> {
        const root = this.root;
        if (!root) {
            return;
        }
        this.running = true;
        this.again = false;
        const t0 = performance.now();
        let snap: GitSnapshot | undefined;
        try {
            snap = await this.server.snapshot(root);
        } catch {
            snap = undefined;
        }
        this.running = false;
        this.lastEnd = performance.now();
        this.lastTook = this.lastEnd - t0;
        if (root !== this.root) {
            return;
        }
        this.apply(snap);
        if (this.again) {
            this.schedule();
        }
    }

    protected apply(snap: GitSnapshot | undefined): void {
        if (snap?.head !== this.snap?.head) {
            this.heads.clear();
        }
        this.snap = snap;
        const sig = snap ? JSON.stringify([snap.branch, snap.ahead, snap.behind, snap.dirty, snap.head, snap.changed, snap.added, snap.removed, snap.removedDirs]) : '';
        if (sig === this.sig) {
            return;
        }
        this.sig = sig;
        this.nums = new Map((snap?.changed ?? []).map(([p, a, d]) => [p, { add: a, del: d }]));
        this.news = new Set((snap?.added ?? []).map(p => p.replace(/\/$/, '')));
        this.gones = new Set([...(snap?.removed ?? []), ...(snap?.removedDirs ?? [])]);
        this.marks.clear();
        /* the last commit's text of a changed file may have been read while it was a different file */
        for (const p of [...this.heads.keys()]) {
            if (this.news.has(p)) {
                this.heads.delete(p);
            }
        }
        this.changed.fire();
    }

    get repo(): boolean {
        return !!this.snap?.repo;
    }

    /** A file's lines added and removed since the last commit (none for new, removed and unchanged files). */
    diff(path: string): { add: number; del: number } | undefined {
        return this.nums.get(path);
    }

    /** 'new' or 'gone' for a new or removed file or folder, and for everything inside one. */
    mark(path: string): GitMark {
        if (!path || (!this.news.size && !this.gones.size)) {
            return '';
        }
        let m = this.marks.get(path);
        if (m === undefined) {
            m = '';
            for (let q = path; q; q = q.includes('/') ? q.slice(0, q.lastIndexOf('/')) : '') {
                if (this.news.has(q)) {
                    m = 'new';
                    break;
                }
                if (this.gones.has(q)) {
                    m = 'gone';
                    break;
                }
            }
            this.marks.set(path, m);
        }
        return m;
    }

    /** Removed files and folders, by the folder that held them: they stay in place as ghosts. */
    ghosts(): Map<string, [string, boolean][]> {
        const out = new Map<string, [string, boolean][]>();
        const add = (p: string, dir: boolean) => {
            const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
            const list = out.get(parent) ?? [];
            list.push([p.slice(p.lastIndexOf('/') + 1), dir]);
            out.set(parent, list);
        };
        (this.snap?.removed ?? []).forEach(p => add(p, false));
        (this.snap?.removedDirs ?? []).forEach(p => add(p, true));
        return out;
    }

    /** The last commit's text of a file (kept until the next commit). */
    head(path: string): Promise<HeadText> {
        if (!this.root || !this.snap?.repo) {
            return Promise.resolve({ missing: true });
        }
        if (!this.snap.head || this.mark(path) === 'new') {
            return Promise.resolve({ missing: true });
        }
        let h = this.heads.get(path);
        if (!h) {
            h = this.server.head(this.root, path).catch(() => ({ skip: 'unreadable' }));
            this.heads.set(path, h);
            if (this.heads.size > 64) {
                this.heads.delete(this.heads.keys().next().value!);
            }
        }
        return h;
    }

    /** The last commit's entries of a removed folder. */
    headList(dir: string): Promise<[string, boolean][]> {
        return this.root ? this.server.headList(this.root, dir).catch(() => []) : Promise.resolve([]);
    }
}
