// *****************************************************************************
// ⌘I Code mode, inside the open file.
//
// ⌘I in vim normal or visual mode opens a prompt above the target: a selection,
// the current line, or an empty line to write into. ⌘I again generates. The
// answer streams into the file under the old lines (struck through), then you
// review it with vim keys: Tab or Enter accepts as one undo step, Esc rejects,
// ⌘I accepts and opens a new prompt.
//
// Tab in the prompt switches to Ask mode: Enter asks a question about the
// same lines, and the answer appears in a card above the prompt (below it
// when there is no room). One answer at a time; Tab back to Code keeps the
// text and the answer, and the answer goes along with the next ⌘I.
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
import { AiMode, CodeKind } from '../../common/sutide-ai-protocol.js';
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

function inline(s: string): string {
    /* code spans first (kept aside), so bold can wrap them */
    const codes: string[] = [];
    const text = esc(s.replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`));
    return text
        .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
        .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<i>$2</i>')
        .replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${esc(codes[+i])}</code>`);
}

/** Just enough Markdown for answers: paragraphs, lists, headings, bold, inline code and code blocks. */
export function renderMarkdown(md: string): string {
    const out: string[] = [];
    const lines = md.split('\n');
    let para: string[] = [];
    let list: { ordered: boolean; items: string[] } | undefined;
    const flushPara = () => {
        if (para.length) {
            out.push(`<p>${inline(para.join(' '))}</p>`);
            para = [];
        }
    };
    const flushList = () => {
        if (list) {
            const tag = list.ordered ? 'ol' : 'ul';
            out.push(`<${tag}>${list.items.map(x => `<li>${inline(x)}</li>`).join('')}</${tag}>`);
            list = undefined;
        }
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line);
        if (fence) {
            flushPara();
            flushList();
            const code: string[] = [];
            for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) {
                code.push(lines[i]);
            }
            out.push(`<pre class="cm-code" data-lang="${esc(fence[1].toLowerCase())}">${esc(code.join('\n'))}</pre>`);
            continue;
        }
        const item = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(line);
        const head = /^\s*#{1,6}\s+(.*)$/.exec(line);
        if (!line.trim()) {
            flushPara();
            flushList();
        } else if (head) {
            flushPara();
            flushList();
            out.push(`<p class="h">${inline(head[1])}</p>`);
        } else if (item) {
            flushPara();
            const ordered = !!item[1];
            if (list && list.ordered !== ordered) {
                flushList();
            }
            list ??= { ordered, items: [] };
            list.items.push(item[2]);
        } else if (list && /^\s+/.test(line)) {
            list.items[list.items.length - 1] += ' ' + line.trim();
        } else {
            flushList();
            para.push(line.trim());
        }
    }
    flushPara();
    flushList();
    return out.join('');
}

function languageFor(tag: string | undefined, fallback: string): string {
    if (!tag) {
        return fallback;
    }
    const hit = monaco.languages.getLanguages().find(l => l.id === tag
        || l.aliases?.some(a => a.toLowerCase() === tag)
        || l.extensions?.includes('.' + tag));
    return hit?.id ?? 'plaintext';
}

export class CodeMode implements Disposable {

    state: State = 'idle';
    /** what the prompt does: write code, or ask about the lines */
    protected mode: AiMode = 'code';
    /** the mode of the request on its way */
    protected reqMode: AiMode = 'code';
    protected target: Target | undefined;
    protected readonly toDispose = new DisposableCollection();
    protected readonly session = new DisposableCollection();

