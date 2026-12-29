// *****************************************************************************
// The leaf: an open file in the New view.
// The file moves into a column with its sibling files on the left, and its
// contents open on the right in a real Monaco editor, joined by a curve.
// Behaviour follows the prototype's "leaf"; the look is SutIDE's own.
//
// Keys (Ben's mapping): in the file list j/k preview the previous/next sibling,
// l or Space go into the code, h or Shift+Space close the file. In the code,
// Esc goes back to the file list (step 4's vim layer moves this to normal mode).
// ⌘S saves.
//
// One Monaco editor is reused for every file; each file keeps its own text
// model, so unsaved changes, undo history, cursor and scroll survive moving
// around and closing the file. Plain editing for now: the vim layer (step 4)
// plugs into `editor`.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { isOSX } from '@theia/core/lib/common/os';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileChangeType } from '@theia/filesystem/lib/common/files';
import { MonacoEditorProvider } from '@theia/monaco/lib/browser/monaco-editor-provider';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';
import { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { FolderMapModel, MapEntry } from './folder-map-model.js';
import { kindOf } from './kind.js';
import { elbow } from './route.js';
import { LeafVim } from './leaf-vim.js';
import { CodeMode } from './code-mode.js';
import { SutideAi } from './sutide-ai.js';
import { ContextKey, ContextKeyService } from '@theia/core/lib/browser/context-key-service';

const EASE = 'cubic-bezier(.2,.8,.2,1)';
const CARD = 40, HEADER = 44;
const MAX_SIZE = 10 * 1024 * 1024;
const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|pdf|zip|gz|tgz|xz|bz2|7z|rar|jar|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|ogg|wav|flac|exe|dll|so|dylib|node|bin|class|o|a|sqlite|db)$/i;

interface Ref { object: MonacoEditorModel; dispose(): void }
type Control = ReturnType<MonacoEditor['getControl']>;
type ViewState = ReturnType<Control['saveViewState']>;

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const fileIcon = '<svg class="fi" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
const folderIcon = '<svg class="fo" width="14" height="14" viewBox="0 0 24 24" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>';

export interface LeafClose {
    path: string;
    /** where the file's card was, for the map's arrival animation */
    rect?: DOMRect;
}

@injectable()
export class FileLeaf {

    @inject(FolderMapModel) protected readonly model: FolderMapModel;
    @inject(FileService) protected readonly fileService: FileService;
    @inject(MonacoEditorProvider) protected readonly editorProvider: MonacoEditorProvider;
    @inject(MonacoTextModelService) protected readonly textModels: MonacoTextModelService;
    @inject(ContextKeyService) protected readonly contextKeys: ContextKeyService;
    @inject(SutideAi) protected readonly ai: SutideAi;
    /** For keymaps.json `when` clauses: the vim mode while the code has focus, '' otherwise. */
    protected vimModeKey: ContextKey<string> | undefined;

    protected el: HTMLElement;
    protected listEl: HTMLElement;
    protected dirEl: HTMLElement;
    protected cardsEl: HTMLElement;
    protected curve: SVGPathElement;
    protected ports: SVGCircleElement[];
    protected grad: SVGLinearGradientElement;
    protected edEl: HTMLElement;
    protected crumbsEl: HTMLElement;
    protected metaEl: HTMLElement;
    protected codeEl: HTMLElement;
    protected noteEl: HTMLElement;
    protected tipEl: HTMLElement;
    protected toastEl: HTMLElement;

    /** The editor, once a file has been opened. Step 4's vim layer attaches here. */
    editor: MonacoEditor | undefined;
    /** vim on the editor (step 4) */
    vim: LeafVim | undefined;
    /** ⌘I Code mode (step 5) */
    code: CodeMode | undefined;
    protected creating: Promise<MonacoEditor> | undefined;

    protected dir = '';
    protected files: MapEntry[] = [];
    protected idx = 0;
    protected inEditor = false;
    protected _open = false;
    /** the file the editor shows; can trail `idx` while a model loads */
    protected shown: string | undefined;
    protected token = 0;

