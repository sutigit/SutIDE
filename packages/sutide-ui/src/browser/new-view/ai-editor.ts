// *****************************************************************************
// ⌘I in the open file (rock 12): the jobs of ai-jobs.ts, drawn into the editor.
//
// ⌘I opens a prompt card above the line you are on (or the lines you selected,
// or an empty line to write into). Enter sends it, in Code and in Ask; ⇧Enter is
// a new line, Tab switches Code / Ask, ⌘I closes it, Esc does nothing.
//
// CODE: the rows are struck while the AI writes the new code under them, and
// your cursor is free: move, edit, start more prompts. The new code is not in
// the file until you accept it (so saving writes only what you accepted). The
// cursor never lands on struck rows, only on the new code, where the review keys
// work: Tab / Enter accept, Esc rejects, ⌘I accepts and prompts again, v / V and
// y yank, [ ] jump to the start and end. Stop turns a change back into an open
// prompt with its text kept.
//
// ASK: a question is a job on its rows too, and the rows stay yours to edit.
// While your cursor is on them the answer opens inside the card, above the
// question; it folds when you leave. Tab closes it, ⌘I asks again in the same
// card (it keeps its height), Esc or Space stops it.
//
// MOTION (locked by Ben, 1 Jan): space that opens or closes above your row moves
// the view by as much (code-camera.ts shift), so your row holds still; then the
// camera glides to where the view settles. Cards open: the space first, then the
// card fades in; close: the card fades out, then the space closes.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as monaco from '@theia/monaco-editor-core';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { isOSX } from '@theia/core/lib/common/os';
import { AiJobs, Job } from './ai-jobs.js';
import { CodeCamera } from './code-camera.js';
import { LeafVim } from './leaf-vim.js';
import { md } from './markdown.js';
import '../../../src/browser/new-view/ai-editor.css';
import { scrollKey } from './answer-scroll.js';

type Control = monaco.editor.ICodeEditor;

export interface AiEditorHost {
    path(): string | undefined;
    flash(message: string): void;
    /** the header and the diff look again */
    changed(): void;
    /** j moves up (Ben's keys) */
    jUp(): boolean;
    /** back to the tree (h at the line start) */
    toTree(): void;
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeIO = (t: number) => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const SPACE_MS = 340;
const FADE_MS = 180;
const TRADE_MS = 300;
const SEND = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const K = (k: string) => `<kbd>${k}</kbd>`;
const SEP = '<i>·</i>';

/** the answer area: about a third of the window, plus its 8 px margin */
const ansFull = () => Math.round(window.innerHeight * 0.34);

interface Anim { from: number; to: number; t0: number; d: number; set: (v: number) => void; done?: () => void; ease?: (t: number) => number }

/** One job as drawn in the editor. */
interface View {
    job: Job;
    /** the card's zone, above the rows */
    cardZone?: string;
    wrap: HTMLElement;
    card: HTMLElement;
    cardH: number;
    /** while the card opens or closes: the space it takes (undefined = its full height) */
    space?: number;
    closing?: boolean;
    opening?: boolean;
    /** asking again: the answer's height as the box left it */
    fit?: number;
    /** opening where the view has to move anyway: the view rides the space's own curve, from `s0` */
    glide?: boolean;
    s0?: number;
    /** the opening's eased progress, 0 to 1 */
    k?: number;
    /** asking again: the question the answer on screen answers */
    asked?: string;
    /** the answer area's height on screen */
    ansH: number;
    ansWant?: number;
    /** the new code's zone, under the rows */
    rowsZone?: string;
    rows?: HTMLElement;
    margin?: HTMLElement;
    rowsH: number;
    /** what the card shows now, to redraw only when it changes */
    sig?: string;
    rowsSig?: string;
    colored?: { text: string; html: string[] };
}

interface VCursor { job: Job; row: number; col: number; vmode?: 'v' | 'V'; va?: number }

export class AiEditor implements Disposable {

    protected readonly toDispose = new DisposableCollection();
    protected readonly views = new Map<number, View>();
    protected readonly anims = new Map<string, Anim>();
    protected raf = 0;
    /** the open prompt (the one card you type in) */
    open: Job | undefined;
    /** the cursor inside a job's new code (or on the code it is writing) */
    vc: VCursor | undefined;
    /** the Ask sent last: on its first row, with its answer open, the view settles on its card (Ben, 1 Jan, locked) */
    protected lastAsk: Job | undefined;
    protected placing = false;
    protected applying = false;
    protected lastLine = 1;
    protected lastCol = 1;
    protected gPending = false;
    /** a vim count typed on the AI's rows (44G) */
    protected count = '';

    /** Counts and G / gg on the AI's rows: they leave for that line. Handled: true. */
    protected lineKey(k: string, stay: boolean): boolean {
        if (/^[1-9]$/.test(k) || (k === '0' && this.count)) {
            this.count += k;
            return true;
        }
        const n = this.count ? Math.min(+this.count, this.model!.getLineCount()) : undefined;
        if (k === 'G' || (k === 'g' && this.gPending)) {
            this.count = '';
            this.gPending = false;
            if (!stay) {
                const to = n ?? (k === 'G' ? this.model!.getLineCount() : 1);
                this.leaveTo(to, n === undefined && k === 'G');
            }
            return true;
        }
        if (k !== 'g') {
            this.count = '';
        }
        return false;
    }
    protected readonly decos: monaco.editor.IEditorDecorationsCollection;
    protected readonly pill: HTMLElement;
    protected pillOn = '';
    protected readonly map: HTMLElement;
    protected numbers = '';

    constructor(
        protected readonly control: Control,
        protected readonly vim: LeafVim | undefined,
        protected readonly jobs: AiJobs,
        protected readonly camera: CodeCamera,
        protected readonly host: AiEditorHost,
        protected readonly edEl: HTMLElement
    ) {
        this.decos = control.createDecorationsCollection();
        this.pill = document.createElement('div');
        this.pill.className = 'ai-pill';
        this.pill.addEventListener('mousedown', e => {
            e.preventDefault();
            const j = this.pillJob();
            if (j && (j.stage === 'gen' || j.stage === 'asking')) {
                this.stop(j);
            }
        });
        this.map = document.createElement('div');
        this.map.className = 'ai-map';
        this.map.addEventListener('mousedown', e => {
            const id = (e.target as HTMLElement).dataset.job;
            const j = id && this.jobs.of(this.path).find(x => x.id === +id);
            if (j) {
                e.preventDefault();
                this.jumpTo(j);
            }
        });
        edEl.append(this.pill, this.map);
        camera.cursorTop = () => this.vc && this.views.get(this.vc.job.id)?.rowsZone ? this.rowsTop(this.vc.job) + this.vc.row * this.lh : undefined;
        camera.aim = () => this.aim();
        this.toDispose.push(jobs.onDidChange(j => j.model === control.getModel() && this.sync()));
        this.toDispose.push(control.onDidChangeModel(() => this.modelChanged()));
        this.toDispose.push(control.onDidChangeCursorPosition(e => this.cursorMoved(e)));
        this.toDispose.push(control.onDidLayoutChange(() => this.layoutChanged()));
        this.toDispose.push(control.onDidScrollChange(() => this.drawMap()));
        this.toDispose.push(control.onDidChangeModelContent(() => this.contentChanged()));
        jobs.refuse = model => model === control.getModel() && !this.applying && control.hasTextFocus();
        jobs.onRefused = () => host.flash('The AI is working on these lines');
        this.toDispose.push(Disposable.create(() => {
            cancelAnimationFrame(this.raf);
            this.clearViews();
            this.pill.remove();
            this.map.remove();
        }));
    }

    protected get path(): string | undefined {
        return this.host.path();
    }

    protected get model(): monaco.editor.ITextModel | null {
        return this.control.getModel();
    }

    protected get lh(): number {
        return this.control.getOption(monaco.editor.EditorOption.lineHeight);
    }

    /** Keys are ours (an open prompt, or the cursor in a job's code). */
    get busy(): boolean {
        return !!this.open || !!this.vc;
    }

    /** The open file has jobs (the diff steps aside for them). */
    get hasJobs(): boolean {
        return this.jobs.has(this.path ?? '');
    }

    get badge(): string | undefined {
        if (this.vc?.job.stage === 'review') {
            return this.vc.vmode ? 'VISUAL' : 'REVIEW';
        }
        if (this.open?.mode === 'ask') {
            return 'ASK';
        }
        return undefined;
    }

    hint(): string | undefined {
        if (this.busy || !this.vim || (this.vim.mode !== 'normal' && this.vim.mode !== 'visual')) {
            return undefined;
        }
        const j = this.jobHere();
        if (j && (j.stage === 'answer')) {
            return 'ask again';
        }
        const t = this.target();
        return t.start !== t.end ? 'change selection' : t.kind === 'new' ? 'write code' : 'change line';
    }