    protected box: HTMLElement;
    protected input: HTMLTextAreaElement;
    protected foot: HTMLElement;
    protected bar: HTMLElement;
    protected what: HTMLElement;
    protected card: HTMLElement | undefined;
    protected cardBody: HTMLElement;
    protected cardMeta: HTMLElement;
    /** the answer Ask mode gave, as Markdown */
    protected asked = '';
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
        if (this.mode === 'ask' && (this.state === 'prompt' || this.state === 'waiting' || this.state === 'streaming')) {
            return 'ASK';
        }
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
                if (inInput && plain && !e.shiftKey && e.key === 'Tab') {
                    e.preventDefault();
                    this.setMode(this.mode === 'ask' ? 'code' : 'ask');
                    return true;
                }
                if (this.mode === 'ask') {
                    if (inInput && plain && !e.shiftKey && e.key === 'Enter') {
                        e.preventDefault();
                        this.generate();
                        return true;
                    }
                    if (cmdI && (inInput || inCode)) {
                        if (inInput) {
                            this.end(true);
                        } else {
                            this.input.focus();
                        }
                        return true;
                    }
                }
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
                if ((inInput || inCode) && (cmdI || (plain && (this.reqMode === 'ask' ? [' ', 'Escape'] : [' ', 'Escape', 'Backspace']).includes(e.key)))) {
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
        this.mode = 'code';
        this.asked = '';
        this.ai.warm('code');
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
        this.box = document.createElement('div');
        this.box.className = `cm-box ${this.target!.kind}`;
        this.box.innerHTML = `
            <div class="cm-head"><span class="cm-tag">⌘I</span><span class="cm-what"></span>
                <span class="cm-switch" title="Tab switches"><span data-mode="code">Code</span><span data-mode="ask">Ask</span></span></div>
            <textarea class="cm-input" rows="3" spellcheck="false"></textarea>
            <div class="cm-foot"></div>`;
        this.input = this.box.querySelector('textarea')!;
        this.what = this.box.querySelector('.cm-what')!;
        this.foot = this.box.querySelector('.cm-foot')!;
        this.box.querySelectorAll<HTMLElement>('.cm-switch span').forEach(el => el.addEventListener('mousedown', e => {
            e.preventDefault();
            if (this.state === 'prompt') {
                this.setMode(el.dataset.mode as AiMode);
            }
        }));
        this.applyMode();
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

    // ------------------------------------------------------------------ code or ask

    protected setMode(mode: AiMode): void {
        if (mode === this.mode) {
            return;
        }
        this.mode = mode;
        this.applyMode();
        this.markTarget();
        this.ai.warm(mode);
        this.input.focus();
        this.host.changed();
    }

    protected applyMode(): void {
        const { kind, start, end } = this.target!;
        const count = end - start + 1;
        const one = kind === 'line' || count === 1;
        const ask = this.mode === 'ask';
        this.box.classList.toggle('ask', ask);
        /* the chip shows the key that sends: Enter asks, ⌘I generates */
        (this.box.querySelector('.cm-tag') as HTMLElement).textContent = ask ? 'Enter' : '⌘I';
        this.box.querySelectorAll<HTMLElement>('.cm-switch span').forEach(el => el.classList.toggle('on', el.dataset.mode === this.mode));
        this.what.textContent = ask
            ? (kind === 'write' ? 'Ask about the code here' : one ? 'Ask about this line' : `Ask about ${count} lines`)
            : (kind === 'write' ? 'Write code' : one ? 'Change line' : `Change ${count} lines`);
        this.input.placeholder = ask
            ? (kind === 'write' ? 'Ask anything about the code here…' : one ? 'Ask anything about this line…' : 'Ask anything about these lines…')
            : (kind === 'selection' && count === 1 ? PLACEHOLDER.line : PLACEHOLDER[kind]);
        this.setFoot(this.footHint());
    }

    protected footHint(): string {
        return this.mode === 'ask'
            ? '<kbd>Enter</kbd> ask <i>·</i> <kbd>Shift</kbd><kbd>Enter</kbd> new line <i>·</i> <kbd>Tab</kbd> code <i>·</i> <kbd>Esc</kbd> close'
            : '<kbd>⌘I</kbd> generate <i>·</i> <kbd>Tab</kbd> ask <i>·</i> <kbd>Esc</kbd> cancel';
    }

    // ------------------------------------------------------------------ the answer card

    protected showCard(): void {
        if (this.card) {
            return;
        }
        const card = document.createElement('div');
        card.className = 'cm-card';
        card.innerHTML = '<div class="cm-card-head"><span class="cm-card-tag">Answer</span><span class="cm-card-meta"></span></div><div class="cm-card-body"></div>';
        card.addEventListener('mousedown', e => e.stopPropagation());
        /* the card scrolls by itself; the file stays put */
        card.addEventListener('wheel', e => e.stopPropagation(), { passive: true });
        this.cardBody = card.querySelector('.cm-card-body')!;
        this.cardMeta = card.querySelector('.cm-card-meta')!;
        this.card = card;
        const widget: monaco.editor.IOverlayWidget = {
            getId: () => 'sutide.codeMode.card',
            getDomNode: () => card,
            getPosition: () => null
        };
        this.control.addOverlayWidget(widget);
        this.session.push(Disposable.create(() => {
            this.control.removeOverlayWidget(widget);
            if (this.card === card) {
                this.card = undefined;
            }
        }));
    }

    protected hideCard(): void {
        if (this.card) {
            const card = this.card;
            this.card = undefined;
            this.control.removeOverlayWidget({ getId: () => 'sutide.codeMode.card', getDomNode: () => card, getPosition: () => null });
        }
    }

    protected renderCard(meta: string, thinking = false): void {
        if (!this.card) {
            return;
        }
        this.cardMeta.innerHTML = meta;
        this.cardBody.innerHTML = thinking ? '<p class="cm-thinking"><span class="cm-spin"></span>Thinking…</p>' : renderMarkdown(this.asked);
        this.place();
    }

    /** Colours the code blocks once the answer is complete. */
    protected async colorize(): Promise<void> {
        const card = this.card;
        const fallback = this.control.getModel()?.getLanguageId() ?? 'plaintext';
        for (const pre of Array.from(card?.querySelectorAll<HTMLElement>('pre.cm-code') ?? [])) {
            try {
                pre.innerHTML = await monaco.editor.colorize(pre.textContent ?? '', languageFor(pre.dataset.lang, fallback), { tabSize: 4 });
            } catch {
                /* plain is fine */
            }
        }
        if (card === this.card) {
            this.place();
        }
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
        if (this.card) {
            /* above the prompt, below it only when there is no room */
            this.card.style.maxHeight = `${Math.round(Math.max(140, Math.min(360, info.height * 0.45)))}px`;
            const boxTop = t + 6;
            const above = boxTop - this.card.offsetHeight - 8;
            const below = above < 4;
            this.card.classList.toggle('below', below);
            /* below: under the asked lines, so they stay in view */
            const under = this.control.getTopForLineNumber(this.target.end + 1) - this.control.getScrollTop() + 6;
            this.card.style.top = `${below ? under : above}px`;
            this.card.style.left = this.box.style.left;
            this.card.style.width = this.box.style.width;
            /* out of the way while a code change is made and reviewed */
            const coding = this.reqMode === 'code' && (this.state === 'waiting' || this.state === 'streaming' || this.state === 'review');
            this.card.style.visibility = coding ? 'hidden' : this.box.style.visibility;
        }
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
        if (this.mode === 'ask') {
            this.reqMode = 'ask';
            this.state = 'waiting';
            this.asked = '';
            this.input.readOnly = true;
            this.box.classList.add('busy');
            this.setFoot('');
            this.showCard();
            this.renderCard('', true);
            this.setBar('<span class="cm-spin"></span>Thinking <i>·</i> <kbd>Space</kbd> <kbd>Esc</kbd> or click to stop', 'gen');
            this.started = Date.now();
            this.host.changed();
            this.send(prompt);
            return;
        }
        this.reqMode = 'code';
        this.state = 'waiting';
        this.answer = '';
        this.lines = [];
        this.input.readOnly = true;
        this.box.classList.add('busy');
        this.control.updateOptions({ readOnly: true });
        this.setFoot('');
        this.place();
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
            prompt,
            mode: this.reqMode,
            answer: this.reqMode === 'code' && this.card && this.asked ? this.asked : undefined
        }).catch(err => this.finished(String(err?.message ?? err)));
    }

    protected chunk(text: string): void {
        if (this.reqMode === 'ask') {
            this.asked += text;
            this.renderCard('Answering…');
            return;
        }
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
        if (this.reqMode === 'ask') {
            if (error) {
                if (!this.asked) {
                    this.hideCard();
                } else {
                    this.renderCard('Cut short');
                    this.colorize();
                }
                this.backToPrompt();
                this.setFoot(esc(friendlyError(error)), true);
                return;
            }
            if (!this.asked.trim()) {
                this.hideCard();
                this.backToPrompt();
                this.setFoot('No answer came back. Try asking another way.', true);
                return;
            }
            this.renderCard(`${(this.took / 1000).toFixed(1)}s`);
            this.colorize();
            this.backToPrompt();
            /* typing a new question replaces this one */
            this.input.select();
            return;
        }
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
        if (this.reqMode === 'ask') {
            if (this.asked) {
                this.renderCard('Stopped');
                this.colorize();
                this.host.flash('Stopped · the answer so far is kept');
            } else {
                this.hideCard();
                this.host.flash('Stopped · your question is kept');
            }
            this.backToPrompt();
            return;
        }
        this.revert();
        this.backToPrompt();
        this.host.flash('Stopped · your prompt is kept');
    }

    protected backToPrompt(): void {
        this.state = 'prompt';
        this.ai.warm(this.mode);
        this.input.readOnly = false;
        this.box.classList.remove('busy', 'done');
        this.control.updateOptions({ readOnly: false });
        this.setBar('');
        this.setFoot(this.footHint());
        this.markTarget();
        this.place();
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
        if (this.mode === 'ask' && !this.shown) {
            for (let l = t.start; l <= t.end; l++) {
                decos.push({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'cm-ask-target', linesDecorationsClassName: 'cm-ask-gutter' } });
            }
            this.marks.set(decos);
            return;
        }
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
        this.setBar(`<b>${n} ${n === 1 ? 'line' : 'lines'}</b> <i>·</i> ${(this.took / 1000).toFixed(1)}s <i>·</i> <kbd>Tab</kbd> accept <i>·</i> <kbd>Esc</kbd> reject <i>·</i> <kbd>⌘I</kbd> accept and prompt`, 'review');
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
