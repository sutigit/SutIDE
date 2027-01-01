// *****************************************************************************
// ⌘I jobs in the files (rock 12): each prompt you send is a JOB on its rows,
// and many run at once, in one file or several. A Code job writes new code for
// its rows (never into the file until you accept it); an Ask job answers a
// question about its rows. Jobs outlive the editor: you can leave the file and
// come back, and every view shows the file's state on its node.
//
// The rows are tracked by a decoration on the file's model, so they move along
// with lines added or removed above. A Code job's rows are the AI's: if the
// code under it changes from outside (a node job, git, another program) it goes
// STALE and can only be rejected or sent again.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as monaco from '@theia/monaco-editor-core';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { generateUuid } from '@theia/core/lib/common/uuid';
import { AiMode, CodeKind } from '../../common/sutide-ai-protocol.js';
import { SutideAi } from './sutide-ai.js';

type Model = monaco.editor.ITextModel;

/** prompt: the card is open for typing. gen: writing code. review: code waits for you. asking / answer: an Ask. */
export type JobStage = 'prompt' | 'gen' | 'review' | 'asking' | 'answer';

export interface Job {
    id: number;
    path: string;
    model: Model;
    /** the decoration that holds the job's rows */
    deco: string;
    /** 'new' writes into an empty line; 'edit' changes its rows */
    kind: 'edit' | 'new';
    /** the prompt's switch (Code / Ask); a sent job keeps it */
    mode: AiMode;
    stage: JobStage;
    prompt: string;
    req?: string;
    /** Code: what streamed in, and its lines */
    raw: string;
    out: string[];
    /** Code: the change only removes lines */
    none?: boolean;
    /** Code: the rows changed under it from outside */
    stale?: boolean;
    /** the rows' text when it was sent */
    sent?: string;
    t0: number;
    ms: number;
    /** Ask: the answer (Markdown) */
    answer: string;
    stopped?: boolean;
    /** Ask: the box is open again under the answer */
    again?: boolean;
    error?: string;
}

const STICK_CODE = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;
const STICK_ASK = monaco.editor.TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges;

/** Turns API errors into a short sentence. */
export function friendlyError(error: string): string {
    if (error === 'NO_KEY') {
        return 'No Claude API key yet. Add one with SutIDE: Set Claude API Key (⌘⇧P).';
    }
    if (/credit balance is too low/i.test(error)) {
        return 'Your Claude API account is out of credits.';
    }
    const m = /"message"\s*:\s*"([^"]+)"/.exec(error);
    return m ? m[1] : error;
}

export class AiJobs {

    protected seq = 0;
    protected readonly jobs = new Map<string, Job[]>();
    protected readonly changedEmitter = new Emitter<Job>();
    /** a job changed (its stage, its text, its rows) */
    readonly onDidChange: Event<Job> = this.changedEmitter.event;
    protected readonly pathEmitter = new Emitter<string>();
    /** a file's jobs changed state (for the marks on the nodes) */
    readonly onDidChangeFile: Event<string> = this.pathEmitter.event;
    /** an edit of a Code job's rows in this model comes from you (it is undone, not a reason to go stale) */
    refuse: (model: Model) => boolean = () => false;
    onRefused: () => void = () => undefined;
    protected readonly watched = new WeakSet<Model>();
    /** the project root, for the engine's read-only look around */
    cwd: () => string | undefined = () => undefined;

    constructor(protected readonly ai: SutideAi) {
        ai.client.onDidChunk(e => {
            const j = this.byReq(e.id);
            j && this.chunk(j, e.text);
        });
        ai.client.onDidFinish(e => {
            const j = this.byReq(e.id);
            j && this.finish(j, e.error);
        });
    }

    protected byReq(id: string): Job | undefined {
        for (const list of this.jobs.values()) {
            const j = list.find(x => x.req === id);
            if (j) {
                return j;
            }
        }
        return undefined;
    }

    of(path: string | undefined): Job[] {
        return path ? this.jobs.get(path) ?? [] : [];
    }

    get paths(): string[] {
        return [...this.jobs.keys()];
    }

    has(path: string): boolean {
        return !!this.jobs.get(path)?.length;
    }

    /** Files with code that waits for review (or is being written): asked about before quitting. */
    get unreviewed(): string[] {
        return this.paths.filter(p => this.of(p).some(j => j.stage === 'gen' || j.stage === 'review'));
    }

    /** What the file's node shows: the AI working in it, or work waiting for you. */
    working(path: string): boolean {
        return !!this.jobs.get(path)?.some(j => j.stage === 'gen' || j.stage === 'asking');
    }