    // ------------------------------------------------------------------ geometry

    protected lineTop(line: number): number {
        return this.control.getTopForLineNumber(line);
    }

    /** the top of a job's new code, in content pixels */
    protected rowsTop(j: Job): number {
        const [, z] = this.jobs.span(j);
        return this.lineTop(z) + this.lh;
    }

    /** the card's top, in content pixels */
    protected cardTop(v: View): number {
        const [a] = this.jobs.span(v.job);
        return this.lineTop(a) - v.cardH;
    }

    /** where your cursor row is, in content pixels */
    protected curTop(): number {
        const t = this.camera.cursorTop();
        if (t !== undefined) {
            return t;
        }
        return this.lineTop(this.control.getPosition()?.lineNumber ?? 1);
    }

    /** the card's full height once its motions are through */
    protected finalH(v: View): number {
        if (v.closing) {
            return 0;
        }
        return this.naturalH(v) - v.ansH + (v.ansWant ?? v.ansH);
    }

    /**
     * Where the view settles: an open prompt, or an Ask just sent, as central as possible with its card
     * and rows (the card's top at least 8 px from the view's top; the rows clip at the bottom). Else the
     * cursor row centred.
     */
    /** The last sent Ask, when your cursor is on its first row with its answer open: the view settles on its card. */
    protected settleAsk(): Job | undefined {
        const j = this.lastAsk;
        if (!j || this.open || !this.jobs.live(j) || j.model !== this.model) {
            return undefined;
        }
        const line = this.control.getPosition()?.lineNumber;
        return line === this.jobs.span(j)[0] && this.askOpen(j) ? j : undefined;
    }

    protected aim(): number | undefined {
        const j = this.open ?? this.settleAsk();
        const v = j && this.views.get(j.id);
        if (!v || !j || !this.jobs.live(j)) {
            return undefined;
        }
        const [a, z] = this.jobs.span(j);
        const top = this.cardTop(v);
        /* the card's growth still to come (opening, or the answer area opening): the camera gets it
           frame by frame through shift(), so it is taken off here and the glide lands in one go */
        const grow = this.finalH(v) - v.cardH;
        const cur = this.curTop();
        const pending = top < cur ? grow : 0;
        /* the rows as central as they can be (as if the card appeared on top of your cursor), on the final layout */
        const rowsTop = this.lineTop(a) + grow;
        const bottom = this.lineTop(z) + this.lh + grow;
        const ht = this.control.getLayoutInfo().height;
        const centre = (rowsTop + bottom) / 2 - ht / 2;
        let t = Math.min(centre, top - 8);
        if (j === this.open && v.opening && t >= 0 && (v.glide || Math.abs(t - (this.control.getScrollTop() + pending)) > this.lh)) {
            /* the view has to move anyway (a tall selection, rows off-centre): holding your row while the
               camera also moves would swing the code one way and back. So the card opens without holding
               and the camera glides to the settle point, in one motion */
            if (!v.glide) {
                v.glide = true;
                v.s0 = this.control.getScrollTop();
            }
            return t;
        }
        if (j === this.open && t < 0) {
            /* near the top of the file: your row holds while the card opens, until the card's top is 8 px
               from the view's top; only what that refuses moves the code down */
            t = Math.min(this.control.getScrollTop() + pending, top - 8);
        }
        if (j !== this.open) {
            /* right after sending: your row never comes within 40 px of the view's edges */
            const c = cur + pending;
            t = Math.min(Math.max(t, c + this.lh + 40 - ht), c - 40);
        }
        return t - pending;
    }

    // ------------------------------------------------------------------ keys

    /** Keys go here first while the file is open. True when taken. */
    key(e: KeyboardEvent): boolean {
        const mod = isOSX ? e.metaKey : e.ctrlKey;
        const cmdI = mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i';
        const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
        const v = this.open && this.views.get(this.open.id);
        const box = v?.card.querySelector('textarea');
        if (this.open && box && document.activeElement === box) {
            return this.promptKey(this.open, e, cmdI, plain);
        }
        if (this.open && box && this.open.stage === 'prompt' && (this.control.hasTextFocus() || document.activeElement === document.body)) {
            /* while a prompt is open, the keys are the prompt's: they never move the cursor in the code.
               Shortcuts (⌘S, ⌘L, ⌃O...) stay the app's */
            if ((e.metaKey || e.ctrlKey) && !cmdI) {
                if (mod && !e.altKey && ['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyZ'].includes(e.code)) {
                    /* editing keys are the prompt's: the box takes focus and the browser does the rest there */
                    box.focus({ preventScroll: true });
                    e.stopPropagation();
                }
                return false;
            }
            box.focus({ preventScroll: true });
            if (this.promptKey(this.open, e, cmdI, plain)) {
                return true;
            }
            /* the focus moved in keydown, so the browser delivers the key itself to the box (a dead key's
               composed letter too); the code never sees it */
            e.stopPropagation();
            return false;
        }
        if (this.vc) {
            return this.take(e, this.vc.job.stage === 'gen' ? this.genKey(e, cmdI, plain) : this.reviewKey(e, cmdI, plain));
        }
        if (this.open && cmdI) {
            box?.focus();
            return this.take(e, true);
        }
        if (!this.control.hasTextFocus() || !this.model) {
            return false;
        }
        const here = this.jobHere();
        const normal = this.vim?.mode === 'normal';
        if (here && (here.stage === 'asking' || here.stage === 'answer') && (normal || this.vim?.mode === 'visual')) {
            if (here.stage === 'asking' && plain && (e.key === 'Escape' || e.key === ' ')) {
                this.stop(here);
                return this.take(e, true);
            }
            if (plain && !e.shiftKey && e.key === 'Tab') {
                this.closeJob(here);
                return this.take(e, true);
            }
            if (scrollKey(e, this.views.get(here.id)?.card.querySelector<HTMLElement>('.ai-ans'))) {
                return true;
            }
            if (cmdI) {
                if (here.stage === 'asking') {
                    this.host.flash('Still thinking · Space or Esc stops it');
                } else {
                    this.askAgain(here);
                }
                return this.take(e, true);
            }
        }
        if (cmdI && this.vim && (normal || this.vim.mode === 'visual')) {
            this.openPrompt();
            return this.take(e, true);
        }
        /* never edit under the AI: the keys that would join into its rows */
        const pos = this.control.getPosition();
        if (pos && plain) {
            const guarded = (line: number) => {
                const j = this.jobs.at(this.path ?? '', line);
                return !!j && (j.stage === 'gen' || j.stage === 'review');
            };
            const sel = this.control.getSelection();
            const empty = !sel || sel.isEmpty();
            const ins = this.vim?.mode === 'insert';
            if (empty && ((ins && e.key === 'Backspace' && pos.column === 1 && guarded(pos.lineNumber - 1))
                || (ins && e.key === 'Delete' && pos.column === this.model.getLineMaxColumn(pos.lineNumber) && guarded(pos.lineNumber + 1))
                || (normal && e.key === 'J' && guarded(pos.lineNumber + 1)))) {
                this.host.flash('The AI is working on these lines');
                return this.take(e, true);
            }
        }
        return false;
    }

    protected take(e: KeyboardEvent, taken: boolean): boolean {
        if (taken) {
            e.preventDefault();
            e.stopPropagation();
        }
        return taken;
    }

    protected promptKey(j: Job, e: KeyboardEvent, cmdI: boolean, plain: boolean): boolean {
        if (j.again && scrollKey(e, this.views.get(j.id)?.card.querySelector<HTMLElement>('.ai-ans'))) {
            return true;
        }
        if (e.key === 'Escape') {
            /* Esc does not close the prompt (Ben, 1 Jan): only ⌘I does */
            return this.take(e, true);
        }
        if (plain && !e.shiftKey && e.key === 'Tab') {
            this.setMode(j, j.mode === 'ask' ? 'code' : 'ask');
            return this.take(e, true);
        }
        if (cmdI) {
            if (j.again) {
                this.closeAgain(j);
            } else {
                this.closeJob(j);
            }
            return this.take(e, true);
        }
        if (plain && !e.shiftKey && e.key === 'Enter') {
            this.sendOpen();
            return this.take(e, true);
        }
        return false;
    }

