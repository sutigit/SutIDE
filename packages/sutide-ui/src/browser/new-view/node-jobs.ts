// *****************************************************************************
// The AI's work on nodes (⌘I on a folder or file), apart from the box that shows it:
// closing the box never stops a job, each node keeps its own chat for the session,
// and many nodes can work at once. Only a few run at the same time (they share the
// Claude plan; Settings → SutIDE); the others wait their turn.
//
// The box (node-ai-box.ts) and the nodes in every view listen to `onDidChange`.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { NodeAiMode, NodeJobEvent, SutideNodeAiClient, SutideNodeAiServer } from '../../common/sutide-node-ai-protocol.js';
import { SUTIDE_AI_EFFORT, SUTIDE_AI_PROVIDER, SUTIDE_NODE_JOBS } from '../sutide-preferences.js';
import { FolderMapModel } from './folder-map-model.js';

@injectable()
export class SutideNodeAiClientImpl implements SutideNodeAiClient {
    protected readonly emitter = new Emitter<{ jobId: string; event: NodeJobEvent }>();
    readonly onEvent: Event<{ jobId: string; event: NodeJobEvent }> = this.emitter.event;
    /** set by the File View: files with unsaved edits */
    unsaved: () => string[] = () => [];
    onNodeJobEvent(jobId: string, event: NodeJobEvent): void {
        this.emitter.fire({ jobId, event });
    }
    async unsavedFiles(): Promise<string[]> {
        return this.unsaved();
    }
}

export interface NodeFile { path: string; state: 'working' | 'done'; add: number; del: number }

export interface NodeMsg {
    q: string;
    mode: NodeAiMode;
    /** the answer (Ask), or the AI's few words on what it changed (Code) */
    a: string;
    /** Code: the files it changes, in the order it started on them */
    files?: NodeFile[];
    done: boolean;
    stopped?: boolean;
    err?: string;
    /** sent, but waiting for a free turn */
    waiting?: boolean;
}

export interface NodeChat {
    path: string;
    file: boolean;
    msgs: NodeMsg[];
    /** a job runs or waits */
    busy: boolean;
    /** messages sent while it works, sent one by one when it ends */
    queue: { q: string; mode: NodeAiMode }[];
    /** finished while its box was closed: shown on the node until the chat is opened */
    unread?: 'done' | 'fail';
    session?: string;
    jobId?: string;
}

export type NodeState = 'working' | 'waiting' | 'done' | 'fail' | undefined;

@injectable()
export class NodeJobs {

    @inject(SutideNodeAiServer) protected readonly server: SutideNodeAiServer;
    @inject(SutideNodeAiClientImpl) protected readonly client: SutideNodeAiClientImpl;
    @inject(PreferenceService) protected readonly preferences: PreferenceService;
    @inject(FolderMapModel) protected readonly model: FolderMapModel;

    protected readonly chats = new Map<string, NodeChat>();
    protected readonly byJob = new Map<string, NodeChat>();
    /** chats waiting for a free turn, oldest first */
    protected readonly line: NodeChat[] = [];
    protected running = 0;
    protected seq = 0;
    protected root = '';
    /** files the AI changed this session: lines added and removed (for the nodes' diff numbers) */
    protected readonly diffs = new Map<string, { add: number; del: number }>();
    protected version = 0;

    protected readonly changed = new Emitter<string>();
    /** a node's chat or state changed (its path) */
    readonly onDidChange: Event<string> = this.changed.event;
    protected readonly diffChanged = new Emitter<string>();
    /** a file's diff numbers changed (its path) */
    readonly onDidChangeDiff: Event<string> = this.diffChanged.event;

    /** where the box is open (its node's path): a job that ends there is seen */
    shownPath: string | undefined;
    /** a short message for the user */
    toast: (msg: string) => void = () => undefined;
    /** the model and effort to use */
    settings: () => { model: string; askEffort: string } = () => ({ model: 'claude-opus-5-6', askEffort: 'low' });

    constructor() {
        queueMicrotask(() => this.init());
    }

    protected init(): void {
        this.client.onEvent(({ jobId, event }) => this.onEvent(jobId, event));
        this.model.onDidLoad(() => this.reset());
        this.preferences.onPreferenceChanged(e => e.preferenceName === SUTIDE_NODE_JOBS && this.pump());
    }

