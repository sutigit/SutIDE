// *****************************************************************************
// The File View: an open file in the New view, the last of the three views.
// On the left the file's folder as a small tree (the folder as a header node,
// then its folders and files); on the right the code in a real Monaco editor.
// The focused item sits on the center line inside a fixed soft band, lifted;
// j/k slide the tree past the band on the Folder View's spring. Behaviour and
// motion follow the approved prototype; the look is SutIDE's own.
//
// Keys (Ben's mapping): in the tree j/k move, l on a file goes into the code,
// l on a folder goes into it in the Folder View; ⇧J/⇧K scroll the code, ⇧H/⇧L
// pan it. In the code (the "Editor View") h at the start of a line goes back
// to the tree; Esc stays vim's. S / D leave (handled by the view). ⌘S saves.
//
// One Monaco editor is reused for every file; each file keeps its own text
// model, so unsaved changes, undo history, cursor and scroll survive moving
// around and closing the file.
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
import { CodeCamera } from './code-camera.js';
import { jMovesUp, LeafVim } from './leaf-vim.js';
import { AiEditor } from './ai-editor.js';
import { AiJobs } from './ai-jobs.js';
import { SutideAi } from './sutide-ai.js';
import { NotesStore } from './notes-store.js';
import { MarkersStore } from './markers-store.js';
import { aiClass, aiHTML, diffHTML, gitClass, markClass, markHTML, refreshAi, refreshGit, refreshMarks } from './node-marks.js';
import { GitState } from './git-state.js';
import { ClassAt, ClassModel, CssClassDefs } from './css-class-defs.js';
import URI from '@theia/core/lib/common/uri';
import { QuickInputService } from '@theia/core/lib/common/quick-pick-service';
import { NodeJobs } from './node-jobs.js';
import { LineNotes } from './line-notes.js';
import { DIFF_KEY, EditorDiff, linesOf } from './editor-diff.js';
import { ContextKey, ContextKeyService } from '@theia/core/lib/browser/context-key-service';
import { StandaloneServices } from '@theia/monaco-editor-core/esm/vs/editor/standalone/browser/standaloneServices.js';
import { ILanguageFeaturesService } from '@theia/monaco-editor-core/esm/vs/editor/common/services/languageFeatures.js';
import { getDefinitionsAtPosition } from '@theia/monaco-editor-core/esm/vs/editor/contrib/gotoSymbol/browser/goToSymbol.js';
import { CancellationToken } from '@theia/monaco-editor-core/esm/vs/base/common/cancellation.js';

const SLOW = 'cubic-bezier(.45,0,.25,1)';
const MAX_SIZE = 10 * 1024 * 1024;
const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|pdf|zip|gz|tgz|xz|bz2|7z|rar|jar|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|ogg|wav|flac|exe|dll|so|dylib|node|bin|class|o|a|sqlite|db)$/i;

/* tree geometry, from the prototype: header W+12 wide, items W-24 wide, 38 high, 10 apart, 24 px ticks */
const TW = 232, HH = 48, NW = 196, IH = 38, GAP = 10, FX = 36, SPX = 12;
const TREE_LEFT = 20, EDGE = 64, RAIL = 40, RAIL_EDITOR = 82;
const T = { glide: 480, rail: 320, spring: 19 };

interface Ref { object: MonacoEditorModel; dispose(): void }
type Control = ReturnType<MonacoEditor['getControl']>;
type ViewState = ReturnType<Control['saveViewState']>;

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const fileIcon = '<svg class="fi" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
const folderIcon = '<svg class="fo" width="15" height="15" viewBox="0 0 24 24" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>';

/** Where things were on screen, by path; '' is the project root. LGO is the "Open in Folder View" node. */
export type Rects = Map<string, DOMRect>;
export const LGO = '\u0000lgo';

export interface LeafClose {
    path: string;
    rects: Rects;
    /** the folder to land in (l on a folder in the tree) */
    enter?: string;
    /** the file that was open in the editor */
    file?: string;
}

export interface CodePlace { path: string; line: number; column: number }

@injectable()
export class FileLeaf {

    @inject(FolderMapModel) protected readonly model: FolderMapModel;
    @inject(FileService) protected readonly fileService: FileService;
    @inject(MonacoEditorProvider) protected readonly editorProvider: MonacoEditorProvider;
    @inject(MonacoTextModelService) protected readonly textModels: MonacoTextModelService;
    @inject(ContextKeyService) protected readonly contextKeys: ContextKeyService;
    @inject(SutideAi) protected readonly ai: SutideAi;
    @inject(NotesStore) protected readonly notes: NotesStore;
    @inject(MarkersStore) protected readonly markers: MarkersStore;
    @inject(NodeJobs) protected readonly jobs: NodeJobs;
    @inject(GitState) protected readonly git: GitState;
    @inject(CssClassDefs) protected readonly cssDefs: CssClassDefs;
    @inject(QuickInputService) protected readonly quickInput: QuickInputService;
    protected lineNotes: LineNotes | undefined;
    /** For keymaps.json `when` clauses: the vim mode while the code has focus, '' otherwise. */
    protected vimModeKey: ContextKey<string> | undefined;

    el: HTMLElement;
    protected treeEl: HTMLElement;
    protected itemsEl: HTMLElement;
    protected headEl: HTMLElement;
    protected spine: SVGPathElement;
    protected spineSvg: SVGSVGElement;
    protected edEl: HTMLElement;
    protected nameEl: HTMLElement;
    protected metaEl: HTMLElement;
    protected codeEl: HTMLElement;
    protected noteEl: HTMLElement;
    protected lgoEl: HTMLElement;

    /** The editor, once a file has been opened. */
    editor: MonacoEditor | undefined;
    vim: LeafVim | undefined;
    code: AiEditor | undefined;
    /** the ⌘I jobs in every file (they outlive the editor) */
    protected _aiJobs: AiJobs | undefined;