    /** The cursor rests on code being written: Space / Esc stop it, j / k move on. */
    protected genKey(e: KeyboardEvent, cmdI: boolean, plain: boolean): boolean {
        const j = this.vc!.job;
        if (plain && (e.key === ' ' || e.key === 'Escape' || e.key === 'Backspace')) {
            this.stop(j);
            return true;
        }
        if (cmdI) {
            this.host.flash('The AI is still writing here · Space or Esc stops it');
            return true;
        }
        if (!plain) {
            return false;
        }
        if (this.lineKey(e.key, false)) {
            return true;
        }
        if (e.key === 'h' || e.key === 'ArrowLeft') {
            this.leaveLeft();
            return true;
        }
        const d = this.vertical(e.key);
        if (d) {
            this.leave(d);
        } else if (e.key === 'g') {
            this.gPending = true;
            return true;
        }
        this.gPending = false;
        return true;
    }

    protected vertical(key: string): -1 | 1 | 0 {
        const up = this.host.jUp() ? 'j' : 'k';
        const down = up === 'j' ? 'k' : 'j';
        return key === up || key === 'ArrowUp' ? -1 : key === down || key === 'ArrowDown' ? 1 : 0;
    }

    /** In a finished change's new code: vim-like moves over it, read only, and the review keys. */
    protected reviewKey(e: KeyboardEvent, cmdI: boolean, plain: boolean): boolean {
        const vc = this.vc!, j = vc.job, rows = j.none ? [''] : j.out;
        if (!plain && !cmdI) {
            return false;
        }
        const k = e.key;
        if (j.stale && (k === 'Tab' || k === 'Enter')) {
            this.host.flash('The code changed under this change · Esc rejects it, ⌘I sends it again');
            return true;
        }
        if (j.stale && cmdI) {
            this.vcOff();
            this.open = j;
            this.jobs.reopen(j);
            this.placeCursor(this.jobs.span(j)[0], 1);
            this.sync();
            this.focusBox(j);
            return true;
        }
        if (k === 'Tab' || k === 'Enter') {
            this.accept(j);
            return true;
        }
        if (cmdI) {
            this.acceptAndPrompt(j);
            return true;
        }
        if (k === 'Escape') {
            if (vc.vmode) {
                vc.vmode = undefined;
                this.drawRows(j);
                this.host.changed();
            } else {
                this.reject(j);
            }
            return true;
        }
        if (['u', 'i', 'a', 'o', 'x', 'p', 'I', 'A', 'O', 'X', 'P', 's', 'S', 'c', 'C', 'd', 'D', 'r', 'R'].includes(k)) {
            this.host.flash('Accept with Tab or reject with Esc first');
            return true;
        }
        if (k === 'v' || k === 'V') {
            const m = k === 'v' ? 'v' : 'V';
            if (vc.vmode === m) {
                vc.vmode = undefined;
            } else {
                if (!vc.vmode) {
                    vc.va = vc.row;
                }
                vc.vmode = m;
            }
            this.drawRows(j);
            this.host.changed();
            return true;
        }
        if (k === 'y' && vc.vmode) {
            const [a, z] = this.vsel(vc);
            const text = rows.slice(a, z + 1).join('\n') + '\n';
            navigator.clipboard?.writeText(text).catch(() => undefined);
            vc.vmode = undefined;
            this.drawRows(j);
            this.host.changed();
            this.host.flash(`Yanked ${z - a + 1} line${z > a ? 's' : ''}`);
            return true;
        }
        if (k === ']' || k === '[') {
            this.vcMove(k === ']' ? rows.length - 1 : 0, 0);
            return true;
        }
        const d = this.vertical(k);
        if (d) {
            this.count = '';
            const to = vc.row + d;
            if (to < 0 || to >= rows.length) {
                if (!vc.vmode) {
                    this.leave(d);
                }
                return true;
            }
            this.vcMove(to, vc.col);
            return true;
        }
        if (this.lineKey(k, !!vc.vmode)) {
            return true;
        }
        this.gPending = k === 'g';
        if ((k === 'h' || k === 'ArrowLeft') && vc.col === 0 && !vc.vmode) {
            this.leaveLeft();
            return true;
        }
        const t = rows[vc.row] ?? '';
        const last = Math.max(0, t.length - 1);
        let col = vc.col;
        switch (k) {
            case 'h': case 'ArrowLeft': col = Math.max(0, col - 1); break;
            case 'l': case 'ArrowRight': col = Math.min(last, col + 1); break;
            case '0': case 'Home': col = 0; break;
            case '^': col = Math.max(0, t.search(/\S/)); break;
            case '$': case 'End': col = last; break;
            case 'w': { const m = /\W*\w*\W*/y; m.lastIndex = col; const r = m.exec(t); col = Math.min(last, col + Math.max(1, r?.[0].length ?? 1)); break; }
            case 'e': { const re = /\w+/g; let m; while ((m = re.exec(t))) { if (m.index + m[0].length - 1 > col) { col = m.index + m[0].length - 1; break; } } break; }
            case 'b': { const re = /\w+/g; let m, best = 0; while ((m = re.exec(t)) && m.index < col) { best = m.index; } col = best; break; }
            default: return true;
        }
        this.vcMove(vc.row, col);
        return true;
    }

    protected vsel(vc: VCursor): [number, number] {
        const a = vc.va ?? vc.row;
        return a < vc.row ? [a, vc.row] : [vc.row, a];
    }

    protected vcMove(row: number, col: number): void {
        const vc = this.vc!;
        const t = (vc.job.none ? [''] : vc.job.out)[row] ?? '';
        vc.row = row;
        vc.col = Math.max(0, Math.min(col, Math.max(0, t.length - 1)));
        this.drawRows(vc.job);
        this.camera.follow();
        this.host.changed();
    }

    // ------------------------------------------------------------------ moving in and out of jobs

    protected jobHere(): Job | undefined {
        const line = this.control.getPosition()?.lineNumber;
        return line ? this.jobs.at(this.path ?? '', line) : undefined;
    }

    /** Leaves the job's code for the line above or below it. */
    /** h at the start of the AI's rows: back to the tree, as from any line start (the job goes on). */
    protected leaveLeft(): void {
        const j = this.vc!.job, [a, z] = this.jobs.span(j);
        const line = a > 1 ? a - 1 : Math.min(z + 1, this.model!.getLineCount());
        this.vcOff();
        this.placeCursor(line, 1);
        this.refresh();
        this.host.toTree();
    }

    protected leave(d: -1 | 1): void {
        const j = this.vc!.job, [a, z] = this.jobs.span(j);
        const line = d < 0 ? a - 1 : z + 1;
        if (line < 1 || line > this.model!.getLineCount()) {
            return;
        }
        this.leaveTo(line, d > 0);
    }

    protected leaveTo(line: number, down: boolean): void {
        const col = this.vc?.col ?? 0;
        this.vcOff();
        this.placeCursor(line, col + 1);
        this.landOn(line, down);
        this.camera.follow();
        this.refresh();
    }

    /** Landing on a job's rows puts the cursor on the code it writes, or into its new code. Never on struck rows. */
    protected landOn(line: number, down: boolean): boolean {
        const j = this.jobs.at(this.path ?? '', line);
        if (!j || (j.stage !== 'gen' && j.stage !== 'review')) {
            return false;
        }
        const rows = j.none ? [''] : j.out;
        const row = j.stage === 'gen' || down ? 0 : rows.length - 1;
        this.vc = { job: j, row, col: 0 };
        this.vc.col = Math.max(0, Math.min(this.lastCol - 1, Math.max(0, (rows[row] ?? '').length - 1)));
        this.edEl.classList.add('ai-vc');
        this.control.updateOptions({ renderLineHighlight: 'none' });
        this.placeCursor(this.jobs.span(j)[0], 1);
        this.drawRows(j);
        this.camera.follow();
        this.host.changed();
        return true;
    }

    protected vcOff(): void {
        const j = this.vc?.job;
        this.vc = undefined;
        this.edEl.classList.remove('ai-vc');
        this.control.updateOptions({ renderLineHighlight: 'line' });
        if (j && this.jobs.live(j)) {
            this.drawRows(j);
        }
    }

    protected placeCursor(line: number, column: number): void {
        const model = this.model!;
        line = Math.max(1, Math.min(line, model.getLineCount()));
        this.placing = true;
        try {
            this.control.setPosition({ lineNumber: line, column: Math.max(1, Math.min(column, model.getLineMaxColumn(line))) });
        } finally {
            this.placing = false;
        }
        this.lastLine = line;
    }

    protected cursorMoved(e: monaco.editor.ICursorPositionChangedEvent): void {
        const line = e.position.lineNumber;
        if (this.placing) {
            return;
        }
        const from = this.lastLine;
        this.lastLine = line;
        this.lastCol = e.position.column;
        if (this.vc) {
            /* moved from outside (the mouse, a search): the cursor leaves the job's code */
            this.vcOff();
        }
        if (this.open && this.open.stage === 'prompt' && (this.control.hasTextFocus())) {
            /* an unsent prompt you move away from is dropped */
            const [a, z] = this.jobs.span(this.open);
            if (line < a || line > z || e.source === 'mouse') {
                this.closeJob(this.open);
            }
        }
        this.landOn(line, line >= from);
        this.refresh();
        if (e.source !== 'mouse') {
            /* the camera aimed before this ran: aim again now the prompt, the job cursor and the Ask rule are up to date */
            this.camera.follow();
        }
    }