    /** Another project: its chats start over (jobs of the old one are stopped). */
    protected reset(): void {
        const root = this.model.root?.uri.path.fsPath() ?? '';
        if (root === this.root) {
            return;
        }
        this.root = root;
        for (const c of this.chats.values()) {
            if (c.jobId) {
                this.server.stop(c.jobId);
            }
        }
        const paths = [...this.chats.keys(), ...this.diffs.keys()];
        this.chats.clear();
        this.byJob.clear();
        this.line.length = 0;
        this.running = 0;
        this.diffs.clear();
        this.version++;
        paths.forEach(p => this.changed.fire(p));
    }

    get diffVersion(): number { return this.version; }

    chat(path: string): NodeChat | undefined {
        return this.chats.get(path);
    }

    open(path: string, file: boolean): NodeChat {
        let c = this.chats.get(path);
        if (!c) {
            c = { path, file, msgs: [], busy: false, queue: [] };
            this.chats.set(path, c);
        }
        return c;
    }

    state(path: string): NodeState {
        const c = this.chats.get(path);
        if (!c) {
            return undefined;
        }
        if (c.busy) {
            return c.jobId ? 'working' : 'waiting';
        }
        return c.unread;
    }

    /** Has any node a state to show? (Saves looking every node up while nothing runs.) */
    get any(): boolean {
        return this.chats.size > 0;
    }

    diff(path: string): { add: number; del: number } | undefined {
        return this.diffs.get(path);
    }

    /** The chat was opened: what finished out of sight is seen now. */
    seen(path: string): void {
        const c = this.chats.get(path);
        if (c?.unread) {
            c.unread = undefined;
            this.changed.fire(path);
        }
    }

    send(path: string, file: boolean, mode: NodeAiMode, q: string): void {
        const c = this.open(path, file);
        if (c.busy) {
            c.queue.push({ q, mode });
            this.changed.fire(path);
            return;
        }
        this.run(c, mode, q);
    }

    removeQueued(path: string, i: number): void {
        const c = this.chats.get(path);
        if (c) {
            c.queue.splice(i, 1);
            this.changed.fire(path);
        }
    }

    retry(path: string): void {
        const c = this.chats.get(path), m = c?.msgs[c.msgs.length - 1];
        if (c && m && m.err && !c.busy) {
            this.run(c, m.mode, m.q);
        }
    }

    /** Drops the node's chat (no history). Not while it works. */
    newChat(path: string): boolean {
        const c = this.chats.get(path);
        if (!c || c.busy) {
            return !c;
        }
        this.chats.delete(path);
        this.changed.fire(path);
        return true;
    }

    /** Stops the node's job: what it changed stays, the answer is marked stopped. Queued messages are handed back. */
    stop(path: string): string[] {
        const c = this.chats.get(path), m = c?.msgs[c.msgs.length - 1];
        if (!c || !c.busy || !m) {
            return [];
        }
        const back = c.queue.splice(0).map(x => x.q);
        if (c.jobId) {
            this.server.stop(c.jobId);
            /* the backend confirms with `done`; the chat shows it stopped right away */
            this.end(c, m, { stopped: true });
        } else {
            this.line.splice(this.line.indexOf(c), 1);
            this.end(c, m, { stopped: true });
        }
        return back;
    }

    // ------------------------------------------------------------------ jobs

    protected run(c: NodeChat, mode: NodeAiMode, q: string): void {
        c.msgs.push({ q, mode, a: '', done: false, waiting: true, files: mode === 'code' ? [] : undefined });
        c.busy = true;
        c.unread = undefined;
        this.line.push(c);
        this.changed.fire(c.path);
        this.pump();
    }

    protected get limit(): number {
        const n = Number(this.preferences.get<number>(SUTIDE_NODE_JOBS, 3));
        return Math.max(1, Math.min(10, Number.isFinite(n) ? Math.round(n) : 3));
    }