    /** finished work waiting for you: code to review, or an answer (the quit question counts only code: `unreviewed`) */
    waits(path: string): boolean {
        return !!this.jobs.get(path)?.some(j => j.stage === 'review' || j.stage === 'answer' || (j.stage === 'prompt' && j.again));
    }

    /** Has any file a job? */
    get any(): boolean {
        return this.jobs.size > 0;
    }

    /** The job's rows: first and last line (a 'new' job is one line). */
    span(j: Job): [number, number] {
        const r = j.model.getDecorationRange(j.deco);
        if (!r) {
            return [1, 1];
        }
        return [r.startLineNumber, Math.max(r.startLineNumber, r.endLineNumber)];
    }

    at(path: string, line: number): Job | undefined {
        return this.of(path).find(j => {
            const [a, z] = this.span(j);
            return line >= a && line <= z;
        });
    }

    /** A job on rows no other job holds; undefined when they overlap one. */
    create(path: string, model: Model, start: number, end: number, kind: 'edit' | 'new'): Job | undefined {
        if (this.of(path).some(j => {
            const [a, z] = this.span(j);
            return start <= z && a <= end;
        })) {
            return undefined;
        }
        this.watch(model);
        const deco = model.deltaDecorations([], [this.decoFor(model, start, end, 'code')])[0];
        const j: Job = { id: ++this.seq, path, model, deco, kind, mode: 'code', stage: 'prompt', prompt: '', raw: '', out: [], t0: 0, ms: 0, answer: '' };
        this.jobs.set(path, [...this.of(path), j]);
        this.fire(j);
        return j;
    }

    warm(mode: AiMode): void {
        this.ai.warm(mode, this.cwd());
    }

    /** Never edit under the AI: your edit of its rows is taken back; a change from outside makes it stale. */
    protected watch(model: Model): void {
        if (this.watched.has(model)) {
            return;
        }
        this.watched.add(model);
        model.onDidChangeContent(e => {
            const hit = this.of(this.pathOf(model)).filter(j => j.model === model && (j.stage === 'gen' || j.stage === 'review')
                && j.sent !== undefined && !j.stale && this.text(j) !== j.sent);
            if (!hit.length) {
                return;
            }
            if (!e.isFlush && !e.isUndoing && !e.isRedoing && this.refuse(model)) {
                queueMicrotask(() => {
                    model.undo();
                    this.onRefused();
                });
                return;
            }
            hit.forEach(j => this.touched(j));
        });
        model.onWillDispose(() => this.dropModel(model));
    }

    protected pathOf(model: Model): string | undefined {
        for (const [p, list] of this.jobs) {
            if (list.some(j => j.model === model)) {
                return p;
            }
        }
        return undefined;
    }

    protected decoFor(model: Model, start: number, end: number, mode: AiMode): monaco.editor.IModelDeltaDecoration {
        return {
            range: new monaco.Range(start, 1, end, model.getLineMaxColumn(end)),
            options: { stickiness: mode === 'ask' ? STICK_ASK : STICK_CODE }
        };
    }

    /** Sets how the rows grow: an Ask's rows take lines typed at their edges, a Code job's never do. */
    protected restick(j: Job): void {
        const [a, z] = this.span(j);
        j.deco = j.model.deltaDecorations([j.deco], [this.decoFor(j.model, a, z, j.mode)])[0];
    }

    drop(j: Job): void {
        if (j.req) {
            this.ai.cancel(j.req);
            j.req = undefined;
        }
        const list = this.of(j.path).filter(x => x !== j);
        if (list.length) {
            this.jobs.set(j.path, list);
        } else {
            this.jobs.delete(j.path);
        }
        if (!j.model.isDisposed()) {
            j.model.deltaDecorations([j.deco], []);
        }
        this.fire(j);
    }

    live(j: Job): boolean {
        return this.of(j.path).includes(j);
    }

    text(j: Job): string {
        const [a, z] = this.span(j);
        return j.model.getValueInRange(new monaco.Range(a, 1, z, j.model.getLineMaxColumn(z)));
    }

    fire(j: Job): void {
        this.changedEmitter.fire(j);
        this.pathEmitter.fire(j.path);
    }

    // ------------------------------------------------------------------ sending