    /** Clicking a mark on the right edge jumps to its change. */
    protected jumpTo(j: Job): void {
        const [a] = this.jobs.span(j);
        this.vcOff();
        this.placeCursor(a, 1);
        if (!this.landOn(a, true)) {
            this.control.setPosition({ lineNumber: a, column: 1 });
        }
        this.control.focus();
        this.camera.follow();
        this.refresh();
    }

    // ------------------------------------------------------------------ the prompt

    protected target(): { start: number; end: number; kind: 'edit' | 'new' } {
        const model = this.model!;
        const sel = this.control.getSelection();
        if (sel && !sel.isEmpty()) {
            const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
            return { start: sel.startLineNumber, end, kind: 'edit' };
        }
        const line = this.control.getPosition()?.lineNumber ?? 1;
        return { start: line, end: line, kind: model.getLineContent(line).trim() ? 'edit' : 'new' };
    }

    protected openPrompt(): void {
        const path = this.path, model = this.model;
        if (!path || !model) {
            return;
        }
        const t = this.target();
        if (this.vim?.mode === 'visual') {
            this.vim.escape();
        }
        this.creating = true;
        let j: Job | undefined;
        try {
            j = this.jobs.create(path, model, t.start, t.end, t.kind);
        } finally {
            this.creating = false;
        }
        if (!j) {
            this.host.flash('The AI is already working on these lines');
            return;
        }
        if (this.open) {
            this.closeJob(this.open);
        }
        this.open = j;
        this.jobs.warm('code');
        /* the card first, then the cursor: the camera aims as the cursor moves, and it needs the card to aim at */
        this.sync();
        this.placeCursor(t.start, this.control.getPosition()?.column ?? 1);
        /* the view heads for the prompt at once, alongside the space opening and the fade: one motion */
        this.camera.follow();
        this.focusBox(j);
        this.host.changed();
    }

    protected focusBox(j: Job, quiet = false): void {
        const box = this.views.get(j.id)?.card.querySelector('textarea');
        if (!box || document.activeElement === box) {
            return;
        }
        if (quiet && !this.control.hasTextFocus() && document.activeElement !== document.body) {
            /* you clicked somewhere else while it opened: that stands */
            return;
        }
        /* only once it is in the page: before that, focus() does nothing */
        if (box.isConnected) {
            box.focus({ preventScroll: true });
        }
        if (!quiet) {
            requestAnimationFrame(() => this.open === j && box.isConnected && document.activeElement !== box && box.focus({ preventScroll: true }));
        }
    }

    protected setMode(j: Job, mode: 'code' | 'ask'): void {
        /* asking again, Code folds the answer away softly and Ask brings it back (drawCard) */
        this.jobs.setMode(j, mode);
        this.jobs.warm(mode);
        this.camera.follow();
        this.focusBox(j);
        this.host.changed();
    }

    protected sendOpen(): void {
        const j = this.open;
        const v = j && this.views.get(j.id);
        const box = v?.card.querySelector('textarea');
        if (!j || !box) {
            return;
        }
        const text = box.value.replace(/\s+$/, '');
        if (!text.trim()) {
            this.host.flash(j.mode === 'ask' ? 'Write a question first' : 'Describe the code first');
            return;
        }
        this.open = undefined;
        const keep = j.again && j.mode === 'ask' ? v!.card.offsetHeight : 0;
        const [a] = this.jobs.span(j);
        this.placeCursor(a, this.lastCol);
        this.control.focus();
        if (j.mode === 'ask') {
            this.lastAsk = j;
        }
        this.jobs.send(j, text);
        if (keep) {
            this.keepCard(v!, keep);
        }
        if (j.mode === 'code') {
            /* your cursor is free at once, resting on the code being written */
            this.landOn(a, true);
        }
        this.refresh();
        this.camera.follow();
        this.host.changed();
    }

    /** Closes a card: it fades out, then its space closes, then the view glides to your row. */
    protected closeJob(j: Job): void {
        if (this.open === j) {
            this.open = undefined;
        }
        if (this.lastAsk === j) {
            this.lastAsk = undefined;
        }
        if (this.vc?.job === j) {
            this.vcOff();
        }
        const v = this.views.get(j.id);
        this.views.delete(j.id);
        this.jobs.drop(j);
        if (v) {
            this.fadeOut(v);
        }
        if (document.activeElement && this.edEl.contains(document.activeElement) && !this.control.hasTextFocus()) {
            this.control.focus();
        }
        this.refresh();
        this.host.changed();
    }

    /** Asking again: the box opens in the same card under the answer, and the card keeps its height. */
    protected askAgain(j: Job): void {
        const v = this.views.get(j.id);
        const keep = v ? v.card.offsetHeight : 0;
        const box0 = (v?.card.querySelector('.ai-inbox') as HTMLElement | null)?.offsetHeight ?? 0;
        const ans = v?.ansH ?? 0;
        if (this.open) {
            this.closeJob(this.open);
        }
        this.open = j;
        if (v) {
            v.asked = j.prompt;
        }
        this.jobs.askAgain(j);
        this.jobs.warm('ask');
        if (v) {
            this.drawCard(v);
            const box = v.card.querySelector('.ai-inbox') as HTMLElement;
            const ansEl = v.card.querySelector('.ai-ans') as HTMLElement | null;
            const box1 = box.offsetHeight;
            const to = Math.max(80, ans - (v.card.offsetHeight - keep));
            v.fit = to;
            const put = (a: number, b: number) => {
                v.ansH = v.ansWant = a;
                if (ansEl) {
                    ansEl.style.height = `${a}px`;
                }
                box.style.height = `${b}px`;
            };
            if (!calm() && (Math.abs(to - ans) > 1 || Math.abs(box1 - box0) > 1)) {
                /* the box and the answer trade height; the card keeps its own */
                box.style.overflow = 'hidden';
                this.animate(`trade${j.id}`, 0, 1, TRADE_MS, k => put(ans + (to - ans) * k, box0 + (box1 - box0) * k), () => {
                    box.style.height = box.style.overflow = '';
                });
            } else {
                put(to, box1);
                box.style.height = '';
            }
        }
        this.relayout();
        this.camera.follow();
        this.focusBox(j);
        this.host.changed();
    }

    /** ⌘I in the ask-again box closes only the box: the answer stays. */
    protected closeAgain(j: Job): void {
        const v = this.views.get(j.id);
        const keep = v?.card.offsetHeight;
        j.again = false;
        j.stage = 'answer';
        /* back to the answer: it shows the question it answers again */
        j.prompt = v?.asked ?? j.prompt;
        this.open = undefined;
        this.control.focus();
        this.jobs.fire(j);
        if (v && keep) {
            this.keepCard(v, keep);
        }
        this.host.changed();
    }

    /**
     * The box just gave way to the question's text (⌘I back to the answer, or sending again): the answer
     * takes the height the box gave up, so the card keeps its size, then eases to its own size.
     */
    protected keepCard(v: View, keep: number): void {
        const ansEl = v.card.querySelector('.ai-ans') as HTMLElement | null;
        this.anims.delete(`ans${v.job.id}`);
        this.anims.delete(`trade${v.job.id}`);
        const a = Math.max(0, v.ansH + keep - v.card.offsetHeight);
        v.ansH = a;
        v.ansWant = undefined;
        v.fit = undefined;
        if (ansEl) {
            ansEl.style.height = `${a}px`;
            ansEl.style.marginBottom = a > 0.5 ? '8px' : '0px';
        }
        this.ansTo(v, this.askOpen(v.job) ? ansFull() : 0);
        this.relayout();
    }

    protected stop(j: Job): void {
        const toPrompt = j.stage === 'gen' || (j.stage === 'asking' && !j.answer);
        if (toPrompt) {
            if (this.vc?.job === j) {
                this.vcOff();
            }
            if (this.open && this.open !== j) {
                this.closeJob(this.open);
            }
            this.open = j;
        }
        const r = this.jobs.stop(j);
        if (r === 'prompt') {
            this.placeCursor(this.jobs.span(j)[0], 1);
            this.keepRow(() => this.sync());
            this.focusBox(j);
            this.host.flash(j.mode === 'ask' ? 'Stopped · your question is kept' : 'Stopped · your prompt is kept');
        } else if (r === 'answer') {
            this.host.flash('Stopped · the answer so far is kept');
        }
        this.host.changed();
    }