    protected readonly refs = new Map<string, Ref>();
    protected readonly touched = new Set<string>();
    protected readonly views = new Map<string, ViewState>();

    protected readonly onDidCloseEmitter = new Emitter<LeafClose>();
    readonly onDidClose: Event<LeafClose> = this.onDidCloseEmitter.event;
    protected readonly onDidChangeFileEmitter = new Emitter<string>();
    /** the file in front changed (for the drawer's highlight) */
    readonly onDidChangeFile: Event<string> = this.onDidChangeFileEmitter.event;

    get isOpen(): boolean { return this._open; }
    /** whether you're in the code (not the file list) */
    get inCode(): boolean { return this._open && this.inEditor; }
    protected readonly onDidChangeModeEmitter = new Emitter<boolean>();
    /** fires when you go into the code or back to the file list */
    readonly onDidChangeMode: Event<boolean> = this.onDidChangeModeEmitter.event;
    get current(): MapEntry | undefined { return this._open ? this.files[this.idx] : undefined; }

    /** Any file with unsaved changes, open or not. */
    get hasUnsaved(): boolean {
        return [...this.refs.values()].some(r => r.object.dirty);
    }

    mount(el: HTMLElement): void {
        this.el = el;
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = `
            <svg class="sl-curve" aria-hidden="true"><defs><linearGradient id="sl-route" gradientUnits="userSpaceOnUse">
              <stop offset="0" stop-color="#0a84ff" stop-opacity=".85"/><stop offset="1" stop-color="#0a84ff" stop-opacity=".35"/></linearGradient></defs>
              <path/><circle class="port src" r="2.5"/><circle class="port dst" r="2.5"/></svg>
            <div class="sl-list" role="listbox" aria-label="Files in this folder">
              <div class="sl-dir">${folderIcon}<span></span></div>
              <div class="sl-cards"></div>
            </div>
            <section class="sl-editor">
              <header><span class="sl-crumbs"></span><span class="sl-meta"></span></header>
              <div class="sl-code"></div>
              <div class="sl-vimbar"></div>
              <div class="sl-note"></div>
            </section>
            <div class="sl-tip" role="tooltip"></div>
            <div class="sl-toast" role="status"></div>`;
        const q = <T extends Element>(s: string) => el.querySelector(s) as T;
        this.curve = q('.sl-curve path');
        this.ports = [q('.sl-curve .src'), q('.sl-curve .dst')];
        this.grad = q('#sl-route');
        this.listEl = q('.sl-list');
        this.dirEl = q('.sl-dir span');
        this.cardsEl = q('.sl-cards');
        this.edEl = q('.sl-editor');
        this.crumbsEl = q('.sl-crumbs');
        this.metaEl = q('.sl-meta');
        this.codeEl = q('.sl-code');
        this.noteEl = q('.sl-note');
        this.tipEl = q('.sl-tip');
        this.toastEl = q('.sl-toast');

        this.cardsEl.addEventListener('click', e => this.onCardClick(e));
        this.cardsEl.addEventListener('mouseover', e => this.showTip(e));
        this.cardsEl.addEventListener('mouseleave', () => this.tipEl.classList.remove('show'));
        this.listEl.addEventListener('scroll', () => this.placeCurve(), { passive: true });
        /* clicking the code goes into it, like l */
        this.codeEl.addEventListener('mousedown', () => {
            if (this._open && !this.inEditor && this.shown) {
                this.setInEditor(true, false);
            }
        });
        new ResizeObserver(() => this._open && this.placeCurve()).observe(el);
        this.edEl.addEventListener('transitionend', e => {
            if (e.target === this.edEl && e.propertyName === 'left') {
                this.placeCurve();
                this.el.classList.remove('sliding');
            }
        });
        this.model.onDidChange(() => this._open && this.reloadSiblings());
        this.model.onDidLoad(() => this._open && this.reloadSiblings());
        this.fileService.onDidFilesChange(event => {
            const f = this.current;
            if (!f) {
                return;
            }
            const ref = this.refs.get(f.path);
            if (event.contains(f.uri, FileChangeType.DELETED)) {
                this.flash(`${f.name} was deleted on disk${ref?.object.dirty ? ' · your edits are kept until you close it' : ''}`);
            } else if (event.contains(f.uri, FileChangeType.UPDATED) && ref?.object.dirty) {
                this.flash(`${f.name} changed on disk · your edits are kept, saving asks first`);
            }
        });
    }