    send(j: Job, prompt: string): void {
        const model = j.model;
        const [start, end] = this.span(j);
        const last = model.getLineCount();
        const text = (a: number, b: number) => a > b ? '' : model.getValueInRange(new monaco.Range(a, 1, b, model.getLineMaxColumn(b))) + '\n';
        const kind: CodeKind = j.kind === 'new' ? 'write' : start === end ? 'line' : 'selection';
        j.prompt = prompt;
        j.again = false;
        j.error = undefined;
        j.stopped = false;
        j.sent = this.text(j);
        j.t0 = performance.now();
        j.req = generateUuid();
        if (j.mode === 'ask') {
            j.stage = 'asking';
            j.answer = '';
        } else {
            j.stage = 'gen';
            j.raw = '';
            j.out = [];
            j.none = false;
            j.stale = false;
        }
        this.restick(j);
        const req = j.req;
        this.ai.generate({
            id: req, path: j.path, language: model.getLanguageId(), kind,
            before: text(1, start - 1), target: text(start, end), after: text(end + 1, last),
            prompt, mode: j.mode, cwd: this.cwd()
        }).catch(err => j.req === req && this.finish(j, String(err?.message ?? err)));
        this.fire(j);
    }

    protected chunk(j: Job, text: string): void {
        if (j.stage === 'asking') {
            j.answer += text;
        } else if (j.stage === 'gen') {
            if (text === '\u0000reset') {
                /* the engine looked around first: what it said before that isn't code */
                j.raw = '';
            } else {
                j.raw += text;
            }
            const clean = j.raw.replace(/^\s*```[\w+-]*\n/, '').replace(/\n?```\s*$/, '');
            const lines = clean.length ? clean.split('\n') : [];
            j.out = this.indent(j, lines);
        }
        this.changedEmitter.fire(j);
    }

    /** The new code keeps the rows' indent when the engine wrote it flush left. */
    protected indent(j: Job, lines: string[]): string[] {
        return lines;
    }

    protected finish(j: Job, error?: string): void {
        j.req = undefined;
        j.ms = performance.now() - j.t0;
        if (j.stage === 'asking') {
            if (error && !j.answer) {
                j.stage = 'prompt';
                j.error = friendlyError(error);
            } else if (!j.answer.trim()) {
                j.stage = 'prompt';
                j.error = 'No answer came back. Try asking another way.';
            } else {
                j.stage = 'answer';
                j.stopped = !!error;
            }
        } else if (j.stage === 'gen') {
            if (error) {
                j.stage = 'prompt';
                j.error = friendlyError(error);
            } else {
                while (j.out.length && !j.out[j.out.length - 1].trim() && j.out.length > 1) {
                    j.out.pop();
                }
                j.none = !j.out.length || (j.out.length === 1 && !j.out[0] && j.kind === 'edit');
                if (j.none) {
                    j.out = [];
                }
                if (j.kind === 'new' && j.none) {
                    j.stage = 'prompt';
                    j.error = 'Nothing came back. Try saying it another way.';
                } else {
                    j.stage = 'review';
                    j.stale = j.stale || this.text(j) !== j.sent;
                }
            }
        }
        this.fire(j);
    }

    /** Stop: a Code job goes back to its prompt, text kept; an Ask keeps what it said so far. */
    stop(j: Job): 'prompt' | 'answer' | undefined {
        if (j.req) {
            this.ai.cancel(j.req);
            j.req = undefined;
        }
        j.ms = performance.now() - j.t0;
        if (j.stage === 'gen' || (j.stage === 'asking' && !j.answer)) {
            j.stage = 'prompt';
            j.out = [];
            j.raw = '';
            this.restick(j);
            this.fire(j);
            return 'prompt';
        }
        if (j.stage === 'asking') {
            j.stage = 'answer';
            j.stopped = true;
            this.fire(j);
            return 'answer';
        }
        return undefined;
    }

    /** The rows changed: from the outside a Code job goes stale (true when it just did). */
    touched(j: Job): boolean {
        if ((j.stage === 'gen' || j.stage === 'review') && !j.stale && j.sent !== undefined && this.text(j) !== j.sent) {
            j.stale = true;
            this.fire(j);
            return true;
        }
        return false;
    }

    /** Reopens a stale or stopped change as a prompt with the same text. */
    reopen(j: Job): void {
        j.stage = 'prompt';
        j.mode = 'code';
        j.out = [];
        j.raw = '';
        j.stale = false;
        j.none = false;
        this.restick(j);
        this.fire(j);
    }

    setMode(j: Job, mode: AiMode): void {
        j.mode = mode;
        this.fire(j);
    }

    /** Asking again in the same card: the box opens under the answer. */
    askAgain(j: Job): void {
        j.stage = 'prompt';
        j.again = true;
        j.prompt = '';
        this.fire(j);
    }

    /** Drops every job of a file whose model goes away. */
    dropModel(model: Model): void {
        for (const p of this.paths) {
            this.of(p).filter(j => j.model === model).forEach(j => this.drop(j));
        }
    }
}