    // ------------------------------------------------------------------ review

    protected accept(j: Job, quiet = false): { start: number; count: number } {
        const model = j.model, [a, z] = this.jobs.span(j);
        const rows = j.none ? [] : j.out;
        const k = this.vc?.job === j ? this.vc.row : 0, col = this.vc?.job === j ? this.vc.col : 0;
        let range: monaco.Range, text: string;
        if (!rows.length && j.kind === 'edit') {
            range = z < model.getLineCount() ? new monaco.Range(a, 1, z + 1, 1)
                : a > 1 ? new monaco.Range(a - 1, model.getLineMaxColumn(a - 1), z, model.getLineMaxColumn(z)) : new monaco.Range(a, 1, z, model.getLineMaxColumn(z));
            text = '';
        } else {
            range = new monaco.Range(a, 1, z, model.getLineMaxColumn(z));
            text = rows.join('\n');
        }
        this.keepRow(() => {
            this.vcOff();
            const v = this.views.get(j.id);
            this.views.delete(j.id);
            if (v) {
                /* the card fades out, then its space closes above you (your row stays) */
                this.fadeOut(v);
            }
            this.jobs.drop(j);
            this.applying = true;
            try {
                this.control.pushUndoStop();
                this.control.executeEdits('sutide.ai', [{ range, text, forceMoveMarkers: true }]);
                this.control.pushUndoStop();
            } finally {
                this.applying = false;
            }
            const line = rows.length ? a + Math.min(k, rows.length - 1) : Math.min(a, model.getLineCount());
            this.placeCursor(line, col + 1);
        });
        if (rows.length && !quiet) {
            const flash = this.control.createDecorationsCollection(rows.map((_, i) => ({
                range: new monaco.Range(a + i, 1, a + i, 1), options: { isWholeLine: true, className: 'ai-flash' }
            })));
            window.setTimeout(() => flash.clear(), 900);
        }
        this.refresh();
        this.host.changed();
        return { start: a, count: rows.length };
    }

    /** ⌘I in review: accept, then prompt on the selection or the line inside the new code, or else the whole block. */
    protected acceptAndPrompt(j: Job): void {
        const vc = this.vc!;
        const rows = j.none ? [] : j.out;
        let a = 0, z = rows.length - 1;
        if (vc.vmode) {
            [a, z] = this.vsel(vc);
        } else if ((rows[vc.row] ?? '').trim()) {
            a = z = vc.row;
        }
        const done = this.accept(j, true);
        if (!done.count) {
            return;
        }
        const s = done.start + a, e = done.start + Math.min(z, done.count - 1);
        this.placeCursor(s, 1);
        if (e > s) {
            this.control.setSelection(new monaco.Selection(s, 1, e, this.model!.getLineMaxColumn(e)));
        }
        this.openPrompt();
    }

    protected reject(j: Job): void {
        const [a] = this.jobs.span(j);
        const col = this.vc?.col ?? 0;
        this.keepRow(() => {
            this.vcOff();
            const v = this.views.get(j.id);
            this.views.delete(j.id);
            if (v) {
                /* the card fades out, then its space closes above you (your row stays) */
                this.fadeOut(v);
            }
            this.jobs.drop(j);
            this.placeCursor(a, col + 1);
        });
        this.host.flash('Change discarded');
        this.refresh();
        this.host.changed();
    }

    /** Runs a change of the layout, keeping your row where it is on screen. */
    protected keepRow(fn: () => void): void {
        if (this.keeping) {
            fn();
            return;
        }
        this.keeping = true;
        const y0 = this.curTop();
        try {
            fn();
        } finally {
            this.keeping = false;
        }
        const y1 = this.curTop();
        this.camera.shift(y1 - y0);
        if (this.camera.on) {
            /* a glide aimed during the change: aim it again on the new layout */
            this.camera.follow();
        }
    }

    protected keeping = false;

    // ------------------------------------------------------------------ drawing

    protected modelChanged(): void {
        /* another file: its prompt is dropped, its cursor leaves the code; its jobs keep running */
        if (this.open && this.open.stage === 'prompt' && this.jobs.live(this.open) && this.open.model !== this.model) {
            this.jobs.drop(this.open);
        }
        this.open = undefined;
        this.vc = undefined;
        this.edEl.classList.remove('ai-vc');
        this.control.updateOptions({ renderLineHighlight: 'line' });
        this.clearViews();
        this.sync(true);
    }

    protected layoutChanged(): void {
        for (const v of this.views.values()) {
            v.wrap.style.setProperty('--ai-w', `${this.cardWidth()}px`);
            this.drawMargin(v);
        }
        this.relayout();
    }

    protected cardWidth(): number {
        const info = this.control.getLayoutInfo();
        return Math.max(240, Math.min(720, info.width - info.contentLeft - info.verticalScrollbarWidth - 24));
    }

    /** Draws every job of the open file: cards, new code, marks. `instant`: at their final size (a file came up). */
    protected creating = false;

    sync(instant = false): void {
        if (this.creating) {
            return;
        }
        const model = this.model;
        const mine = model ? this.jobs.of(this.path).filter(j => j.model === model) : [];
        for (const [id, v] of this.views) {
            if (!mine.some(j => j.id === id)) {
                this.views.delete(id);
                this.fadeOut(v);
            }
        }
        if (this.open && !this.jobs.live(this.open)) {
            this.open = undefined;
        }
        if (this.vc && (!this.jobs.live(this.vc.job) || (this.vc.job.stage !== 'gen' && this.vc.job.stage !== 'review'))) {
            const j = this.vc.job;
            this.vcOff();
            if (j.stage === 'review' || j.stage === 'prompt') {
                this.landOn(this.jobs.span(j)[0], true);
            }
        }
        /* a prompt that came back with an error: it opens again if nothing else is open */
        for (const j of mine) {
            if (j.stage === 'prompt' && j !== this.open) {
                if (!this.open && j.error) {
                    this.open = j;
                    this.placeCursor(this.jobs.span(j)[0], 1);
                    this.focusBox(j);
                } else if (!j.error || this.open) {
                    if (j.error) {
                        this.host.flash(j.error);
                    }
                    this.jobs.drop(j);
                    continue;
                }
            }
        }
        /* code that finished while the cursor rested on it: the cursor steps into it */
        const live = this.jobs.of(this.path).filter(j => j.model === model);
        this.keepRow(() => {
            for (const j of live) {
                let v = this.views.get(j.id);
                if (!v) {
                    v = this.createView(j, instant);
                    this.views.set(j.id, v);
                }
                this.drawCard(v);
                this.drawRows(j);
            }
            this.relayout(false);
        });
        this.decorate();
        this.refresh();
        this.host.changed();
    }

