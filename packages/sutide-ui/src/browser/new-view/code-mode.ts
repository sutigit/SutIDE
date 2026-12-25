// *****************************************************************************
// ⌘I Code mode, inside the open file.
//
// ⌘I in vim normal or visual mode opens a prompt above the target: a selection,
// the current line, or an empty line to write into. ⌘I again generates. The
// answer streams into the file under the old lines (struck through), then you
// review it with vim keys: Tab or Enter accepts as one undo step, Esc rejects,
// ⌘I accepts and opens a new prompt.
//
// The proposal is real text in the model, all in one open undo element, so a
// reject (or a stop) is a single undo that also brings back the saved state.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as monaco from '@theia/monaco-editor-core';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { isOSX } from '@theia/core/lib/common/os';
import { generateUuid } from '@theia/core/lib/common/uuid';
import { CodeKind } from '../../common/sutide-ai-protocol.js';
import { SutideAi } from './sutide-ai.js';
import { LeafVim } from './leaf-vim.js';

type Control = monaco.editor.ICodeEditor;
type State = 'idle' | 'prompt' | 'waiting' | 'streaming' | 'review';

interface Target { start: number; end: number; kind: CodeKind }

export interface CodeModeHost {
    path(): string;
    flash(message: string): void;
    changed(): void;
}

/** a moment to take back a slip before anything is sent */
const SEND_DELAY = 900;

const PLACEHOLDER: Record<CodeKind, string> = {
    write: 'Describe the code to write here…',
    line: 'How should this line change?',
    selection: 'How should these lines change?'
};

/** Turns API errors into a short sentence. */
export function friendlyError(error: string): string {
    if (error === 'NO_KEY') {
        return 'No Claude API key yet. Add one with SutIDE: Set Claude API Key (⌘⇧P).';
    }
    if (/credit balance is too low/i.test(error)) {
        return 'Your Claude API account is out of credits. Add credits in the Claude Console under Plans & Billing, then press ⌘I again.';
    }
    if (/retention/i.test(error)) {
        return 'This model needs 30-day data retention on your API account. Set sutide.ai.model to claude-opus-5-5, or change retention in the Console.';
    }
    const m = /"message"\s*:\s*"([^"]+)"/.exec(error);
    return m ? m[1] : error;
}

