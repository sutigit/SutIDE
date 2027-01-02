// *****************************************************************************
// Vim for the open file: the ready-made monaco-vim layer (vendored in ../vim),
// attached to the leaf's single Monaco editor. Tracks the mode and pending keys
// so the leaf knows when h, Esc and Shift+Space are its own, and turns yanks and
// empty undos into short messages.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';
import { initVimMode, VimMode, setVerticalKeys as setVimVerticalKeys } from '../vim/index.js';

type Control = ReturnType<MonacoEditor['getControl']>;

let jUpNow = true;
/** j moves up (Ben's keys), or down as in vim */
export function setVerticalKeys(jUp: boolean): void {
    jUpNow = jUp;
    setVimVerticalKeys(jUp);
}
export const jMovesUp = () => jUpNow;

interface Adapter {
    on(event: string, cb: (arg: any) => void): void; // eslint-disable-line @typescript-eslint/no-explicit-any
    dispose(): void;
}

type Pos = { line: number; ch: number };
type CommentOperator = (cm: { editor: Control }, args: { linewise?: boolean }, ranges: { anchor: Pos; head: Pos }[], oldAnchor: Pos) => Pos;

/**
 * Comments the lines the motion or selection covers, or uncomments them when
 * every one already is; the language's own comment style, one undo step.
 */
const toggleComment: CommentOperator = (cm, _args, ranges, oldAnchor) => {
    const editor = cm.editor;
    const model = editor.getModel();
    if (!model) {
        return oldAnchor;
    }
    let first = Infinity;
    let last = -1;
    for (const r of ranges) {
        const [a, b] = r.anchor.line < r.head.line || (r.anchor.line === r.head.line && r.anchor.ch <= r.head.ch) ? [r.anchor, r.head] : [r.head, r.anchor];
        /* a range that ends at the very start of a line leaves that line out */
        const end = b.line > a.line && b.ch === 0 ? b.line - 1 : b.line;
        first = Math.min(first, a.line);
        last = Math.max(last, end);
    }
    last = Math.min(last, model.getLineCount() - 1);
    const cursorLine = oldAnchor.line;
    const before = cursorLine >= first && cursorLine <= last ? model.getLineLength(cursorLine + 1) : 0;
    editor.setSelection({ startLineNumber: first + 1, startColumn: 1, endLineNumber: last + 1, endColumn: model.getLineMaxColumn(last + 1) });
    editor.trigger('vim', 'editor.action.commentLine', undefined);
    if (first === last && cursorLine === first) {
        /* gcc: the cursor stays on its character */
        return { line: cursorLine, ch: Math.max(0, oldAnchor.ch + model.getLineLength(cursorLine + 1) - before) };
    }
    const text = model.getLineContent(first + 1);
    return { line: first, ch: text.length - text.trimStart().length };
};

let exDefined = false;
let current: LeafVim | undefined;

export class LeafVim {

    protected adapter: Adapter | undefined;
    mode = 'normal';
    protected sub: string | undefined;
    /** keys typed towards a command that is not finished yet */
    protected pending = '';
    protected seq = '';
    protected wasVisual = false;

    constructor(
        protected readonly control: Control,
        protected readonly bar: HTMLElement,
        protected readonly onChange: () => void,
        protected readonly message: (text: string) => void,
        /** :w, :q and :wq */
        protected readonly ex: { save(): Promise<void>; close(): void; definition(): void }
    ) { }

    /** called with the place a vim jump (G, gg, %, /, n, *, ...) leaves, 1-based */
    onJump: ((line: number, column: number) => void) | undefined;

    /** Reports vim's own jumps to the app's jump list; one list for the whole app. */
    protected hookJumps(): void {
        const vim = (VimMode as unknown as { Vim: { getVimGlobalState_(): { jumpList: { add(cm: unknown, a: { line: number; ch: number }, b: unknown): void; __sutide?: boolean } } } }).Vim;
        const jl = vim.getVimGlobalState_()?.jumpList;
        if (!jl || jl.__sutide) {
            return;
        }
        const add = jl.add.bind(jl);
        jl.add = (cm, oldCur, newCur) => {
            add(cm, oldCur, newCur);
            current?.onJump?.(oldCur.line + 1, oldCur.ch + 1);
        };
        jl.__sutide = true;
    }