    /** Files with ⌘I changes not yet accepted or rejected (or still being written). */
    get aiUnreviewed(): string[] {
        return this._aiJobs?.unreviewed ?? [];
    }
    get aiJobs(): AiJobs {
        if (!this._aiJobs) {
            const jobs = this._aiJobs = new AiJobs(this.ai);
            jobs.cwd = () => this.model.root?.uri.path.fsPath();
            /* the nodes of every view show the file's AI work */
            this.jobs.inFile = jobs;
            jobs.onDidChangeFile(path => this.jobs.touch(path));
        }
        return this._aiJobs;
    }
    camera: CodeCamera | undefined;
    /** the diff against the last commit (⌘⇧D) */
    diff: EditorDiff | undefined;
    protected creating: Promise<MonacoEditor> | undefined;

    protected dir = '';
    protected items: MapEntry[] = [];
    protected idx = 0;
    protected inEditor = false;
    protected _open = false;
    /** the file the editor shows; can trail `idx` while a model loads */
    protected shown: string | undefined;
    protected token = 0;

    protected readonly refs = new Map<string, Ref>();
    protected readonly touched = new Set<string>();
    protected readonly views = new Map<string, ViewState>();

    /* the tree's slide */
    protected ky = 0;
    protected readonly sl = { x: 0, v: 0, raf: 0, last: 0 };
    protected win = { a: 0, b: -1 };
    protected rows: { b: HTMLElement; y: number; o: string }[] = [];

    /** shows a hint toast (the view's toast) */
    flasher: (msg: string) => void = () => undefined;
    /** ⌃O / ⌃I pressed in the code: the app's jump list, not vim's own */
    onNav: (back: boolean) => void = () => undefined;
    /** gd found a definition (this file or another): the view saves where you are and goes there */
    onDefinition: (to: { uri: string; line: number; column: number }) => void = () => undefined;

    protected readonly onDidCloseEmitter = new Emitter<LeafClose>();
    readonly onDidClose: Event<LeafClose> = this.onDidCloseEmitter.event;
    protected readonly onDidChangeFileEmitter = new Emitter<string>();
    /** the item in front changed (for the drawer's highlight and the title) */
    readonly onDidChangeFile: Event<string> = this.onDidChangeFileEmitter.event;
    protected readonly onDidChangeModeEmitter = new Emitter<boolean>();
    /** fires when you go into the code or back to the tree */
    readonly onDidChangeMode: Event<boolean> = this.onDidChangeModeEmitter.event;
    protected readonly onDidJumpEmitter = new Emitter<CodePlace>();
    /** a jump in the code (G, gg, %, search ...): the place it leaves */
    readonly onDidJump: Event<CodePlace> = this.onDidJumpEmitter.event;

    get isOpen(): boolean { return this._open; }
    /** whether you're in the code (not the tree) */
    get inCode(): boolean { return this._open && this.inEditor; }
    /** the focused item: a file, or a folder of the tree */
    get current(): MapEntry | undefined { return this._open ? this.items[this.idx] : undefined; }
    /** where the cursor is, while in the code */
    /** the focused tree item on screen (a note box sits by it) */
    itemRect(): DOMRect | undefined {
        return this.itemsEl.querySelector('.ft-item.focus')?.getBoundingClientRect();
    }

    /** the AI's state on a node changed: the tree follows, without a redraw */
    aiChanged(path: string): void {
        if (!this._open) {
            return;
        }
        this.itemsEl.querySelectorAll<HTMLElement>('.ft-item[data-path]').forEach(b => {
            if (b.dataset.path === path) {
                refreshAi(this.jobs, b, path);
            }
        });
    }

    /** git changed: the tree's numbers and words follow, without a redraw */
    gitChanged(): void {
        if (!this._open) {
            return;
        }
        this.itemsEl.querySelectorAll<HTMLElement>('.ft-item[data-path]').forEach(b => {
            const path = b.dataset.path!, file = !b.classList.contains('fold');
            refreshGit(this.git, b, path, file, file ? `<small class="kind">${esc(kindOf(path.slice(path.lastIndexOf('/') + 1)))}</small>` : '');
        });
        this.renderHead();
    }

    /** markers changed: the tree's marks follow, without a redraw */
    marksChanged(): void {
        if (this._open) {
            this.itemsEl.querySelectorAll<HTMLElement>('.ft-item[data-path]').forEach(b => refreshMarks(this.markers, b, b.dataset.path!));
            if (this.headEl.dataset.path !== undefined) {
                refreshMarks(this.markers, this.headEl, this.headEl.dataset.path);
            }
        }
    }

    /** notes changed: the tree's note tabs follow */
    notesChanged(): void {
        if (this._open) {
            this.renderRows(true);
            this.paint();
        }
    }

    get codePlace(): CodePlace | undefined {
        const pos = this.inCode && this.shown ? this.editor?.getControl().getPosition() : undefined;
        return pos && this.shown ? { path: this.shown, line: pos.lineNumber, column: pos.column } : undefined;
    }

    /** Any file with unsaved changes, open or not. */
    get hasUnsaved(): boolean {
        return [...this.refs.values()].some(r => r.object.dirty);
    }

    /** Paths (from the root) of the files with unsaved changes. */
    get unsaved(): string[] {
        return [...this.refs].filter(([, r]) => r.object.dirty).map(([path]) => path);
    }

    /** Saves every file with unsaved changes; true if all of them were saved. */
    async saveAll(): Promise<boolean> {
        for (const r of this.refs.values()) {
            if (r.object.dirty) {
                await r.object.save().catch(() => undefined);
            }
        }
        return !this.hasUnsaved;
    }