function esc(s: string): string {
    return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

export class CodeMode implements Disposable {

    state: State = 'idle';
    protected target: Target | undefined;
    protected readonly toDispose = new DisposableCollection();
    protected readonly session = new DisposableCollection();

    protected box: HTMLElement;
    protected input: HTMLTextAreaElement;
    protected foot: HTMLElement;
    protected bar: HTMLElement;
    protected zoneId: string | undefined;
    protected zoneDom: HTMLElement | undefined;
    protected zoneHeight = 0;
    protected readonly marks: monaco.editor.IEditorDecorationsCollection;

    protected reqId: string | undefined;
    protected waitTimer: number | undefined;
    protected answer = '';
    protected lines: string[] = [];
    /** proposal lines in the model, right under the target */
    protected shown = 0;
    protected open = false;
    protected started = 0;
    protected took = 0;

    constructor(
        protected readonly control: Control,
        protected readonly vim: LeafVim | undefined,
        protected readonly ai: SutideAi,
        protected readonly host: CodeModeHost,
        protected readonly barParent: HTMLElement
    ) {
        this.marks = control.createDecorationsCollection();
        this.bar = document.createElement('div');
        this.bar.className = 'cm-bar';
        this.bar.addEventListener('mousedown', e => {
            e.preventDefault();
            if (this.state === 'waiting' || this.state === 'streaming') {
                this.stop();
            }
        });
        barParent.appendChild(this.bar);
        this.toDispose.push(ai.client.onDidChunk(e => e.id === this.reqId && this.chunk(e.text)));
        this.toDispose.push(ai.client.onDidFinish(e => e.id === this.reqId && this.finished(e.error)));
        this.toDispose.push(control.onDidLayoutChange(() => this.place()));
        this.toDispose.push(control.onDidScrollChange(() => requestAnimationFrame(() => this.place())));
    }

    get busy(): boolean {
        return this.state !== 'idle';
    }

    /** What the mode badge says, when Code mode has a say. */
    get badge(): string | undefined {
        if (this.state === 'review' && this.vim?.mode !== 'visual') {
            return 'REVIEW';
        }
        return undefined;
    }

    /** Header hint for what ⌘I would do here. */
    hint(): string | undefined {
        if (this.state !== 'idle' || !this.vim || (this.vim.mode !== 'normal' && this.vim.mode !== 'visual')) {
            return undefined;
        }
        const t = this.targetAtCursor();
        return t.kind === 'selection' ? 'change selection' : t.kind === 'write' ? 'write code' : 'change line';
    }

    // ------------------------------------------------------------------ keys

    /** Keys go here first while the file is open. True when taken. */
    key(e: KeyboardEvent): boolean {
        const mod = isOSX ? e.metaKey : e.ctrlKey;
        const cmdI = mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i';
        const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
        const inInput = document.activeElement === this.input;
        const inCode = this.control.hasTextFocus();
        switch (this.state) {
            case 'idle':
                /* insert mode keeps ⌘I for the user's own binding (or Monaco's) */
                if (cmdI && inCode && this.vim && (this.vim.mode === 'normal' || this.vim.mode === 'visual')) {
                    this.start(this.targetAtCursor(), true);
                    return true;
                }
                return false;
            case 'prompt':
                if (cmdI && (inInput || inCode)) {
                    if (inInput) {
                        this.generate();
                    } else {
                        this.input.focus();
                    }
                    return true;
                }
                if (inInput && e.key === 'Escape' && plain) {
                    this.end(true);
                    return true;
                }
                return false;
            case 'waiting':
            case 'streaming':
                if ((inInput || inCode) && (cmdI || (plain && [' ', 'Escape', 'Backspace'].includes(e.key)))) {
                    this.stop();
                    return true;
                }
                return false;
            case 'review':
                if (!inCode) {
                    return false;
                }
                if (cmdI) {
                    this.acceptAndPrompt();
                    return true;
                }
                if (!plain || e.shiftKey && e.key !== '{' && e.key !== '}') {
                    return false;
                }
                if (e.key === 'Escape') {
                    if (this.vim?.mode === 'visual') {
                        return false;
                    }
                    this.reject();
                    return true;
                }
                if (!this.vim?.idle) {
                    return false;
                }
                if (e.key === 'Tab' || e.key === 'Enter') {
                    this.accept();
                    return true;
                }
                if (e.key === ']' || e.key === '[') {
                    const line = e.key === ']' ? this.target!.end + this.shown : this.target!.end + 1;
                    this.control.setPosition({ lineNumber: line, column: this.control.getModel()!.getLineFirstNonWhitespaceColumn(line) || 1 });
                    this.control.revealLineInCenterIfOutsideViewport(line);
                    return true;
                }
                if (e.key === 'u' || e.key === 'i' || e.key === 'a' || e.key === 'o' || e.key === 'x' || e.key === 'p') {
                    this.host.flash('Accept with Tab or reject with Esc first');
                    return true;
                }
                return false;
        }
    }

    // ------------------------------------------------------------------ targets

    protected targetAtCursor(): Target {
        const model = this.control.getModel()!;
        const sel = this.control.getSelection();
        if (sel && !sel.isEmpty()) {
            const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
            return { start: sel.startLineNumber, end, kind: 'selection' };
        }
        const line = this.control.getPosition()?.lineNumber ?? 1;
        return { start: line, end: line, kind: model.getLineContent(line).trim() ? 'line' : 'write' };
    }

    // ------------------------------------------------------------------ prompt

    protected start(target: Target, leaveVisual: boolean): void {
        if (leaveVisual && this.vim?.mode === 'visual') {
            this.vim.escape();
        }
        this.target = target;
        this.state = 'prompt';
        this.ai.warm();
        this.buildBox();
        this.markTarget();
        this.setBar('');
        this.input.focus();
        /* Monaco may hold on to focus for a frame */
        requestAnimationFrame(() => {
            this.place();
            if (this.state === 'prompt') {
                this.input.focus();
            }
        });
        this.host.changed();
    }

    protected buildBox(): void {
        const kind = this.target!.kind;
        const count = this.target!.end - this.target!.start + 1;
        this.box = document.createElement('div');
        this.box.className = `cm-box ${kind}`;
        this.box.innerHTML = `
            <div class="cm-head"><span class="cm-tag">⌘I</span><span class="cm-what">${kind === 'write' ? 'Write code' : kind === 'line' || count === 1 ? 'Change line' : `Change ${count} lines`}</span></div>
            <textarea class="cm-input" rows="3" spellcheck="false"></textarea>
            <div class="cm-foot"></div>`;
        this.input = this.box.querySelector('textarea')!;
        this.input.placeholder = kind === 'selection' && count === 1 ? PLACEHOLDER.line : PLACEHOLDER[kind];
        this.foot = this.box.querySelector('.cm-foot')!;
        this.setFoot('<kbd>⌘I</kbd> generate <i>·</i> <kbd>Enter</kbd> new step <i>·</i> <kbd>Esc</kbd> cancel');
        this.input.addEventListener('input', () => this.grow());
        this.box.addEventListener('mousedown', e => e.stopPropagation());

        const widget: monaco.editor.IOverlayWidget = {
            getId: () => 'sutide.codeMode',
            getDomNode: () => this.box,
            getPosition: () => null
        };
        this.control.addOverlayWidget(widget);
        this.session.push(Disposable.create(() => this.control.removeOverlayWidget(widget)));

        this.zoneDom = document.createElement('div');
        this.zoneHeight = this.measure();
        this.control.changeViewZones(acc => {
            this.zoneId = acc.addZone({
                afterLineNumber: this.target!.start - 1,
                heightInPx: this.zoneHeight,
                domNode: this.zoneDom!,
                onDomNodeTop: top => this.place(top)
            });
        });
        this.session.push(Disposable.create(() => {
            const id = this.zoneId;
            this.zoneId = undefined;
            if (id) {
                this.control.changeViewZones(acc => acc.removeZone(id));
            }
        }));
        this.place();
        this.control.revealLinesInCenterIfOutsideViewport(Math.max(1, this.target!.start - 1), this.target!.end);
    }

    protected measure(): number {
        return this.box.offsetHeight + 12;
    }

    protected grow(): void {
        this.input.style.height = 'auto';
        this.input.style.height = `${Math.max(this.input.scrollHeight, 3 * 20 + 8)}px`;
        const h = this.measure();
        if (h !== this.zoneHeight && this.zoneId) {
            this.zoneHeight = h;
            this.control.changeViewZones(acc => {
                acc.removeZone(this.zoneId!);
                this.zoneId = acc.addZone({
                    afterLineNumber: this.target!.start - 1,
                    heightInPx: h,
                    domNode: this.zoneDom!,
                    onDomNodeTop: top => this.place(top)
                });
            });
        }
    }

    /** Keeps the box over its zone, and out of sight with it. */
    protected place(top?: number): void {
        if (!this.box || !this.zoneDom || !this.target) {
            return;
        }
        const info = this.control.getLayoutInfo();
        const t = top ?? this.control.getTopForLineNumber(this.target.start) - this.zoneHeight - this.control.getScrollTop();
        const visible = t + this.zoneHeight > 0 && t < info.height;
        this.box.style.visibility = visible ? '' : 'hidden';
        this.box.style.top = `${t + 6}px`;
        this.box.style.left = `${info.contentLeft}px`;
        this.box.style.width = `${Math.max(200, Math.min(760, info.width - info.contentLeft - info.verticalScrollbarWidth - 24))}px`;
    }

    protected setFoot(html: string, error = false): void {
        this.foot.innerHTML = html;
        this.foot.classList.toggle('error', error);
    }

    protected setBar(html: string, kind = ''): void {
        this.bar.innerHTML = html;
        this.bar.className = `cm-bar ${kind}${html ? ' show' : ''}`;
    }

    // ------------------------------------------------------------------ generating

    protected async generate(): Promise<void> {
        const prompt = this.input.value.replace(/\s+$/, '');
        if (!prompt.trim()) {
            this.end(true);
            return;
        }
        if (!await this.ai.ready()) {
            this.setFoot('No Claude API key yet. Add one with <b>SutIDE: Set Claude API Key</b> (⌘⇧P), then press ⌘I again.', true);
            this.input.focus();
            return;
        }
        this.state = 'waiting';
        this.answer = '';
        this.lines = [];
        this.input.readOnly = true;
        this.box.classList.add('busy');
        this.control.updateOptions({ readOnly: true });
        this.setFoot('');
        this.setBar('<span class="cm-spin"></span>Generating <i>·</i> <kbd>Space</kbd> <kbd>Esc</kbd> or click to stop', 'gen');
        this.input.focus();
        this.started = Date.now();
        this.host.changed();
        this.waitTimer = window.setTimeout(() => this.send(prompt), SEND_DELAY);
    }

    protected send(prompt: string): void {
        this.waitTimer = undefined;
        const model = this.control.getModel()!;
        const { start, end, kind } = this.target!;
        const last = model.getLineCount();
        const text = (a: number, b: number) => a > b ? '' : model.getValueInRange(new monaco.Range(a, 1, b, model.getLineMaxColumn(b))) + '\n';
        this.reqId = generateUuid();
        this.state = 'streaming';
        this.ai.generate({
            id: this.reqId,
            path: this.host.path(),
            language: model.getLanguageId(),
            kind,
            before: text(1, start - 1),
            target: text(start, end),
            after: text(end + 1, last),
            prompt
        }).catch(err => this.finished(String(err?.message ?? err)));
    }

    protected chunk(text: string): void {
        this.answer += text;
        const clean = this.answer.replace(/^\s*```[\w+-]*\n/, '').replace(/\n?```\s*$/, '');
        const lines = clean.split('\n');
        if (lines.length && lines[lines.length - 1] === '' && !clean.endsWith('\n\n')) {
            lines.pop();
        }
        this.lines = lines;
        this.show(lines);
    }

    protected finished(error?: string): void {
        this.reqId = undefined;
        this.took = Date.now() - this.started;
        if (error) {
            this.revert();
            this.backToPrompt();
            this.setFoot(esc(friendlyError(error)), true);
            return;
        }
        if (!this.shown) {
            this.backToPrompt();
            this.setFoot('Nothing came back. Try saying it another way.', true);
            return;
        }
        this.review();
    }

    protected stop(): void {
        if (this.waitTimer) {
            window.clearTimeout(this.waitTimer);
            this.waitTimer = undefined;
        }
        if (this.reqId) {
            this.ai.cancel(this.reqId);
            this.reqId = undefined;
        }
        this.revert();
        this.backToPrompt();
        this.host.flash('Stopped · your prompt is kept');
    }

    protected backToPrompt(): void {
        this.state = 'prompt';
        this.ai.warm();
        this.input.readOnly = false;
        this.box.classList.remove('busy', 'done');
        this.control.updateOptions({ readOnly: false });
        this.setBar('');
        this.setFoot('<kbd>⌘I</kbd> generate <i>·</i> <kbd>Enter</kbd> new step <i>·</i> <kbd>Esc</kbd> cancel');
        this.markTarget();
        this.input.focus();
        this.host.changed();
    }

    // ------------------------------------------------------------------ the proposal in the file

    /** Puts `lines` right under the target, replacing what was shown before. */
    protected show(lines: string[]): void {
        const model = this.control.getModel()!;
        if (!this.open && !lines.length) {
            return;
        }
        if (!this.open) {
            model.pushStackElement();
            this.open = true;
        }
        const end = this.target!.end;
        const from = new monaco.Position(end, model.getLineMaxColumn(end));
        const to = this.shown ? new monaco.Position(end + this.shown, model.getLineMaxColumn(end + this.shown)) : from;
        model.pushEditOperations(null, [{
            range: monaco.Range.fromPositions(from, to),
            text: lines.length ? '\n' + lines.join('\n') : ''
        }], () => null);
        this.shown = lines.length;
        this.markTarget();
    }

    /** Takes the proposal out again: one undo, back to exactly where we were. */
    protected revert(): void {
        if (this.open) {
            this.control.getModel()!.undo();
            this.open = false;
        }
        this.shown = 0;
        this.markTarget();
    }

    protected markTarget(): void {
        const t = this.target;
        if (!t) {
            this.marks.clear();
            return;
        }
        const decos: monaco.editor.IModelDeltaDecoration[] = [];
        const old = this.shown > 0 && t.kind !== 'write' ? 'cm-old' : t.kind === 'write' ? '' : 'cm-target';
        for (let l = t.start; l <= t.end && old; l++) {
            decos.push({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: old, inlineClassName: old === 'cm-old' ? 'cm-old-text' : undefined } });
        }
        for (let l = t.end + 1; l <= t.end + this.shown; l++) {
            decos.push({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'cm-new', linesDecorationsClassName: 'cm-new-gutter' } });
        }
        this.marks.set(decos);
    }

    // ------------------------------------------------------------------ review

    protected review(): void {
        this.state = 'review';
        this.box.classList.remove('busy');
        this.box.classList.add('done');
        const n = this.shown;
        this.setBar(`<b>${n} ${n === 1 ? 'line' : 'lines'}</b> <i>·</i> ${(this.took / 1000).toFixed(1)}s <i>·</i> <kbd>Tab</kbd> accept <i>·</i> <kbd>Esc</kbd> reject <i>·</i> <kbd>⌘I</kbd> accept and prompt <i>·</i> <kbd>[</kbd> <kbd>]</kbd> start and end`, 'review');
        const first = this.target!.end + 1;
        this.control.focus();
        this.control.setPosition({ lineNumber: first, column: this.control.getModel()!.getLineFirstNonWhitespaceColumn(first) || 1 });
        this.control.revealLineInCenterIfOutsideViewport(first);
        this.host.changed();
    }

    protected accept(): { start: number; count: number } | undefined {
        const lines = this.lines.slice(0, this.shown);
        const { start, end } = this.target!;
        this.revert();
        this.control.updateOptions({ readOnly: false });
        const model = this.control.getModel()!;
        this.control.pushUndoStop();
        this.control.executeEdits('sutide.codeMode', [{
            range: new monaco.Range(start, 1, end, model.getLineMaxColumn(end)),
            text: lines.join('\n'),
            forceMoveMarkers: true
        }]);
        this.control.pushUndoStop();
        this.end(false);
        const flash = this.control.createDecorationsCollection(lines.map((_, i) => ({
            range: new monaco.Range(start + i, 1, start + i, 1),
            options: { isWholeLine: true, className: 'cm-flash' }
        })));
        window.setTimeout(() => flash.clear(), 900);
        this.control.setPosition({ lineNumber: start, column: model.getLineFirstNonWhitespaceColumn(start) || 1 });
        this.control.focus();
        return { start, count: lines.length };
    }

    /** ⌘I in review: accept, then a new prompt on the selection, the current line, or the whole new block. */
    protected acceptAndPrompt(): void {
        const { start, end } = this.target!;
        const n = this.shown;
        const map = (l: number) => l < start ? l : l <= end ? start : l <= end + n ? l - (end + 1) + start : l - (end - start + 1);
        const sel = this.control.getSelection();
        const pos = this.control.getPosition();
        const inBlock = !!pos && pos.lineNumber > end && pos.lineNumber <= end + n;
        const done = this.accept();
        if (!done) {
            return;
        }
        let next: Target;
        if (sel && !sel.isEmpty()) {
            const e = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
            next = { start: map(sel.startLineNumber), end: map(e), kind: 'selection' };
        } else if (inBlock && done.count > 0) {
            next = { start: done.start, end: done.start + done.count - 1, kind: 'selection' };
        } else {
            const line = map(pos?.lineNumber ?? start);
            next = { start: line, end: line, kind: this.control.getModel()!.getLineContent(line).trim() ? 'line' : 'write' };
        }
        if (this.vim?.mode === 'visual') {
            this.vim.escape();
        }
        this.start(next, false);
    }

    protected reject(): void {
        this.revert();
        this.end(false);
        this.control.focus();
        this.host.flash('Change discarded');
    }

    // ------------------------------------------------------------------ ending

    /** Closes the prompt (and drops any proposal). */
    end(refocus: boolean): void {
        if (this.waitTimer) {
            window.clearTimeout(this.waitTimer);
            this.waitTimer = undefined;
        }
        if (this.reqId) {
            this.ai.cancel(this.reqId);
            this.reqId = undefined;
        }
        if (this.open) {
            this.revert();
        }
        this.session.dispose();
        this.zoneDom = undefined;
        this.target = undefined;
        this.marks.clear();
        this.state = 'idle';
        this.setBar('');
        this.control.updateOptions({ readOnly: false });
        if (refocus) {
            this.control.focus();
        }
        this.host.changed();
    }

    dispose(): void {
        if (this.state !== 'idle') {
            this.end(false);
        }
        this.toDispose.dispose();
        this.bar.remove();
    }
}