    attach(): void {
        if (this.adapter) {
            return;
        }
        const a = initVimMode(this.control as never, this.bar) as unknown as Adapter;
        this.adapter = a;
        this.hookJumps();
        a.on('vim-mode-change', (e: { mode: string; subMode?: string }) => {
            this.wasVisual = this.mode === 'visual';
            this.mode = e.mode;
            this.sub = e.subMode;
            this.pending = '';
            if (e.mode === 'insert') {
                this.seq = '';
            }
            this.bar.classList.remove('keys');
            this.onChange();
        });
        a.on('vim-keypress', (key: string) => {
            const fresh = this.pending === '' && this.mode === 'normal';
            if (fresh) {
                const model = this.control.getModel();
                if (key === 'u' && model && !model.canUndo()) {
                    this.message('Already at oldest change');
                } else if (key === '<C-r>' && model && !model.canRedo()) {
                    this.message('Already at newest change');
                }
            }
            this.pending = key === ':' ? '' : this.pending + key;
            this.seq += key;
            this.bar.classList.toggle('keys', this.pending !== '');
        });
        a.on('vim-command-done', () => {
            const seq = this.seq;
            this.pending = '';
            this.seq = '';
            this.bar.classList.remove('keys');
            const visual = this.mode === 'visual' || this.wasVisual;
            this.wasVisual = false;
            if ((!visual && (/^("\w)?\d*y/.test(seq) || /^\d*Y$/.test(seq))) || (visual && /[yY]$/.test(seq))) {
                /* the register is filled after the command reports done */
                window.setTimeout(() => this.yanked());
            }
        });
        this.mode = 'normal';
        this.onChange();
        const vim = (VimMode as unknown as { Vim: {
            defineEx(name: string, prefix: string, fn: () => void): void;
            defineAction(name: string, fn: () => void): void;
            mapCommand(keys: string, type: string, name: string, args: object, extra: object): void;
            defineOperator(name: string, fn: CommentOperator): void;
        } }).Vim;
        /* the commands are global; route them to whichever leaf is current */
        current = this;
        if (!exDefined) {
            exDefined = true;
            vim.defineEx('write', 'w', () => current?.ex.save());
            vim.defineEx('quit', 'q', () => current?.ex.close());
            vim.defineEx('wq', 'wq', () => current?.ex.save().then(() => current?.ex.close()));
            vim.defineEx('xit', 'x', () => current?.ex.save().then(() => current?.ex.close()));
            /* gd / gD: go to the definition (the language server's); ⌃O comes back */
            vim.defineAction('sutideDefinition', () => current?.ex.definition());
            vim.mapCommand('gd', 'action', 'sutideDefinition', {}, { context: 'normal' });
            vim.mapCommand('gD', 'action', 'sutideDefinition', {}, { context: 'normal' });
            /* gc{motion}, gcc, {count}gcc and gc in visual: comment or uncomment lines, as in Neovim */
            vim.defineOperator('sutideComment', toggleComment);
            vim.mapCommand('gc', 'operator', 'sutideComment', {}, { isEdit: true });
        }
    }

    protected yanked(): void {
        const reg = (VimMode as unknown as { Vim: { getRegisterController(): { getRegister(n: string): { toString(): string; linewise?: boolean } } } })
            .Vim.getRegisterController().getRegister('"');
        const text = reg?.toString() ?? '';
        if (!text) {
            return;
        }
        const lines = text.replace(/\n$/, '').split('\n').length;
        this.message(reg.linewise || lines > 1 ? `Yanked ${lines} line${lines === 1 ? '' : 's'}` : `Yanked ${text.length} character${text.length === 1 ? '' : 's'}`);
    }

    /** Normal mode with nothing half-typed and no : or / prompt open. */
    get idle(): boolean {
        return !!this.adapter && this.mode === 'normal' && this.pending === '' && !this.bar.querySelector('input');
    }

    get label(): string {
        if (this.mode === 'visual') {
            return this.sub === 'linewise' ? 'VISUAL LINE' : this.sub === 'blockwise' ? 'VISUAL BLOCK' : 'VISUAL';
        }
        return this.mode.toUpperCase();
    }

    /** Presses Esc for vim (leaves visual or insert mode). */
    escape(): void {
        if (this.adapter) {
            (VimMode as unknown as { Vim: { handleKey(cm: unknown, key: string, origin?: string): void } }).Vim.handleKey(this.adapter, '<Esc>', 'user');
        }
    }

    /** Leave insert (or replace) mode for normal mode, like Esc. */
    toNormal(): boolean {
        if (!this.adapter || (this.mode !== 'insert' && this.mode !== 'replace')) {
            return false;
        }
        this.control.trigger('sutide', 'hideSuggestWidget', undefined);
        (VimMode as unknown as { Vim: { handleKey(cm: unknown, key: string, origin?: string): void } }).Vim.handleKey(this.adapter, '<Esc>', 'user');
        return true;
    }

    dispose(): void {
        this.adapter?.dispose();
        this.adapter = undefined;
    }
}