    mount(el: HTMLElement): void {
        this.el = el;
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = `
            <div class="ft-lens" aria-hidden="true"></div>
            <div class="ft-hot" aria-hidden="true"></div>
            <div class="ft-tree" role="listbox" aria-label="This folder">
              <div class="ft-items"><svg class="ft-spine" aria-hidden="true"><path/></svg><div class="ft-rows"></div></div>
              <button class="ft-head" type="button" tabindex="-1"></button>
            </div>
            <button class="ft-lgo" type="button" tabindex="-1">${folderIcon}<span>Open in Folder View</span><kbd>l</kbd></button>
            <section class="sl-editor">
              <header><span class="sl-name"></span><span class="sl-meta"></span></header>
              <div class="sl-code"></div>
              <div class="sl-vimbar"></div>
              <div class="sl-note"></div>
            </section>`;
        const q = <E extends Element>(s: string) => el.querySelector(s) as E;
        this.treeEl = q('.ft-tree');
        this.itemsEl = q('.ft-items');
        this.headEl = q('.ft-head');
        this.spineSvg = q('.ft-spine');
        this.spine = q('.ft-spine path');
        this.edEl = q('.sl-editor');
        this.nameEl = q('.sl-name');
        this.metaEl = q('.sl-meta');
        this.codeEl = q('.sl-code');
        this.noteEl = q('.sl-note');
        this.lgoEl = q('.ft-lgo');

        this.itemsEl.addEventListener('click', e => this.onItemClick(e));
        this.lgoEl.addEventListener('click', () => this.enterFolder());
        /* the diff switch and its layout, in the editor's header */
        this.metaEl.addEventListener('mousedown', e => {
            const b = (e.target as HTMLElement).closest<HTMLElement>('[data-dv]');
            if (!b) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            if (b.dataset.dv === 'toggle') {
                this.toggleDiff();
            } else {
                this.diff?.setSplit(b.dataset.dv === 'split');
            }
        });
        this.headEl.addEventListener('click', () => this.flash('D Folder View · S Atlas View'));
        /* clicking the code goes into it, like l */
        this.codeEl.addEventListener('mousedown', () => {
            if (this._open && !this.inEditor && this.shown) {
                this.setInEditor(true, false);
            }
        });
        new ResizeObserver(() => this._open && this.place(true)).observe(el);
        window.addEventListener('keyup', e => this.scrollKeyUp(e), true);
        window.addEventListener('blur', () => this.scrollStop());
        this.model.onDidChange(() => this._open && this.reloadItems());
        this.model.onDidLoad(() => this._open && this.reloadItems());
        this.fileService.onDidFilesChange(event => {
            const f = this.shownEntry();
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

    protected shownEntry(): MapEntry | undefined {
        return this.items.find(i => i.path === this.shown);
    }

    // ------------------------------------------------------------------ open / close

    /**
     * Opens `entry` with its folder as the tree. `from` holds where the Folder View's
     * nodes were on screen (by path), for the glide; none = appear in place.
     */
    async open(entry: MapEntry, from?: Rects): Promise<void> {
        const dir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
        if (this._open && dir === this.dir) {
            this.select(this.items.findIndex(f => f.path === entry.path), this.inEditor);
            return;
        }
        this._open = true;
        this.dir = dir;
        this.items = this.list(entry);
        this.idx = Math.max(0, this.items.findIndex(f => f.path === entry.path));
        this.inEditor = false;
        this.shown = undefined;
        this.el.setAttribute('aria-hidden', 'false');
        this.el.classList.add('open');
        this.el.classList.remove('rail', 'coding', 'folder', 'leaving');
        this.el.getAnimations().forEach(a => a.cancel());
        this.renderHead();
        this.place(true);
        this.updateHeader();
        this.animateIn(from);
        this.onDidChangeFileEmitter.fire(entry.path);
        await this.showItem();
    }

    /** Where the header and the items are on screen, by path. */
    rects(): Rects {
        const r: Rects = new Map();
        r.set(this.dir, this.headEl.getBoundingClientRect());
        this.itemsEl.querySelectorAll<HTMLElement>('.ft-item').forEach(b => r.set(b.dataset.path!, b.getBoundingClientRect()));
        if (this.el.classList.contains('folder')) {
            r.set(LGO, this.lgoEl.getBoundingClientRect());
        }
        return r;
    }

    /** Closes the file. `animated` = the editor fades out by the middle of the glide back. */
    close(animated = true, enter?: string): void {
        if (!this._open) {
            return;
        }
        this.code?.leaveFile();
        this.scrollStop();
        const f = this.items[this.idx];
        const rects = this.rects();
        this.saveView();
        this._open = false;
        this.inEditor = false;
        this.vimModeKey?.set('');
        this.token++;
        this.el.setAttribute('aria-hidden', 'true');
        if (this.editor?.isFocused()) {
            (document.activeElement as HTMLElement | null)?.blur();
        }
        const done = () => this.el.classList.remove('open', 'leaving', 'rail', 'coding', 'folder', 'sliding');
        if (!animated || calm()) {
            done();
        } else {
            this.el.classList.add('leaving');
            this.el.animate([{ opacity: 1 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }], { duration: T.glide, easing: SLOW }).onfinish = done;
        }
        this.releaseUntouched();
        this.onDidCloseEmitter.fire({ path: f?.path ?? this.dir, rects, enter, file: this.shown });
    }

    // ------------------------------------------------------------------ keys

    /** Keys from the tree (focus is not in the code). */
    key(key: string): boolean {
        if (!this._open) {
            return false;
        }
        switch (key) {
            case 'j': this.select(this.idx - 1, false); break;
            case 'k': this.select(this.idx + 1, false); break;
            case 'l':
                if (this.items[this.idx]?.isDir) {
                    this.enterFolder();
                } else {
                    this.cursorOnScreen();
                    this.setInEditor(true, true);
                }
                break;
        }
        return true;
    }

    /** Keys while anywhere in the New view, the code included: ⌘S, ⌃O / ⌃I and h. */
    globalKey(event: KeyboardEvent): boolean {
        if (!this._open) {
            return false;
        }
        const mod = isOSX ? event.metaKey : event.ctrlKey;
        /* ⌘⇧D: the diff on and off, in the File View and in the code (⌘D stays the editor's "add next match");
           ⌘⇧R: revert the block the cursor is in. Matched by key position, so any keyboard layout works */
        if (mod && event.shiftKey && !event.altKey && (event.code === 'KeyD' || event.code === 'KeyR')) {
            if (event.code === 'KeyD') {
                this.toggleDiff();
                return true;
            }
            if (this.inEditor && this.shown) {
                this.diff?.revertAtCursor();
                return true;
            }
            if (this.ghost) {
                this.flash('Removed file · restore it with git (Source Control, later)');
                return true;
            }
            return false;
        }
        /* ⌘N in the code: a note on the cursor line (from insert mode too; not while a ⌘I prompt is open) */
        if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'n' && this.inEditor && this.editor?.isFocused()) {
            if (this.code?.busy) {
                this.flash('Close the ⌘I prompt first');
            } else {
                this.vim?.toNormal();
                this.lineNotes?.toggle();
            }
            return true;
        }
        if (this.code?.key(event)) {
            return true;
        }
        if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
            this.save();
            return true;
        }
        const inCode = this.inEditor && !!this.editor?.isFocused() && (this.vim?.idle ?? true) && !this.code?.busy;
        if (!inCode) {
            return false;
        }
        /* one jump list for the whole app: ⌃O / ⌃I in the code walk it, not vim's own */
        if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && this.vim?.mode === 'normal'
            && (event.key.toLowerCase() === 'o' || event.key.toLowerCase() === 'i')) {
            this.onNav(event.key.toLowerCase() === 'o');
            return true;
        }
        if (mod || event.altKey || event.ctrlKey || event.metaKey) {
            return false;
        }
        /* vim normal mode with nothing half-typed: h at the first column goes back to the tree */
        if (event.key === 'h' && !event.shiftKey && this.editor!.getControl().getPosition()?.column === 1) {
            this.setInEditor(false, true);
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ ⇧J/⇧K/⇧H/⇧L: scroll the code from the tree

    protected scr = { raf: 0, key: '', dx: 0, dy: 0, t0: 0, last: 0, moved: 0, step: 0, up: false };

    /** `k` after the j/k swap: 'j' scrolls up, 'k' down, 'h' left, 'l' right. */
    scrollKey(k: string, event: KeyboardEvent): boolean {
        const control = this.editor?.getControl();
        if (!this._open || this.inEditor || !control || !this.shown) {
            return !!this._open;
        }
        if (event.repeat && this.scr.raf) {
            return true;
        }
        const vertical = k === 'j' || k === 'k';
        const sign = k === 'j' || k === 'h' ? -1 : 1;
        const s = this.scr;
        cancelAnimationFrame(s.raf);
        Object.assign(s, {
            key: event.code, dx: vertical ? 0 : sign, dy: vertical ? sign : 0, t0: performance.now(), last: performance.now(), moved: 0,
            step: vertical ? 4 * (control.getOption(66 /* lineHeight */) as unknown as number || 20) : 64, up: false
        });
        const speed = vertical ? 1100 : 700;
        const tick = (t: number) => {
            const dt = Math.min(0.034, (t - s.last) / 1000);
            s.last = t;
            const ease = Math.min(1, (t - s.t0) / 180);
            let d = speed * (0.35 + 0.65 * ease) * dt;
            if (s.up) {
                d = Math.min(d, s.step - s.moved);
            }
            s.moved += d;
            if (s.dy) {
                control.setScrollTop(control.getScrollTop() + s.dy * d);
            } else {
                control.setScrollLeft(control.getScrollLeft() + s.dx * d);
            }
            s.raf = s.up && s.moved >= s.step - 0.5 ? 0 : requestAnimationFrame(tick);
        };
        s.raf = requestAnimationFrame(tick);
        return true;
    }

    /** Letting go glides on to the end of one step, then stops. */
    protected scrollKeyUp(e: KeyboardEvent): void {
        if (this.scr.raf && (e.code === this.scr.key || e.key === 'Shift')) {
            this.scr.up = true;
            if (this.scr.moved >= this.scr.step) {
                this.scrollStop();
            }
        }
    }

    protected scrollStop(): void {
        cancelAnimationFrame(this.scr.raf);
        this.scr.raf = 0;
    }

    // ------------------------------------------------------------------ items

    /** The folder's folders and files, folders first (the model's order). */
    protected list(entry: MapEntry): MapEntry[] {
        const kids = [...(this.model.children(this.dir) ?? [])];
        return kids.some(e => e.path === entry.path) ? kids : [...kids, entry];
    }

    protected reloadItems(): void {
        const cur = this.items[this.idx];
        const kids = this.model.children(this.dir) ?? [];
        if (!kids.length && !this.model.isFolder(this.dir) && this.dir !== '') {
            return;
        }
        this.items = kids.some(e => e.path === cur.path) ? [...kids] : [...kids, cur];
        this.idx = this.items.findIndex(f => f.path === cur.path);
        this.renderHead();
        this.place(true);
    }

    protected select(i: number, stayInEditor: boolean): void {
        if (i < 0 || i >= this.items.length || i === this.idx) {
            return;
        }
        this.idx = i;
        this.place(false);
        this.onDidChangeFileEmitter.fire(this.items[i].path);
        this.showItem().then(() => {
            if (stayInEditor && this.idx === i) {
                this.editor?.focus();
            }
        });
    }

    /** Puts the focused item on the right: a file's code, or the "Open in Folder View" node for a folder. */
    protected async showItem(): Promise<void> {
        const it = this.items[this.idx];
        if (!it) {
            return;
        }
        const wasFolder = this.el.classList.contains('folder');
        this.el.classList.toggle('folder', it.isDir);
        if (wasFolder !== it.isDir && !calm()) {
            (it.isDir ? this.lgoEl : this.edEl).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, easing: 'ease-out' });
        }
        this.updateHeader();
        if (it.isDir) {
            this.code?.leaveFile();
            return;
        }
        if (this.shown !== it.path) {
            this.saveView();
            await this.show(it);
        }
    }