    protected createView(j: Job, instant: boolean): View {
        const wrap = document.createElement('div');
        wrap.className = 'ai-zone';
        wrap.style.setProperty('--ai-w', `${this.cardWidth()}px`);
        const card = document.createElement('div');
        card.className = 'ai-card';
        wrap.appendChild(card);
        for (const ev of ['mousedown', 'pointerdown', 'click', 'dblclick', 'mouseup']) {
            card.addEventListener(ev, e => e.stopPropagation());
        }
        card.addEventListener('wheel', e => {
            const ans = (e.target as HTMLElement).closest('.ai-ans');
            if (ans && ans.scrollHeight > ans.clientHeight) {
                e.stopPropagation();
            }
        }, { passive: true });
        card.addEventListener('mousedown', e => {
            const t = e.target as HTMLElement;
            const m = t.closest<HTMLElement>('[data-m]');
            if (m && j.stage === 'prompt') {
                e.preventDefault();
                this.setMode(j, m.dataset.m as 'code' | 'ask');
            } else if (t.closest('.ai-send')) {
                e.preventDefault();
                if (this.open === j) {
                    this.sendOpen();
                }
            } else if (t.closest('.ch-cpy')) {
                e.preventDefault();
                const code = t.closest('pre')?.querySelector('code')?.textContent ?? '';
                navigator.clipboard?.writeText(code).catch(() => undefined);
                this.host.flash('Copied');
            }
        });
        const v: View = { job: j, wrap, card, cardH: 0, ansH: 0, rowsH: 0 };
        this.drawCard(v);
        const h = instant || calm() ? this.naturalH(v) : 0;
        v.cardH = h;
        v.cardZone = this.addZone({ afterLineNumber: this.jobs.span(j)[0] - 1, heightInPx: h, domNode: wrap, ordinal: 2, suppressMouseDown: true } as monaco.editor.IViewZone);
        if (instant || calm()) {
            /* drawn at once: it is in the page only after Monaco's next render, so measure it again then */
            requestAnimationFrame(() => this.relayout());
        } else {
            /* opening: the space first, then the card fades in */
            v.space = 0;
            v.opening = true;
            card.style.opacity = '0';
            /* the card's height is read every frame: Monaco puts the zone in the page on its next render,
               so before that the card has no size yet (it opened clipped, then snapped open on typing) */
            this.animate(`space${j.id}`, 0, 1, SPACE_MS, k => {
                v.k = k;
                v.space = k * this.naturalH(v);
                if (this.open === j && k < 1) {
                    this.focusBox(j, true);
                }
            }, () => {
                v.space = undefined;
                v.opening = false;
                card.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: 'ease-out' });
                card.style.opacity = '';
                this.relayout();
                this.camera.follow();
            });
        }
        return v;
    }

    /** the card's full height; before Monaco has put it in the page, the last fresh prompt card's (it has no size yet) */
    protected naturalH(v: View): number {
        if (!v.card.isConnected || !v.card.offsetHeight) {
            return this.guessH;
        }
        const h = v.card.offsetHeight + 16;
        if (v.job.stage === 'prompt' && !v.job.again && !v.job.error) {
            this.guessH = h;
        }
        return h;
    }

    protected guessH = 141;

    /** The card's parts for the job's stage. */
    protected drawCard(v: View): void {
        const j = v.job;
        const [a, z] = this.jobs.span(j);
        const n = z - a + 1;
        const ask = j.mode === 'ask';
        const sent = j.stage !== 'prompt';
        const asked = j.stage === 'asking' || j.stage === 'answer';
        const what = ask
            ? (n > 1 ? `Ask about ${n} lines` : j.kind === 'edit' ? 'Ask about this line' : 'Ask about the code here')
            : (j.kind === 'new' ? 'Write code' : n > 1 ? `Change ${n} lines` : 'Change line');
        const holder = ask
            ? `Ask anything about ${n > 1 ? 'these lines' : j.kind === 'edit' ? 'this line' : 'the code here'}…`
            : (j.kind === 'new' ? 'Describe the code to write here…' : n > 1 ? 'How should these lines change?' : 'How should this line change?');
        const showAns = asked || (j.again && !!j.answer);
        let head = `<span class="ai-what">${esc(what)}</span>`;
        if (showAns) {
            const thinking = j.stage === 'asking';
            const open = j.again || this.askOpen(j);
            const label = thinking ? (j.answer ? 'Answering' : 'Thinking') : open ? 'Answer' : 'Answer ready';
            const when = thinking ? '<span class="ai-spin"></span>' : `<span class="ai-when">${j.stopped ? 'Stopped' : (j.ms / 1000).toFixed(1) + 's'}</span>`;
            head = `<span class="ai-what">${label}</span>${when}`;
        }
        const sig = [j.stage, j.mode, j.again, what, showAns, j.stage === 'asking' ? j.answer.length : j.answer.length > 0, this.askOpen(j), j.error, j.stopped].join('|');
        if (v.sig === sig && j.stage !== 'asking') {
            return;
        }
        const first = v.sig === undefined;
        v.sig = sig;
        v.card.className = `ai-card${ask ? ' ask' : ''}${sent ? ' busy' : ''}${showAns ? ' answered' : ''}`;
        let headEl = v.card.querySelector('.ai-head') as HTMLElement | null;
        if (!headEl) {
            headEl = document.createElement('div');
            headEl.className = 'ai-head';
            v.card.appendChild(headEl);
        }
        headEl.innerHTML = head;
        let ans = v.card.querySelector('.ai-ans') as HTMLElement | null;
        if (showAns) {
            if (!ans) {
                ans = document.createElement('div');
                ans.className = 'ai-ans';
                headEl.after(ans);
            }
            const st = ans.scrollTop;
            ans.innerHTML = j.answer ? md(j.answer) + (j.stage === 'asking' ? '<span class="ai-caret"></span>' : '') : '';
            ans.scrollTop = st;
        } else if (ans) {
            ans.remove();
        }
        let inbox = v.card.querySelector('.ai-inbox') as HTMLElement | null;
        if (!inbox) {
            inbox = document.createElement('div');
            inbox.className = 'ai-inbox';
            v.card.appendChild(inbox);
        }
        if (!sent) {
            let box = inbox.querySelector('textarea');
            if (!box) {
                inbox.innerHTML = '';
                box = document.createElement('textarea');
                box.rows = 1;
                box.spellcheck = false;
                box.autocomplete = 'off';
                box.value = j.again ? '' : j.prompt;
                box.addEventListener('input', () => {
                    const h0 = v.card.offsetHeight;
                    this.grow(box!);
                    this.fitAgain(v, h0);
                    v.card.querySelector('.ai-send')?.classList.toggle('off', !box!.value.trim());
                    this.relayout();
                });
                const bar = document.createElement('div');
                bar.className = 'ai-bar';
                inbox.append(box, bar);
            }
            box.placeholder = holder;
            box.setAttribute('aria-label', what);
            inbox.querySelector('.ai-bar')!.innerHTML = `<span class="ai-modes" title="Tab switches"><span data-m="code" class="${ask ? '' : 'on'}">Code</span><span data-m="ask" class="${ask ? 'on' : ''}">Ask</span></span>`
                + `<span class="ai-hint">${isOSX ? '⌘' : 'Ctrl+'}I close</span>`
                + `<button class="ai-send${box.value.trim() ? '' : ' off'}" type="button" tabindex="-1" title="${ask ? 'Ask' : 'Generate'} (Enter)">${SEND}</button>`;
            this.grow(box);
        } else {
            inbox.innerHTML = `<div class="ai-text">${esc(j.prompt)}</div>`;
        }
        let err = v.card.querySelector('.ai-err') as HTMLElement | null;
        if (j.error && !sent) {
            if (!err) {
                err = document.createElement('div');
                err.className = 'ai-err';
                v.card.appendChild(err);
            }
            err.textContent = j.error;
        } else {
            err?.remove();
        }
        /* the answer area: open while your cursor is on the asked rows (or asking again), folded otherwise */
        /* asking again: the answer keeps the size it traded with the box (v.fit), folded while the switch says Code */
        const want = showAns ? (j.again ? (ask ? v.fit ?? v.ansWant ?? v.ansH : 0) : this.askOpen(j) ? ansFull() : 0) : 0;
        if (first) {
            v.ansH = want;
            v.ansWant = want;
        } else if (!this.anims.has(`trade${j.id}`)) {
            this.ansTo(v, want);
        }
        if (ans) {
            ans.style.height = `${v.ansH}px`;
            ans.style.marginBottom = v.ansH > 0.5 ? '8px' : '0px';
        }
    }

    protected ansTo(v: View, want: number): void {
        if (v.ansWant !== undefined && Math.abs(v.ansWant - want) < 1) {
            return;
        }
        v.ansWant = want;
        const from = v.ansH;
        if (calm()) {
            v.ansH = want;
            return;
        }
        const d = SPACE_MS * Math.max(.45, Math.abs(want - from) / Math.max(1, Math.abs(want), Math.abs(from)));
        this.animate(`ans${v.job.id}`, from, want, d, x => {
            v.ansH = x;
            const ans = v.card.querySelector('.ai-ans') as HTMLElement | null;
            if (ans) {
                ans.style.height = `${x}px`;
                ans.style.marginBottom = x > 0.5 ? '8px' : '0px';
            }
        }, () => {
            if (this.askOpen(v.job)) {
                this.camera.follow();
            }
        });
    }

    protected askOpen(j: Job): boolean {
        if (j.stage !== 'asking' && j.stage !== 'answer') {
            return false;
        }
        if (this.vc || this.open) {
            return false;
        }
        const line = this.control.getPosition()?.lineNumber ?? 0;
        const [a, z] = this.jobs.span(j);
        return line >= a && line <= z;
    }

    /** Asking again: the card keeps its height, so the box grows into the answer area (at least 80 px stay). */
    protected fitAgain(v: View, h0: number): void {
        const ans = v.card.querySelector('.ai-ans') as HTMLElement | null;
        if (!v.job.again || v.job.mode !== 'ask' || !ans || this.anims.has(`trade${v.job.id}`) || this.anims.has(`ans${v.job.id}`)) {
            return;
        }
        const a = Math.max(80, v.ansH - (v.card.offsetHeight - h0));
        v.ansH = v.ansWant = v.fit = a;
        ans.style.height = `${a}px`;
    }

    protected grow(box: HTMLTextAreaElement): void {
        box.style.height = 'auto';
        box.style.height = `${Math.max(box.scrollHeight, 42)}px`;
    }

    /** The new code's rows under the struck ones: streaming, waiting for review, or stale. */
    protected drawRows(j: Job): void {
        const v = this.views.get(j.id);
        if (!v) {
            return;
        }
        const code = j.mode === 'code' && (j.stage === 'gen' || j.stage === 'review');
        if (!code) {
            if (v.rowsZone) {
                const id = v.rowsZone;
                v.rowsZone = undefined;
                this.control.changeViewZones(acc => acc.removeZone(id));
                v.rowsH = 0;
            }
            return;
        }
        const [a, z] = this.jobs.span(j);
        const gen = j.stage === 'gen';
        const rows = gen ? j.out : j.none ? [''] : j.out;
        const n = Math.max(1, rows.length);
        if (!v.rows) {
            v.rows = document.createElement('div');
            v.margin = document.createElement('div');
            const rowsEl = v.rows, marginEl = v.margin;
            rowsEl.addEventListener('mousedown', e => {
                e.preventDefault();
                e.stopPropagation();
                const r = Math.floor(e.offsetY / this.lh);
                this.control.focus();
                this.vcOff();
                this.placeCursor(a, 1);
                this.landOn(this.jobs.span(j)[0], true);
                if (this.vc && this.vc.job === j) {
                    this.vcMove(Math.max(0, Math.min(r, (j.none ? [''] : j.out).length - 1)), Math.floor(e.offsetX / this.cw()));
                }
                this.refresh();
            });
            v.rowsZone = this.addZone({ afterLineNumber: z, heightInPx: n * this.lh, domNode: rowsEl, marginDomNode: marginEl, ordinal: 1, suppressMouseDown: true } as monaco.editor.IViewZone);
            v.rowsH = n * this.lh;
        }
        const here = this.vc?.job === j ? this.vc : undefined;
        const lang = j.model.getLanguageId();
        const text = rows.join('\n');
        if (!gen && v.colored?.text !== text) {
            v.colored = { text, html: [] };
            monaco.editor.colorize(text, lang, { tabSize: j.model.getOptions().tabSize }).then(html => {
                if (v.colored?.text === text) {
                    v.colored.html = html.split(/<br\s*\/?>/);
                    v.rowsSig = undefined;
                    this.drawRows(j);
                }
            }, () => undefined);
        }
        const sig = [j.stage, text.length, j.stale, j.none, here?.row, here?.col, here?.vmode, here?.va].join('|');
        if (sig === v.rowsSig) {
            return;
        }
        v.rowsSig = sig;
        v.rows.className = `ai-rows${gen ? ' gen' : j.stale ? ' stale' : ' ready'}`;
        const cw = this.cw();
        const sel = here?.vmode ? this.vsel(here) : undefined;
        let html = gen || j.stale ? '' : '<i class="ai-haze"></i>';
        if (gen && !rows.length) {
            html += '<div class="ai-row think">Generating…</div>';
        } else if (j.none) {
            html += `<div class="ai-row none">removes ${z - a + 1} line${z > a ? 's' : ''}</div>`;
        } else {
            rows.forEach((t, i) => {
                const c = !gen && v.colored?.html[i];
                const inSel = sel && i >= sel[0] && i <= sel[1];
                html += `<div class="ai-row${inSel ? ' vsel' : ''}">${c || esc(t) || ' '}${gen && i === rows.length - 1 ? '<span class="ai-caret"></span>' : ''}</div>`;
            });
        }
        if (gen) {
            html += '<i class="ai-band"><i></i></i>';
        }
        if (here) {
            const t = rows[here.row] ?? '';
            html += `<span class="ai-vcur" style="top:${here.row * this.lh}px;left:${here.col * cw}px;width:${cw}px">${esc(t[here.col] ?? ' ')}</span>`;
        }
        v.rows.innerHTML = html;
        this.drawMargin(v);
        this.relayout();
    }

    protected cw(): number {
        return this.control.getOption(monaco.editor.EditorOption.fontInfo).typicalHalfwidthCharacterWidth;
    }

    protected drawMargin(v: View): void {
        if (!v.margin) {
            return;
        }
        const j = v.job;
        const info = this.control.getLayoutInfo();
        const rows = j.stage === 'gen' ? Math.max(1, j.out.length) : j.none ? 1 : j.out.length;
        const [, z] = this.jobs.span(j);
        const first = z + 1 + this.offsetAbove(z);
        let html = '';
        for (let i = 0; i < rows; i++) {
            const no = j.stage === 'review' && !j.none ? String(first + i) : '';
            html += `<div class="ai-no" style="top:${i * this.lh}px;left:${info.lineNumbersLeft}px;width:${info.lineNumbersWidth}px">${no}</div>`;
        }
        html += `<i class="ai-bar-l${j.stage === 'gen' ? ' gen' : j.stale ? ' stale' : ''}" style="left:${info.decorationsLeft + 4}px;height:${rows * this.lh}px"></i>`;
        v.margin.innerHTML = html;
    }

    /** finished new rows above a line: the line numbers count them */
    protected offsetAbove(line: number): number {
        let off = 0;
        for (const j of this.jobs.of(this.path)) {
            if (j.model === this.model && j.stage === 'review' && !j.none && this.jobs.span(j)[1] < line) {
                off += j.out.length;
            }
        }
        return off;
    }

    /** Puts every zone at its size now; space that changed above your row moves the view with it. */
    protected relayout(keep = true): void {
        keep = keep && !this.keeping;
        const y0 = keep ? this.curTop() : 0;
        let cap = Infinity;
        const changes: [string, number][] = [];
        /* closing cards too: their space shrinks frame by frame after the fade */
        for (const v of [...this.views.values(), ...this.closingViews]) {
            const h = v.space ?? this.naturalH(v);
            if (v.cardZone && Math.abs(h - v.cardH) > 0.01) {
                v.cardH = h;
                changes.push([v.cardZone, h]);
                if (v.opening || v.job === this.open) {
                    /* a card that opens or grows never pushes itself above the view's top */
                    cap = Math.min(cap, this.cardTop(v) - 8);
                }
            }
            if (v.rowsZone) {
                const j = v.job;
                const n = j.stage === 'gen' ? Math.max(1, j.out.length) : j.none ? 1 : Math.max(1, j.out.length);
                const rh = n * this.lh;
                if (rh !== v.rowsH) {
                    v.rowsH = rh;
                    changes.push([v.rowsZone, rh]);
                }
            }
        }
        if (changes.length) {
            this.control.changeViewZones(acc => {
                for (const [id, h] of changes) {
                    const zone = this.zones.get(id);
                    if (zone) {
                        zone.heightInPx = h;
                        acc.layoutZone(id);
                    }
                }
            });
        }
        const ride = [...this.views.values()].find(v => v.opening && v.glide && v.job === this.open && v.s0 !== undefined);
        if (ride) {
            /* the view moves on the same curve as the space opening: every row and the card move one way,
               softly, and land on the settle point (aimed on the final layout, so a late height is folded in) */
            const to = this.aim();
            if (to !== undefined) {
                this.camera.put(ride.s0! + (ride.k ?? 0) * (to - ride.s0!));
            }
        } else if (keep) {
            const d = this.curTop() - y0;
            if (Math.abs(d) > 0.01) {
                this.camera.shift(d, cap);
            }
        }
        if (!ride && changes.length && (this.open || this.settleAsk()) && (this.camera.on || [...this.views.values()].some(v => v.opening))) {
            /* the card's size is known better each frame: aim again (the aim counts the growth still to come) */
            this.camera.follow();
        }
        this.drawMap();
    }

    /** the zones as given to Monaco: it reads their heightInPx again on layoutZone */
    protected readonly zones = new Map<string, monaco.editor.IViewZone>();

    protected addZone(zone: monaco.editor.IViewZone): string {
        let id = '';
        this.control.changeViewZones(acc => id = acc.addZone(zone));
        this.zones.set(id, zone);
        return id;
    }

    protected fadeOut(v: View): void {
        for (const key of [`space${v.job.id}`, `ans${v.job.id}`, `trade${v.job.id}`]) {
            this.anims.delete(key);
        }
        const rowsId = v.rowsZone;
        if (rowsId) {
            v.rowsZone = undefined;
            this.keepRow(() => this.control.changeViewZones(acc => acc.removeZone(rowsId)));
        }
        if (!v.cardZone) {
            return;
        }
        if (calm()) {
            this.removeView(v);
            this.camera.follow();
            return;
        }
        /* the card fades out first, then its space closes; the view heads for your row at once */
        v.closing = true;
        this.closingViews.add(v);
        this.camera.follow();
        const from = v.cardH;
        const fade = v.card.animate([{ opacity: getComputedStyle(v.card).opacity }, { opacity: 0 }], { duration: FADE_MS, easing: 'ease-in', fill: 'forwards' });
        fade.onfinish = () => {
            this.animate(`close${v.job.id}`, from, 0, SPACE_MS * Math.max(.45, 1), x => v.space = x, () => {
                this.closingViews.delete(v);
                this.removeView(v);
                this.camera.follow();
            });
        };
    }

    protected readonly closingViews = new Set<View>();

    protected removeView(v: View): void {
        const ids = [v.cardZone, v.rowsZone].filter((x): x is string => !!x);
        v.cardZone = v.rowsZone = undefined;
        if (ids.length) {
            this.keepRow(() => this.control.changeViewZones(acc => ids.forEach(id => acc.removeZone(id))));
        }
        this.closingViews.delete(v);
    }

    protected clearViews(): void {
        const all = [...this.views.values(), ...this.closingViews];
        this.views.clear();
        this.closingViews.clear();
        this.anims.clear();
        const ids = all.flatMap(v => [v.cardZone, v.rowsZone]).filter((x): x is string => !!x);
        if (ids.length) {
            this.control.changeViewZones(acc => ids.forEach(id => acc.removeZone(id)));
        }
        this.decos.clear();
    }

    /** the rows: struck while the AI rewrites them, light while asked about or prompted on */
    protected decorate(): void {
        const decos: monaco.editor.IModelDeltaDecoration[] = [];
        for (const j of this.jobs.of(this.path)) {
            if (j.model !== this.model) {
                continue;
            }
            const [a, z] = this.jobs.span(j);
            let cls: string, inline: string | undefined;
            if (j.mode === 'code' && (j.stage === 'gen' || j.stage === 'review')) {
                if (j.kind === 'new') {
                    continue;
                }
                cls = `ai-old${j.stage === 'gen' ? ' ai-work' : ''}`;
                inline = 'ai-old-text';
            } else if (j.stage === 'asking' || j.stage === 'answer') {
                cls = `ai-asked${j.stage === 'asking' ? ' ai-work' : ''}`;
            } else {
                cls = 'ai-target';
            }
            for (let l = a; l <= z; l++) {
                decos.push({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: cls, inlineClassName: inline } });
            }
        }
        this.decos.set(decos);
        /* line numbers count the finished new rows above */
        const offs = this.jobs.of(this.path).filter(j => j.model === this.model && j.stage === 'review' && !j.none).map(j => `${this.jobs.span(j)[1]}:${j.out.length}`).join(',');
        if (offs !== this.numbers) {
            this.numbers = offs;
            this.control.updateOptions({ lineNumbers: offs ? (n: number) => String(n + this.offsetAbove(n)) : 'on' });
        }
    }

    protected contentChanged(): void {
        if (this.views.size) {
            for (const v of this.views.values()) {
                v.sig = undefined;
                this.drawCard(v);
                this.drawMargin(v);
            }
            this.decorate();
            this.relayout();
        }
    }

    /** the pill, the answer areas and the marks after any move */
    protected refresh(): void {
        for (const v of this.views.values()) {
            if (v.job.stage === 'asking' || v.job.stage === 'answer') {
                this.drawCard(v);
            }
        }
        this.decorate();
        this.drawPill();
        this.drawMap();
    }

    protected pillJob(): Job | undefined {
        if (this.vc) {
            return this.vc.job;
        }
        if (this.open) {
            return undefined;
        }
        const j = this.jobHere();
        return j && this.askOpen(j) ? j : undefined;
    }

    /** the pill: only inside an AI change; it slides in and out */
    protected drawPill(): void {
        const j = this.pillJob();
        let html = '';
        if (j?.stage === 'gen') {
            html = `<span class="ai-spin"></span><b>Generating</b>${SEP}${K('Space')}&nbsp;${K('Esc')}&nbsp;or click to stop`;
        } else if (j?.stage === 'review' && j.stale) {
            html = `<b>The code changed under it</b>${SEP}${K('Esc')}&nbsp;reject${SEP}${K('⌘I')}&nbsp;send again`;
        } else if (j?.stage === 'review') {
            html = `<b>${j.none ? 'Removes lines' : `${j.out.length} line${j.out.length === 1 ? '' : 's'}`}</b>${SEP}${(j.ms / 1000).toFixed(1)}s${SEP}${K('Tab')}&nbsp;accept${SEP}${K('Esc')}&nbsp;reject${SEP}${K('⌘I')}&nbsp;accept and prompt`;
        } else if (j?.stage === 'asking') {
            html = `<span class="ai-spin"></span><b>Thinking</b>${SEP}${K('Space')}&nbsp;${K('Esc')}&nbsp;or click to stop`;
        } else if (j?.stage === 'answer') {
            html = `<b>Answer</b>${SEP}${K('Tab')}&nbsp;close${SEP}${K('⌘I')}&nbsp;ask again`;
        }
        if (html === this.pillOn) {
            return;
        }
        const was = this.pillOn;
        this.pillOn = html;
        if (html) {
            this.pill.innerHTML = html;
            this.pill.classList.toggle('stop', j?.stage === 'gen' || j?.stage === 'asking');
            if (!was) {
                this.pill.classList.remove('out');
                this.pill.classList.add('show');
                if (!calm()) {
                    this.pill.classList.remove('in');
                    void this.pill.offsetWidth;
                    this.pill.classList.add('in');
                }
            }
        } else {
            this.pill.classList.remove('in');
            if (calm()) {
                this.pill.classList.remove('show');
            } else {
                this.pill.classList.add('out');
                const p = this.pill;
                const end = () => {
                    p.removeEventListener('animationend', end);
                    if (!this.pillOn) {
                        p.classList.remove('show', 'out');
                    }
                };
                p.addEventListener('animationend', end);
            }
        }
    }

    /** a mark on the right edge for each change: flowing while generating, breathing when ready, light when stale */
    protected drawMap(): void {
        const js = this.model ? this.jobs.of(this.path).filter(j => j.model === this.model) : [];
        this.edEl.classList.toggle('ai-jobs', js.length > 0);
        if (!js.length) {
            if (this.map.innerHTML) {
                this.map.innerHTML = '';
            }
            return;
        }
        const total = Math.max(1, this.control.getScrollHeight());
        const dom = this.control.getDomNode();
        if (dom) {
            this.map.style.top = `${dom.getBoundingClientRect().top - this.edEl.getBoundingClientRect().top}px`;
        }
        this.map.innerHTML = js.filter(j => j.stage !== 'prompt' || j.again).map(j => {
            const [a, z] = this.jobs.span(j);
            const top = this.lineTop(a) - (this.views.get(j.id)?.cardH ?? 0);
            const bottom = this.lineTop(z) + this.lh + (this.views.get(j.id)?.rowsH ?? 0);
            const cls = j.stage === 'gen' || j.stage === 'asking' ? 'aiw' : j.stale ? 'ais' : 'air';
            return `<i class="${cls}" data-job="${j.id}" style="top:${(top / total * 100).toFixed(3)}%;height:max(4px,${((bottom - top) / total * 100).toFixed(3)}%)"></i>`;
        }).join('');
    }

    // ------------------------------------------------------------------ animation

    protected animate(key: string, from: number, to: number, d: number, set: (v: number) => void, done?: () => void): void {
        this.anims.set(key, { from, to, t0: performance.now(), d, set, done });
        set(from);
        if (!this.raf) {
            this.raf = requestAnimationFrame(() => this.tick());
        }
    }

    protected tick(): void {
        this.raf = 0;
        const now = performance.now();
        const finished: Anim[] = [];
        for (const [key, a] of this.anims) {
            const k = Math.min(1, (now - a.t0) / a.d);
            a.set(a.from + (a.to - a.from) * (a.ease ?? easeIO)(k));
            if (k >= 1) {
                this.anims.delete(key);
                finished.push(a);
            }
        }
        this.relayout();
        finished.forEach(a => a.done?.());
        if (this.anims.size) {
            this.raf = requestAnimationFrame(() => this.tick());
        }
    }

    /** The file or the code is left: an unsent prompt is dropped, the cursor leaves the job's code. Jobs run on. */
    leaveFile(): void {
        if (this.open && this.jobs.live(this.open) && this.open.stage === 'prompt') {
            const j = this.open;
            this.open = undefined;
            const v = this.views.get(j.id);
            this.views.delete(j.id);
            if (v) {
                this.removeView(v);
            }
            this.jobs.drop(j);
        }
        this.open = undefined;
        if (this.vc) {
            this.vcOff();
        }
        this.refresh();
    }

    dispose(): void {
        if (this.open && this.jobs.live(this.open) && this.open.stage === 'prompt') {
            this.jobs.drop(this.open);
        }
        this.toDispose.dispose();
    }
}