    // ------------------------------------------------------------------ open / close

    /** Opens `entry` with its sibling files. `fromRect` is where it was on screen, for the animation. */
    async open(entry: MapEntry, fromRect?: DOMRect): Promise<void> {
        const dir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
        if (this._open && dir === this.dir) {
            this.select(this.files.findIndex(f => f.path === entry.path), this.inEditor);
            return;
        }
        this._open = true;
        this.dir = dir;
        this.files = this.siblings(entry);
        this.idx = Math.max(0, this.files.findIndex(f => f.path === entry.path));
        this.inEditor = false;
        this.shown = undefined;
        this.el.setAttribute('aria-hidden', 'false');
        this.el.classList.add('open');
        this.el.classList.remove('rail', 'coding');
        /* the folder's own name; the full path is in the header and on hover */
        this.dirEl.textContent = `${dir ? dir.slice(dir.lastIndexOf('/') + 1) : this.model.root?.name ?? ''}/`;
        this.dirEl.title = dir || (this.model.root?.name ?? '');
        this.renderCards();
        this.scrollToCurrent(false);
        this.updateHeader();
        this.placeCurve();
        this.animateIn(fromRect);
        this.onDidChangeFileEmitter.fire(entry.path);
        await this.show(entry);
    }

    close(): void {
        if (!this._open) {
            return;
        }
        this.code?.end(false);
        const f = this.files[this.idx];
        const rect = this.cardEl(this.idx)?.getBoundingClientRect();
        this.saveView();
        this._open = false;
        this.inEditor = false;
        this.vimModeKey?.set('');
        this.token++;
        this.el.setAttribute('aria-hidden', 'true');
        this.tipEl.classList.remove('show');
        if (this.editor?.isFocused()) {
            (document.activeElement as HTMLElement | null)?.blur();
        }
        const done = () => this.el.classList.remove('open', 'leaving');
        if (calm()) {
            done();
        } else {
            this.el.classList.add('leaving');
            this.el.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.985)' }], { duration: 200, easing: 'ease-in' }).onfinish = done;
        }
        this.releaseUntouched();
        this.onDidCloseEmitter.fire({ path: f.path, rect });
    }

    // ------------------------------------------------------------------ keys

    /** Keys from the file list (focus is not in the code). */
    key(key: string): boolean {
        if (!this._open) {
            return false;
        }
        switch (key) {
            case 'j': this.select(this.idx - 1, false); break;
            case 'k': this.select(this.idx + 1, false); break;
            case 'l': this.setInEditor(true, true); break;
        }
        return true;
    }

    /** Keys while anywhere in the New view, the code included: ⌘S and Esc. */
    globalKey(event: KeyboardEvent): boolean {
        if (!this._open) {
            return false;
        }
        if (this.code?.key(event)) {
            return true;
        }
        const mod = isOSX ? event.metaKey : event.ctrlKey;
        if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
            this.save();
            return true;
        }
        const inCode = this.inEditor && !!this.editor?.isFocused() && (this.vim?.idle ?? true) && !this.code?.busy;
        if (!inCode || mod || event.altKey || event.ctrlKey || event.metaKey) {
            return false;
        }
        /* vim normal mode with nothing half-typed: Esc, or h at the first column, back to the file list */
        if ((event.key === 'Escape' && !this.monacoWantsEscape())
            || (event.key === 'h' && !event.shiftKey && this.editor!.getControl().getPosition()?.column === 1)) {
            this.setInEditor(false, true);
            return true;
        }
        return false;
    }

    /** Esc belongs to Monaco while one of its widgets is up, or to drop a selection or extra cursors. */
    protected monacoWantsEscape(): boolean {
        const control = this.editor!.getControl();
        const sels = control.getSelections() ?? [];
        if (sels.length > 1 || sels.some(s => !s.isEmpty())) {
            return true;
        }
        return !!this.codeEl.querySelector('.suggest-widget.visible, .find-widget.visible, .parameter-hints-widget.visible, .rename-box, .zone-widget, .monaco-hover:not(.hidden)');
    }

    // ------------------------------------------------------------------ files

    protected siblings(entry: MapEntry): MapEntry[] {
        const kids = (this.model.children(this.dir) ?? []).filter(e => !e.isDir);
        return kids.some(e => e.path === entry.path) ? kids : [...kids, entry];
    }

    protected reloadSiblings(): void {
        const cur = this.files[this.idx];
        const kids = (this.model.children(this.dir) ?? []).filter(e => !e.isDir);
        if (!kids.length && !this.model.isFolder(this.dir) && this.dir !== '') {
            return;
        }
        this.files = kids.some(e => e.path === cur.path) ? kids : [...kids, cur];
        this.idx = this.files.findIndex(f => f.path === cur.path);
        this.renderCards();
        this.placeCurve();
    }

    protected select(i: number, stayInEditor: boolean): void {
        if (i < 0 || i >= this.files.length || i === this.idx) {
            return;
        }
        this.saveView();
        this.idx = i;
        this.renderCards();
        this.scrollToCurrent(true);
        this.placeCurve();
        this.updateHeader();
        this.onDidChangeFileEmitter.fire(this.files[i].path);
        this.show(this.files[i]).then(() => {
            if (stayInEditor && this.idx === i) {
                this.editor?.focus();
            }
        });
    }

    /** Puts `entry` in the editor, loading its model if needed. */
    protected async show(entry: MapEntry): Promise<void> {
        this.code?.end(false);
        const token = ++this.token;
        const editor = await this.ensureEditor(entry);
        if (token !== this.token) {
            return;
        }
        const skip = await this.unsupported(entry);
        if (token !== this.token) {
            return;
        }
        if (skip) {
            this.shown = undefined;
            this.noteEl.textContent = skip;
            this.el.classList.add('noted');
            this.updateHeader();
            return;
        }
        let ref = this.refs.get(entry.path);
        if (!ref) {
            try {
                ref = await this.textModels.createModelReference(entry.uri) as unknown as Ref;
            } catch {
                if (token === this.token) {
                    this.noteEl.textContent = 'This file could not be read.';
                    this.el.classList.add('noted');
                }
                return;
            }
            if (this.refs.has(entry.path)) {
                ref.dispose();
                ref = this.refs.get(entry.path)!;
            } else {
                this.refs.set(entry.path, ref);
                this.watch(entry.path, ref);
            }
        }
        /* drop models nobody edited, except the one coming up */
        this.releaseUntouched(entry.path);
        if (token !== this.token) {
            return;
        }
        this.el.classList.remove('noted');
        const control = editor.getControl();
        if (control.getModel() !== ref.object.textEditorModel) {
            control.setModel(ref.object.textEditorModel);
        }
        const view = this.views.get(entry.path);
        if (view) {
            control.restoreViewState(view);
        } else {
            control.setScrollTop(0);
            control.setPosition({ lineNumber: 1, column: 1 });
        }
        this.shown = entry.path;
        control.updateOptions({ readOnly: !!ref.object.readOnly });
        this.updateHeader();
    }

    protected async unsupported(entry: MapEntry): Promise<string | undefined> {
        if (BINARY.test(entry.name)) {
            return `${entry.name} is a binary file, so it has no text to show.`;
        }
        try {
            const stat = await this.fileService.resolve(entry.uri, { resolveMetadata: true });
            if (stat.size > MAX_SIZE) {
                return `${entry.name} is ${(stat.size / 1048576).toFixed(0)} MB, too large to open here.`;
            }
        } catch {
            return 'This file could not be read.';
        }
        return undefined;
    }

    protected watch(path: string, ref: Ref): void {
        const m = ref.object;
        m.onDidChangeContent(() => {
            this.touched.add(path);
            if (this.shown === path) {
                this.updateHeader();
            }
        });
        m.onDirtyChanged(() => {
            this.renderCards();
            if (this.shown === path) {
                this.updateHeader();
            }
        });
    }

    protected releaseUntouched(keep?: string): void {
        for (const [path, ref] of [...this.refs]) {
            const inFront = this._open && (path === keep || path === this.shown);
            if (!inFront && !ref.object.dirty && !this.touched.has(path)) {
                ref.dispose();
                this.refs.delete(path);
                this.views.delete(path);
            }
        }
    }

    protected saveView(): void {
        if (this.shown && this.editor) {
            const v = this.editor.getControl().saveViewState();
            if (v) {
                this.views.set(this.shown, v);
            }
        }
    }

    protected async save(): Promise<void> {
        const f = this.current;
        const ref = f && this.refs.get(f.path);
        if (!f || !ref) {
            return;
        }
        if (!ref.object.dirty) {
            this.flash('No changes to save');
            return;
        }
        try {
            await ref.object.save();
            this.flash(ref.object.dirty ? `${f.name} was not saved` : `Saved ${f.name}`);
        } catch {
            this.flash(`${f.name} was not saved`);
        }
    }

    protected async ensureEditor(entry: MapEntry): Promise<MonacoEditor> {
        if (this.editor) {
            return this.editor;
        }
        if (!this.creating) {
            this.creating = this.editorProvider.createInline(entry.uri, this.codeEl, {
                lineNumbers: 'on',
                folding: true,
                glyphMargin: false,
                lineDecorationsWidth: 12,
                lineNumbersMinChars: 4,
                renderLineHighlight: 'line',
                selectionHighlight: true,
                wordWrap: 'off',
                scrollBeyondLastLine: true,
                overviewRulerLanes: 0,
                hideCursorInOverviewRuler: true,
                scrollbar: { horizontal: 'auto', verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
                minimap: { enabled: false },
                automaticLayout: true,
                fontSize: 13,
                lineHeight: 20,
                fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
                padding: { top: 12, bottom: 12 },
                smoothScrolling: true,
                /* the cursor line stays centred while scrolling */
                cursorSurroundingLines: 999,
                cursorSurroundingLinesStyle: 'all',
                cursorSmoothCaretAnimation: 'on',
                cursorBlinking: 'smooth',
                roundedSelection: true,
                fixedOverflowWidgets: true,
                stickyScroll: { enabled: false },
                guides: { indentation: true }
            }).then(editor => {
                this.editor = editor;
                const control = editor.getControl();
                this.vim = new LeafVim(control, this.el.querySelector('.sl-vimbar') as HTMLElement, () => this.updateHeader(), m => this.flash(m),
                    { save: () => this.save(), close: () => this.close() });
                this.vim.attach();
                this.code = new CodeMode(control, this.vim, this.ai, {
                    path: () => this.files[this.idx]?.path ?? '',
                    flash: m => this.flash(m),
                    changed: () => this.updateHeader()
                }, this.edEl);
                control.onDidChangeCursorPosition(() => this.updateHeader());
                control.onDidFocusEditorText(() => {
                    if (this._open && !this.inEditor) {
                        this.setInEditor(true, false);
                    }
                });
                return editor;
            });
        }
        return this.creating;
    }

    // ------------------------------------------------------------------ in and out of the code

    protected setInEditor(on: boolean, moveFocus: boolean): void {
        if (on && !this.shown) {
            if (this.el.classList.contains('noted')) {
                this.flash('Nothing to edit in this file');
            }
            return;
        }
        if (on === this.inEditor) {
            if (on && moveFocus) {
                this.editor?.focus();
            }
            return;
        }
        this.inEditor = on;
        this.onDidChangeModeEmitter.fire(on);
        this.el.classList.toggle('rail', on);
        this.el.classList.toggle('coding', on);
        this.tipEl.classList.remove('show');
        if (!calm()) {
            this.el.classList.add('sliding');
        }
        this.renderCards();
        this.updateHeader();
        if (calm()) {
            this.placeCurve();
        }
        if (moveFocus) {
            if (on) {
                this.editor?.focus();
            } else {
                (document.activeElement as HTMLElement | null)?.blur();
                (this.el.closest('.sutide-map') as HTMLElement | null)?.focus({ preventScroll: true });
            }
        }
        window.setTimeout(() => this.scrollToCurrent(true), 340);
    }

    // ------------------------------------------------------------------ drawing

    protected renderCards(): void {
        const html: string[] = [];
        this.files.forEach((f, i) => {
            const dirty = this.refs.get(f.path)?.object.dirty;
            const cur = i === this.idx;
            const cls = `sl-card${cur ? ' cur' : ''}${cur && this.inEditor ? ' open' : ''}${dirty ? ' dirty' : ''}${f.ignored ? ' ignored' : ''}`;
            html.push(`<button class="${cls}" type="button" tabindex="-1" role="option" aria-selected="${cur}" data-i="${i}" data-name="${esc(f.name)}">`
                + `${fileIcon}<span class="nm">${esc(f.name)}</span><span class="dot" title="Modified"></span>`
                + `<small class="kind">${esc(kindOf(f.name))}</small></button>`);
        });
        this.cardsEl.innerHTML = html.join('');
    }

    protected cardEl(i: number): HTMLElement | undefined {
        return this.cardsEl.querySelector(`.sl-card[data-i="${i}"]`) as HTMLElement ?? undefined;
    }

    protected scrollToCurrent(smooth: boolean): void {
        const c = this.cardEl(this.idx);
        if (!c) {
            return;
        }
        const list = this.listEl;
        const top = c.offsetTop - list.clientHeight / 2 + CARD / 2;
        list.scrollTo({ top: Math.max(0, top), behavior: smooth && !calm() ? 'smooth' : 'auto' });
    }

    /** The route from the file's card to the editor's header: the map's bracket shape. */
    protected placeCurve(): void {
        const c = this.cardEl(this.idx);
        if (!c || !this._open) {
            return;
        }
        const box = this.el.getBoundingClientRect(), cr = c.getBoundingClientRect(), er = this.edEl.getBoundingClientRect();
        const x1 = cr.right - box.left, y1 = Math.min(Math.max(cr.top + cr.height / 2 - box.top, 0), box.height);
        const x2 = er.left - box.left, y2 = er.top - box.top + HEADER / 2;
        const sx = Math.round((x1 + x2) / 2);
        this.curve.setAttribute('d', elbow(x1, y1, sx, x2, y2, 10));
        this.grad.setAttribute('x1', String(x1));
        this.grad.setAttribute('x2', String(x2));
        this.ports[0].setAttribute('cx', String(x1)); this.ports[0].setAttribute('cy', String(y1));
        this.ports[1].setAttribute('cx', String(x2)); this.ports[1].setAttribute('cy', String(y2));
    }

    protected updateHeader(): void {
        this.vimModeKey ??= this.contextKeys.createKey<string>('sutideVimMode', '');
        this.vimModeKey.set(this._open && this.inEditor && this.vim ? this.vim.mode : '');
        const f = this.files[this.idx];
        if (!f) {
            return;
        }
        const root = this.model.root?.name ?? '';
        const parts = [root, ...f.path.split('/')];
        this.crumbsEl.innerHTML = parts.map((p, i) => `<span${i === parts.length - 1 ? ' class="cur"' : ''}>${esc(p)}</span>`).join('<i>/</i>');
        const ref = this.shown === f.path ? this.refs.get(f.path) : undefined;
        const meta: string[] = [];
        if (ref?.object.dirty) {
            meta.push('<span class="mod"><span class="dot"></span>Modified</span>');
        }
        if (this.inEditor && this.vim && ref) {
            const badge = this.code?.badge;
            meta.unshift(`<span class="vmode ${badge ? badge.toLowerCase() : this.vim.mode}">${esc(badge ?? this.vim.label)}</span>`);
            const hint = this.code?.hint();
            if (hint) {
                meta.unshift(`<span class="cm-hint"><kbd>⌘I</kbd> ${hint}</span>`);
            }
        }
        meta.push(`<span>${esc(kindOf(f.name))}</span>`);
        if (ref) {
            const lines = ref.object.textEditorModel.getLineCount();
            meta.push(`<span>${lines.toLocaleString()} ${lines === 1 ? 'line' : 'lines'}</span>`);
            const pos = this.editor?.getControl().getPosition();
            if (pos) {
                meta.push(`<span class="pos">Ln ${pos.lineNumber}, Col ${pos.column}</span>`);
            }
        }
        this.metaEl.innerHTML = meta.join('<i>·</i>');
        this.edEl.classList.toggle('focus', this.inEditor);
    }

    protected showTip(e: MouseEvent): void {
        const card = (e.target as HTMLElement).closest('.sl-card') as HTMLElement | null;
        if (!card || !this.inEditor) {
            this.tipEl.classList.remove('show');
            return;
        }
        const box = this.el.getBoundingClientRect(), r = card.getBoundingClientRect();
        this.tipEl.textContent = card.dataset.name ?? '';
        this.tipEl.style.left = `${r.right - box.left + 10}px`;
        this.tipEl.style.top = `${r.top - box.top + r.height / 2}px`;
        this.tipEl.classList.add('show');
    }

    protected onCardClick(e: MouseEvent): void {
        const card = (e.target as HTMLElement).closest('.sl-card') as HTMLElement | null;
        if (!card) {
            return;
        }
        const i = +card.dataset.i!;
        if (i === this.idx) {
            this.setInEditor(true, true);
            return;
        }
        this.select(i, this.inEditor);
        if (!this.inEditor) {
            (this.el.closest('.sutide-map') as HTMLElement | null)?.focus({ preventScroll: true });
        }
    }

    protected flashTimer: number | undefined;
    flash(msg: string): void {
        this.toastEl.textContent = msg;
        this.toastEl.classList.add('show');
        window.clearTimeout(this.flashTimer);
        this.flashTimer = window.setTimeout(() => this.toastEl.classList.remove('show'), 1800);
    }

    // ------------------------------------------------------------------ motion

    /** The file travels from the map into the column, its siblings slide in, the editor grows out of it. */
    protected animateIn(fromRect?: DOMRect): void {
        if (calm()) {
            return;
        }
        const card = this.cardEl(this.idx);
        if (card && fromRect) {
            const r = card.getBoundingClientRect();
            card.animate([
                { transformOrigin: '0 0', transform: `translate(${fromRect.left - r.left}px,${fromRect.top - r.top}px) scale(${fromRect.width / r.width},${fromRect.height / r.height})` },
                { transformOrigin: '0 0', transform: 'none' }
            ], { duration: 420, easing: EASE });
        }
        this.cardsEl.querySelectorAll('.sl-card').forEach((n, k) => {
            if (n === card) {
                return;
            }
            const d = Math.abs(k - this.idx);
            n.animate([{ opacity: 0, transform: `translateY(${k < this.idx ? -14 : 14}px)` }, { opacity: 1, transform: 'none' }],
                { duration: 300, delay: 140 + Math.min(d, 12) * 28, easing: EASE, fill: 'backwards' });
        });
        this.listEl.querySelector('.sl-dir')!.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 200, fill: 'backwards' });
        const er = this.edEl.getBoundingClientRect();
        const from = fromRect ?? card?.getBoundingClientRect();
        if (from && er.width) {
            this.edEl.animate([
                { transformOrigin: '0 0', opacity: 0.2, transform: `translate(${from.left - er.left}px,${from.top - er.top}px) scale(${from.width / er.width},${from.height / er.height})` },
                { transformOrigin: '0 0', opacity: 1, transform: 'none' }
            ], { duration: 460, delay: 60, easing: EASE, fill: 'backwards' });
        }
        this.curve.parentElement!.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, delay: 380, fill: 'backwards' });
    }
}