    /** Puts `entry` in the editor, loading its model if needed. */
    protected async show(entry: MapEntry): Promise<void> {
        this.code?.leaveFile();
        const token = ++this.token;
        const editor = await this.ensureEditor(entry);
        if (token !== this.token) {
            return;
        }
        if (entry.ghost) {
            /* removed since the last commit: nothing on disk; ⌘⇧D shows what it had */
            this.shown = undefined;
            this.ghost = entry.path;
            this.el.classList.add('noted');
            this.diff?.fileChanged();
            await this.showGhost(token);
            return;
        }
        this.ghost = undefined;
        this.el.classList.remove('ghost-diff');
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
        /* set before the model, so the file's ⌘I jobs draw again as the model comes in */
        this.shown = entry.path;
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
        this.lineNotes?.show(entry.path);
        control.updateOptions({ readOnly: !!ref.object.readOnly });
        this.diff?.fileChanged();
        this.updateHeader();
    }

    /** gd: the definition of the symbol under the cursor, from the language's own server. */
    async goDefinition(): Promise<void> {
        const control = this.editor?.getControl();
        /* the editor's inner model type: the same object the language features work on */
        const model = control?.getModel() as unknown as Parameters<typeof getDefinitionsAtPosition>[1] | null | undefined;
        const pos = control?.getPosition();
        if (!control || !model || !pos) {
            return;
        }
        /* a CSS class: the language servers don't know where it is styled */
        const cls = this.cssDefs.classAt(model, pos.lineNumber, pos.column);
        if (cls?.sure) {
            await this.goClass(model, cls);
            return;
        }
        const registry = StandaloneServices.get(ILanguageFeaturesService).definitionProvider;
        if (!registry.has(model)) {
            if (cls) {
                await this.goClass(model, cls);
                return;
            }
            this.flash(`No go to definition for ${model.getLanguageId()} files yet`);
            return;
        }
        let links: Awaited<ReturnType<typeof getDefinitionsAtPosition>> = [];
        try {
            links = await getDefinitionsAtPosition(registry, model, pos, false, CancellationToken.None);
        } catch {
            links = [];
        }
        if (control.getModel() as unknown !== model) {
            return;
        }
        const here = model.uri.toString();
        /* on the definition itself, a link back to it is no jump: take the next one if there is one */
        const link = links.find(l => {
            const r = l.targetSelectionRange ?? l.range;
            return l.uri.toString() !== here || r.startLineNumber !== pos.lineNumber
                || pos.column < r.startColumn || pos.column > r.endColumn;
        });
        if (!link) {
            if (!links.length && cls) {
                /* a string the language server knows nothing about: maybe a class after all */
                await this.goClass(model, cls);
                return;
            }
            this.flash(links.length ? 'This is the definition' : 'No definition found');
            return;
        }
        const r = link.targetSelectionRange ?? link.range;
        this.onDefinition({ uri: link.uri.toString(), line: r.startLineNumber, column: r.startColumn });
    }