    /** Starts waiting jobs while there are free turns. */
    protected pump(): void {
        while (this.running < this.limit && this.line.length) {
            const c = this.line.shift()!, m = c.msgs[c.msgs.length - 1];
            const jobId = `n${Date.now().toString(36)}${(this.seq++).toString(36)}`;
            c.jobId = jobId;
            m.waiting = false;
            this.byJob.set(jobId, c);
            this.running++;
            const { model, askEffort } = this.settings();
            const fake = this.preferences.get<string>(SUTIDE_AI_PROVIDER) === 'fake';
            this.server.send({
                jobId, provider: fake ? 'fake' : 'claude-code', model,
                effort: m.mode === 'code' ? this.preferences.get<string>(SUTIDE_AI_EFFORT, 'medium') : askEffort,
                cwd: this.root || (this.model.root?.uri.path.fsPath() ?? ''), rel: c.path, file: c.file, mode: m.mode, text: m.q, session: c.session
            }).catch(e => this.onEvent(jobId, { t: 'done', error: String((e as Error)?.message ?? e) }));
            this.changed.fire(c.path);
        }
        /* the ones still waiting: their place in line changed */
        this.line.forEach(c => this.changed.fire(c.path));
    }

    get waitingAhead(): (path: string) => number {
        return path => this.line.findIndex(c => c.path === path);
    }

    get runningCount(): number { return this.running; }

    protected onEvent(jobId: string, e: NodeJobEvent): void {
        const c = this.byJob.get(jobId);
        if (!c) {
            return;
        }
        const m = c.msgs[c.msgs.length - 1];
        if (e.t === 'session') {
            c.session = e.id;
            return;
        }
        if (c.jobId !== jobId || !m || m.done) {
            if (e.t === 'file' && e.state === 'done') {
                /* landed after a stop: the file did change */
                this.setDiff(e.path, e.totalAdd ?? e.add ?? 0, e.totalDel ?? e.del ?? 0);
            }
            if (e.t === 'done') {
                this.byJob.delete(jobId);
            }
            return;
        }
        if (e.t === 'text') {
            m.a += e.text;
            this.changed.fire(c.path);
        } else if (e.t === 'file') {
            const files = m.files ?? (m.files = []);
            let f = files.find(x => x.path === e.path);
            if (e.state === 'dropped') {
                if (f && f.state === 'working') {
                    files.splice(files.indexOf(f), 1);
                }
            } else {
                if (!f) {
                    f = { path: e.path, state: 'working', add: 0, del: 0 };
                    files.push(f);
                }
                if (e.state === 'done') {
                    f.state = 'done';
                    f.add = e.add ?? 0;
                    f.del = e.del ?? 0;
                    this.setDiff(e.path, e.totalAdd ?? f.add, e.totalDel ?? f.del);
                }
            }
            this.changed.fire(c.path);
        } else if (e.t === 'done') {
            this.byJob.delete(jobId);
            this.end(c, m, e);
        }
    }

    protected end(c: NodeChat, m: NodeMsg, e: { error?: string; stopped?: boolean }): void {
        if (m.done) {
            return;
        }
        m.done = true;
        m.waiting = false;
        if (m.files) {
            /* only the files it really changed stay listed */
            m.files = m.files.filter(f => f.state === 'done');
        }
        if (e.stopped) {
            m.stopped = true;
        } else if (e.error) {
            m.err = e.error;
        }
        if (c.jobId) {
            this.running = Math.max(0, this.running - 1);
            c.jobId = undefined;
        }
        c.busy = false;
        const name = (c.path ? c.path.slice(c.path.lastIndexOf('/') + 1) : this.model.root?.name ?? '') + (c.file ? '' : '/');
        if (this.shownPath !== c.path && !e.stopped) {
            c.unread = e.error ? 'fail' : 'done';
            this.toast(e.error ? `Failed · ${name}` : `${m.mode === 'ask' ? 'Answered' : 'Done'} · ${name}`);
        }
        this.changed.fire(c.path);
        if (!e.error && !e.stopped && c.queue.length) {
            const x = c.queue.shift()!;
            window.setTimeout(() => !c.busy && this.chats.get(c.path) === c && this.run(c, x.mode, x.q), 300);
        } else if (e.error) {
            /* a failure stops the queue: the messages stay queued until sent again or removed */
        }
        this.pump();
    }

    protected setDiff(path: string, add: number, del: number): void {
        if (add || del) {
            this.diffs.set(path, { add, del });
        } else {
            this.diffs.delete(path);
        }
        this.version++;
        this.diffChanged.fire(path);
    }
}