    /** gd on a class name: its rule in the stylesheets; a short list when there are several. */
    protected async goClass(model: ClassModel, at: ClassAt): Promise<void> {
        const control = this.editor?.getControl();
        const targets = await this.cssDefs.find(model, at);
        if (control?.getModel() as unknown !== model) {
            return;
        }
        if (!targets.length) {
            this.flash(at.self ? 'This is the only rule for this class' : `No styles found for .${at.name}`);
            return;
        }
        let to = targets[0];
        if (targets.length > 1) {
            const root = this.model.root?.uri;
            const rel = (u: string) => root?.path.relative(new URI(u).path)?.toString() ?? new URI(u).path.base;
            const pick = await this.quickInput.showQuickPick(targets.map(t => ({ label: `${rel(t.uri)}:${t.line}`, description: t.text, target: t })),
                { placeholder: `.${at.name} is styled in ${targets.length} places` });
            if (!pick) {
                this.setInEditor(true, true);
                return;
            }
            to = pick.target;
        }
        this.onDefinition({ uri: to.uri, line: to.line, column: to.column });
    }

    /** Goes to a place in the code (the jump list): the file must be in the tree already, or it opens. */
    async goCode(entry: MapEntry, line: number, column: number): Promise<void> {
        if (!this._open || entry.path.slice(0, entry.path.lastIndexOf('/') < 0 ? 0 : entry.path.lastIndexOf('/')) !== this.dir) {
            await this.open(entry);
        } else {
            const i = this.items.findIndex(f => f.path === entry.path);
            if (i !== this.idx) {
                this.idx = i;
                this.place(false);
                this.onDidChangeFileEmitter.fire(entry.path);
            }
            await this.showItem();
        }
        if (this.shown !== entry.path) {
            return;
        }
        const control = this.editor!.getControl();
        control.setPosition({ lineNumber: line, column });
        control.revealPositionInCenterIfOutsideViewport({ lineNumber: line, column });
        this.setInEditor(true, true);
    }

    /** the removed file in front, if any */
    protected ghost: string | undefined;
    protected ghostLines: string[] | undefined;

    /** A removed file: empty, or with the diff on all of its old lines as removed. */
    protected async showGhost(token: number): Promise<void> {
        const path = this.ghost!;
        const h = await this.git.head(path);
        if (token !== this.token || path !== this.ghost) {
            return;
        }
        this.ghostLines = 'text' in h ? linesOf(h.text) : undefined;
        if (this.ghostLines && this.ghostLines.length > 1 && this.ghostLines[this.ghostLines.length - 1] === '') {
            this.ghostLines.pop();
        }
        this.drawGhost();
    }

    protected drawGhost(): void {
        const lines = this.ghostLines;
        if (EditorDiff.on && lines?.length) {
            this.noteEl.innerHTML = `<div class="sd-ghost"><div class="sd-zone sd-del">${lines.map(l => `<div class="sd-row">${esc(l) || ' '}</div>`).join('')}</div></div>`;
            this.el.classList.add('ghost-diff');
        } else {
            this.noteEl.textContent = `Removed since the last commit · ${DIFF_KEY} shows what it had`;
            this.el.classList.remove('ghost-diff');
        }
        this.updateHeader();
    }

    /** ⌘⇧D or the switch: the diff on and off (one setting for every file). */
    toggleDiff(): void {
        const f = this.items[this.idx];
        if (!f || f.isDir) {
            return;
        }
        if (this.code?.busy) {
            this.flash('Close the ⌘I prompt first');
            return;
        }
        if (this.ghost && f.path === this.ghost) {
            if (!this.ghostLines?.length) {
                this.flash('No changes in this file');
                return;
            }
            EditorDiff.on = !EditorDiff.on;
            this.drawGhost();
            this.diff?.render();
            return;
        }
        this.diff?.toggle();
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
        m.onDidSaveModel(() => this.lineNotes?.saved(path));
        m.onDirtyChanged(() => {
            this.itemsEl.querySelector(`.ft-item[data-path="${CSS.escape(path)}"]`)?.classList.toggle('dirty', m.dirty);
            this.jobs.setUnsaved(path, m.dirty);
            if (this.shown === path) {
                this.updateHeader();
            }
        });
    }

    protected releaseUntouched(keep?: string): void {
        for (const [path, ref] of [...this.refs]) {
            const inFront = this._open && (path === keep || path === this.shown);
            if (!inFront && !ref.object.dirty && !this.touched.has(path) && !this.aiJobs.has(path)) {
                this.lineNotes?.forget(path);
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
        const f = this.shownEntry();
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
                /* the camera (code-camera.ts) drives the view: Monaco only keeps the cursor on screen */
                smoothScrolling: false,
                cursorSurroundingLines: 0,
                cursorSmoothCaretAnimation: 'on',
                cursorBlinking: 'smooth',
                roundedSelection: true,
                fixedOverflowWidgets: true,
                stickyScroll: { enabled: false },
                /* a textarea, not the native EditContext: macOS text keys (⌃O opens a line) must not slip past keys taken here */
                editContext: false,
                guides: { indentation: true }
            }).then(editor => {
                this.editor = editor;
                const control = editor.getControl();
                this.vim = new LeafVim(control, this.el.querySelector('.sl-vimbar') as HTMLElement, () => this.updateHeader(), m => this.flash(m),
                    { save: () => this.save(), close: () => this.close(), definition: () => this.goDefinition() });
                this.vim.attach();
                this.lineNotes = new LineNotes(control, this.notes, m => this.flash(m));
                this.lineNotes.show(this.shown);
                this.vim.onJump = (line, column) => {
                    if (this.shown && this.inEditor) {
                        this.onDidJumpEmitter.fire({ path: this.shown, line, column });
                    }
                };
                this.diff = new EditorDiff(control, {
                    git: this.git,
                    path: () => this.shown,
                    busy: () => !!this.code?.hasJobs,
                    inCode: () => this.inCode,
                    flash: m => this.flash(m),
                    changed: () => this.updateHeader()
                }, this.edEl, this.codeEl);
                control.onDidChangeCursorPosition(() => this.updateHeader());
                this.camera = new CodeCamera(control, this.edEl);
                let had = false;
                this.code = new AiEditor(control, this.vim, this.aiJobs, this.camera, {
                    path: () => this.shown,
                    flash: m => this.flash(m),
                    jUp: jMovesUp,
                    toTree: () => this.setInEditor(false, true),
                    changed: () => {
                        /* the diff steps aside while the file has ⌘I jobs (they have their own look) */
                        if (!!this.code?.hasJobs !== had) {
                            had = !!this.code?.hasJobs;
                            this.diff?.render();
                        }
                        this.updateHeader();
                    }
                }, this.edEl);
                control.onDidFocusEditorText(() => {
                    if (this._open && !this.inEditor && this.shown && !this.items[this.idx]?.isDir) {
                        this.setInEditor(true, false);
                    }
                });
                return editor;
            });
        }
        return this.creating;
    }

    // ------------------------------------------------------------------ in and out of the code

    protected railToast = 0;
    protected setInEditor(on: boolean, moveFocus: boolean): void {
        if (on && !this.shown) {
            if (this.ghost && this.items[this.idx]?.path === this.ghost) {
                this.flash('Removed file · nothing to edit');
            } else if (this.el.classList.contains('noted')) {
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
        /* the tree squeezes into a rail and the editor widens, gliding together; lines and band come back after */
        if (!calm()) {
            this.el.classList.add('sliding');
            window.clearTimeout(this.slideTimer);
            this.slideTimer = window.setTimeout(() => this.el.classList.remove('sliding'), T.rail * 0.6);
        }
        if (on) {
            this.flash('Editor mode on');
            this.railToast = performance.now();
        } else if (performance.now() - this.railToast < 1800) {
            this.flash('Editor mode off');
        }
        this.place(true);
        this.updateHeader();
        this.diff?.placeRev();
        if (moveFocus) {
            if (on) {
                this.editor?.focus();
            } else {
                (document.activeElement as HTMLElement | null)?.blur();
                (this.el.closest('.sutide-map') as HTMLElement | null)?.focus({ preventScroll: true });
            }
        }
    }
    protected slideTimer = 0;

    /** Going into the code after scrolling the File View: a cursor that is off screen comes to the row nearest the middle, so the view doesn't move. */
    protected cursorOnScreen(): void {
        const control = this.editor?.getControl();
        const model = control?.getModel();
        const pos = control?.getPosition();
        if (!control || !model || !pos) {
            return;
        }
        const top = control.getScrollTop();
        const height = control.getLayoutInfo().height;
        const lh = control.getOption(66 /* lineHeight */) as unknown as number || 20;
        const y = control.getTopForLineNumber(pos.lineNumber);
        if (y >= top && y + lh <= top + height) {
            return;
        }
        const mid = top + height / 2;
        const lines = control.getVisibleRanges().flatMap(r => Array.from({ length: r.endLineNumber - r.startLineNumber + 1 }, (_, i) => r.startLineNumber + i));
        const line = lines.find(n => control.getTopForLineNumber(n) + lh > mid) ?? lines[lines.length - 1];
        if (!line) {
            return;
        }
        control.setPosition({ lineNumber: line, column: model.getLineFirstNonWhitespaceColumn(line) || 1 });
    }

    /** l on a folder of the tree: into it in the Folder View. */
    protected enterFolder(): void {
        const it = this.items[this.idx];
        if (it?.isDir) {
            this.close(true, it.path);
        }
    }

    // ------------------------------------------------------------------ drawing

    protected get Hc(): number {
        return Math.round(this.el.clientHeight / 2);
    }

    protected fy(i: number): number {
        return i * (IH + GAP);
    }

    protected renderHead(): void {
        const name = this.dir ? this.dir.slice(this.dir.lastIndexOf('/') + 1) : this.model.root?.name ?? '';
        const c = this.model.counts(this.dir);
        const meta = c ? [c.folders ? `${c.folders} ${c.folders === 1 ? 'folder' : 'folders'}` : '', c.files ? `${c.files} ${c.files === 1 ? 'file' : 'files'}` : '']
            .filter(Boolean).join(' · ') : '';
        const n = this.model.children(this.dir)?.length ?? 0;
        this.headEl.dataset.path = this.dir;
        this.headEl.title = this.dir || name;
        this.headEl.className = 'ft-head' + gitClass(this.git, this.dir);
        this.headEl.innerHTML = `${folderIcon}<span class="t"><b>${esc(name)}</b><small>${esc(meta)}</small></span>${diffHTML(this.git, this.dir, false) || (n ? `<span class="badge">${n}</span>` : '')}${markHTML(this.markers, this.dir)}`;
    }

    /** Lays out the right side, the band and the line, and slides the tree so the focused item is on the center line. */
    protected place(now: boolean): void {
        const W = this.el.clientWidth, rail = this.el.classList.contains('rail');
        const x0 = rail ? RAIL_EDITOR : Math.min(TREE_LEFT + TW + EDGE, Math.max(TREE_LEFT + RAIL + 20, W - 500));
        const x1 = TREE_LEFT + (rail ? RAIL : FX + NW);
        const st = this.el.style;
        st.setProperty('--x0', x0 + 'px');
        st.setProperty('--x1', x1 + 'px');
        st.setProperty('--hc', this.Hc + 'px');
        this.ky = this.Hc - (this.fy(this.idx) + IH / 2);
        this.slideTo(now || calm());
        this.renderRows(true);
    }

    /** The rows near the screen (all of them for normal folders), the spine and the ticks. */
    protected renderRows(force: boolean): void {
        const Ht = this.el.clientHeight || 800, n = this.items.length, step = IH + GAP;
        const lo = Math.min(this.sl.x, this.ky), hi = Math.max(this.sl.x, this.ky);
        let a = Math.max(0, Math.floor((-Ht - hi) / step)), b = Math.min(n - 1, Math.ceil((2 * Ht - lo) / step));
        if (n <= 400) {
            a = 0; b = n - 1;
        }
        if (!force && a >= this.win.a && b <= this.win.b) {
            return;
        }
        if (n > 400) {
            a = Math.max(0, a - 20); b = Math.min(n - 1, b + 20);
        }
        this.win = { a, b };
        const html: string[] = [];
        for (let i = a; i <= b; i++) {
            const f = this.items[i], dirty = this.refs.get(f.path)?.object.dirty;
            const cls = `ft-item${f.isDir ? ' fold' : ''}${i === this.idx ? ' focus' : ''}${i === this.idx && this.inEditor ? ' open' : ''}${dirty ? ' dirty' : ''}${f.ignored ? ' ignored' : ''}${this.notes.has(f.path) ? ' has-note' : ''}${markClass(this.markers, f.path)}${aiClass(this.jobs, f.path)}${gitClass(this.git, f.path)}`;
            html.push(`<button class="${cls}" type="button" tabindex="-1" role="option" data-i="${i}" data-path="${esc(f.path)}" title="${esc(f.name)}" style="top:${this.fy(i)}px">`
                + `${f.isDir ? folderIcon : fileIcon}<span class="nm">${esc(f.name)}</span><span class="dot" title="Modified"></span>`
                + `${diffHTML(this.git, f.path, !f.isDir) || (f.isDir ? '' : `<small class="kind">${esc(kindOf(f.name))}</small>`)}${markHTML(this.markers, f.path)}${aiHTML(this.jobs, f.path)}</button>`);
        }
        const rowsEl = this.itemsEl.querySelector('.ft-rows')!;
        rowsEl.innerHTML = html.join('');
        this.rows = [...rowsEl.querySelectorAll<HTMLElement>('.ft-item')].map(b => ({ b, y: this.fy(+b.dataset.i!) + IH / 2, o: '' }));
        /* spine from under the header to the last item, a 24 px tick into each item */
        const hb = -GAP - 4, yn = this.fy(n - 1) + IH / 2, r = 8;
        const ticks: string[] = [];
        for (let i = a; i <= Math.min(b, n - 2); i++) {
            ticks.push(`M${SPX} ${this.fy(i) + IH / 2}H${FX}`);
        }
        this.spineSvg.setAttribute('height', String(Math.max(1, yn + 4)));
        this.spine.setAttribute('d', n ? `M${SPX} ${hb}V${yn - r}Q${SPX} ${yn} ${SPX + r} ${yn}H${FX}${ticks.join('')}` : '');
        this.paint();
    }

    protected slideTo(now: boolean): void {
        const sl = this.sl;
        if (now) {
            cancelAnimationFrame(sl.raf);
            sl.raf = 0; sl.x = this.ky; sl.v = 0;
            this.paint();
            return;
        }
        if (sl.raf) {
            return;
        }
        sl.last = performance.now();
        const step = (t: number) => {
            const dt = Math.min(0.034, (t - sl.last) / 1000), w = T.spring;
            sl.last = t;
            sl.v += (-2 * w * sl.v - w * w * (sl.x - this.ky)) * dt;
            sl.x += sl.v * dt;
            if (Math.abs(sl.x - this.ky) < 0.3 && Math.abs(sl.v) < 4) {
                sl.x = this.ky; sl.v = 0; sl.raf = 0;
            } else {
                sl.raf = requestAnimationFrame(step);
            }
            this.renderRows(false);
            this.paint();
        };
        sl.raf = requestAnimationFrame(step);
    }

    /** Moves the tree to the slide; the header sticks at the top and the items pass under it; distance fade. */
    protected paint(): void {
        /* header to first file: 21 px, 14 px when squeezed */
        const y = this.sl.x, hy = Math.max(0, y - (this.el.classList.contains('rail') ? 14 : 21) - HH);
        this.itemsEl.style.transform = `translateY(${y}px)`;
        this.headEl.style.transform = `translateY(${hy}px)`;
        /* the items pass under the header: clip them (not the tree, which holds the header) */
        this.itemsEl.style.clipPath = `inset(${hy + HH + 4 - y}px -2000px -100000px -60px)`;
        const mid = this.Hc - y;
        for (const r of this.rows) {
            const on = +r.b.dataset.i! === this.idx;
            r.b.classList.toggle('focus', on);
            r.b.classList.toggle('open', on && this.inEditor);
            const o = on ? '1' : Math.max(0.38, 1 - Math.max(0, Math.abs(r.y - mid) - 62) / 360).toFixed(2);
            if (o !== r.o) {
                r.o = o;
                r.b.style.opacity = o;
            }
        }
    }

    protected updateHeader(): void {
        this.vimModeKey ??= this.contextKeys.createKey<string>('sutideVimMode', '');
        this.vimModeKey.set(this._open && this.inEditor && this.vim ? this.vim.mode : '');
        const f = this.shownEntry() ?? this.items[this.idx];
        if (!f || f.isDir) {
            return;
        }
        this.nameEl.textContent = f.name;
        this.nameEl.title = f.path;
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
        const dv = this.diffCtl(f);
        if (dv) {
            meta.push(dv);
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
    }

    /**
     * The diff switch, left of the file's kind (only when the file has changes): the numbers, "Show diff" and
     * a small switch; when on, Inline / Split beside it. Its key sits right of it, muted like the key hints.
     */
    protected diffCtl(f: MapEntry): string {
        const d = this.diff;
        const ghost = !!this.ghost && f.path === this.ghost;
        const add = ghost ? 0 : this.shown === f.path ? d?.add ?? 0 : 0;
        const del = ghost ? this.ghostLines?.length ?? 0 : this.shown === f.path ? d?.del ?? 0 : 0;
        if (!add && !del) {
            return '';
        }
        const on = EditorDiff.on, room = d?.room ?? true, split = EditorDiff.split;
        const seg = on && !ghost ? `<span class="dvseg" role="group" aria-label="Diff layout"><button type="button" tabindex="-1" data-dv="inline" class="${split && room ? '' : 'on'}">Inline</button>`
            + `<button type="button" tabindex="-1" data-dv="split" class="${split && room ? 'on' : split ? 'wait' : ''}"${split && !room ? ' title="Not enough room here, so it shows inline. Split comes back when the editor is wider."' : ''}>Split</button></span>` : '';
        return `<span class="dvbox${room ? '' : ' narrow'}">${seg}<button type="button" tabindex="-1" class="dvt${on ? ' on' : ''}" data-dv="toggle" aria-pressed="${on}" title="Changes since the last commit">`
            + `<span class="diff">${add ? `<b>+${add}</b>` : ''}${del ? `<s>−${del}</s>` : ''}</span><span class="dvl">Show diff</span><i class="sw"></i></button><span class="dvk">${DIFF_KEY}</span></span>`;
    }

    protected onItemClick(e: MouseEvent): void {
        const b = (e.target as HTMLElement).closest('.ft-item') as HTMLElement | null;
        if (!b) {
            return;
        }
        const i = +b.dataset.i!;
        if (i === this.idx) {
            this.key('l');
            return;
        }
        this.select(i, this.inEditor && !this.items[i].isDir);
        if (!this.inEditor) {
            (this.el.closest('.sutide-map') as HTMLElement | null)?.focus({ preventScroll: true });
        }
    }

    flash(msg: string): void {
        this.flasher(msg);
    }

    /** The focused item's centre, relative to the leaf (for the dives). */
    focusPoint(): { x: number; y: number } {
        const box = this.el.getBoundingClientRect();
        const r = this.itemsEl.querySelector('.ft-item.focus')?.getBoundingClientRect();
        return r ? { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top } : { x: box.width / 2, y: box.height / 2 };
    }

    // ------------------------------------------------------------------ motion

    /** The folder (into the header) and its items glide from the Folder View; the editor and lines fade in after the first third. */
    protected animateIn(from?: Rects): void {
        if (calm() || !from) {
            return;
        }
        const opt = { duration: T.glide, easing: SLOW };
        const late = [{ opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: 1 }];
        const fl = (el: HTMLElement, a: DOMRect | undefined) => {
            const r = el.getBoundingClientRect();
            if (a && r.width) {
                el.animate([{ transformOrigin: '50% 50%', transform: `translate(${a.left + a.width / 2 - r.left - r.width / 2}px,${a.top + a.height / 2 - r.top - r.height / 2}px) scale(${a.width / r.width},${a.height / r.height})` },
                    { transformOrigin: '50% 50%', transform: 'none' }], opt);
                return true;
            }
            return false;
        };
        /* the header has its own translate: glide its inner content instead */
        const head = from.get(this.dir);
        if (head) {
            const r = this.headEl.getBoundingClientRect();
            this.headEl.animate([{ translate: `${head.left - r.left}px ${head.top - r.top}px`, scale: `${head.width / r.width} ${head.height / r.height}`, transformOrigin: '0 0' },
                { translate: '0 0', scale: '1 1', transformOrigin: '0 0' }], opt);
        }
        this.rows.forEach(({ b }) => {
            if (!fl(b, from.get(b.dataset.path!))) {
                b.animate(late, opt);
            }
        });
        [this.edEl, this.lgoEl, this.el.querySelector('.ft-hot')!, this.el.querySelector('.ft-lens')!, this.spineSvg].forEach(el => el.animate(late, opt));
    }
}
