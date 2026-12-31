// *****************************************************************************
// The diff in the editor (rock 11): the open file, unsaved edits included,
// against the last commit (git HEAD). One editor that stays editable:
//
//   Inline  added lines tinted green with a bar in the gutter; removed lines sit
//           above them, tinted red, gray, without line numbers (they're not in the
//           file); an edited line's changed characters a little stronger
//   Split   the last commit on the left (read only, its own line numbers), the
//           file on the right (the editor itself); rows line up, gaps are hatched.
//           It needs an editor at least 900 px wide, otherwise it shows inline
//   Map     a tick per block of changes on the editor's right edge; click to go there
//   Revert  "⌘⇧R revert" on the block the cursor is in (or under the mouse): that
//           block goes back to the last commit as one undo step; line notes follow
//
// One setting for every file (it stays on while you move between changed files).
// Hidden while a ⌘I prompt or proposal is open in the file (it has its own look).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as monaco from '@theia/monaco-editor-core';
import { linesDiffComputers } from '@theia/monaco-editor-core/esm/vs/editor/common/diff/linesDiffComputers.js';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { isOSX } from '@theia/core/lib/common/os';
import { GitState } from './git-state.js';

type Control = monaco.editor.ICodeEditor;

/** split needs this much room; narrower it shows inline until there is room again */
export const SPLIT_MIN = 900;
/** typing settles this long before the diff is worked out again */
const SETTLE = 150;

/** one block of changes: lines of the last commit (`o`, 1-based, end exclusive) and of the file (`m`) */
export interface Hunk {
    o0: number; o1: number;
    m0: number; m1: number;
    /** changed characters: [line, from column, to column] in the last commit's lines and in the file's */
    wo: [number, number, number][];
    wm: [number, number, number][];
}

export interface EditorDiffHost {
    git: GitState;
    /** the file in the editor (from the project folder), if any */
    path(): string | undefined;
    /** a ⌘I prompt or proposal is open: no diff on screen */
    busy(): boolean;
    /** whether the cursor counts (you're in the code) */
    inCode(): boolean;
    flash(msg: string): void;
    /** the numbers or the on/off state changed: draw the header again */
    changed(): void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
export const DIFF_KEY = isOSX ? '⌘⇧D' : 'Ctrl+Shift+D';
export const REVERT_KEY = isOSX ? '⌘⇧R' : 'Ctrl+Shift+R';

/** Splits text into lines the way the editor does. */
export function linesOf(text: string): string[] {
    return text.split(/\r\n|\r|\n/);
}

/** The blocks of changes between the last commit's lines and the file's. */
export function computeHunks(head: string[], now: string[]): Hunk[] {
    const res = linesDiffComputers.getDefault().computeDiff(head, now, { ignoreTrimWhitespace: false, maxComputationTimeMs: 400, computeMoves: false });
    return res.changes.map(c => {
        const h: Hunk = { o0: c.original.startLineNumber, o1: c.original.endLineNumberExclusive, m0: c.modified.startLineNumber, m1: c.modified.endLineNumberExclusive, wo: [], wm: [] };
        /* changed characters only for edited lines (removed and added lines side by side), not for whole new lines */
        if (h.o1 > h.o0 && h.m1 > h.m0) {
            for (const ic of c.innerChanges ?? []) {
                const a = ic.originalRange, b = ic.modifiedRange;
                if (a.startLineNumber === a.endLineNumber && a.endColumn > a.startColumn && a.startLineNumber < h.o1) {
                    h.wo.push([a.startLineNumber, a.startColumn, a.endColumn]);
                }
                if (b.startLineNumber === b.endLineNumber && b.endColumn > b.startColumn && b.startLineNumber < h.m1) {
                    h.wm.push([b.startLineNumber, b.startColumn, b.endColumn]);
                }
            }
        }
        return h;
    });
}

export class EditorDiff implements Disposable {

    /** one setting for every file */
    static on = false;
    static split = false;

    protected readonly toDispose = new DisposableCollection();
    /** the last commit's lines of the file in the editor; undefined = not in git (or not read yet) */
    protected head: string[] | undefined;
    protected headOf: string | undefined;
    protected headFor = 0;
    hunks: Hunk[] = [];
    add = 0;
    del = 0;
    protected timer = 0;

    protected readonly deco: monaco.editor.IEditorDecorationsCollection;
    protected zones: string[] = [];
    /** zone id → the block it belongs to */
    protected zoneHunk = new Map<string, number>();
    protected zoneDom = new Map<number, HTMLElement>();
    protected left: monaco.editor.IStandaloneCodeEditor | undefined;
    protected leftEl: HTMLElement;
    protected leftDeco: monaco.editor.IEditorDecorationsCollection | undefined;
    protected leftZones: string[] = [];
    protected rightFill = new Map<number, HTMLElement>();
    protected rev: HTMLButtonElement;
    protected map: HTMLElement;
    protected hover = -1;
    protected shownSplit = false;
    protected syncing = false;

    constructor(protected readonly control: Control, protected readonly host: EditorDiffHost,
        /** the editor's card (header and code) */
        protected readonly card: HTMLElement, protected readonly codeEl: HTMLElement) {
        this.deco = control.createDecorationsCollection();
        this.rev = document.createElement('button');
        this.rev.type = 'button';
        this.rev.tabIndex = -1;
        this.rev.className = 'sd-rev';
        this.rev.title = 'Put this block back to how it was in the last commit';
        this.rev.innerHTML = `<kbd>${REVERT_KEY}</kbd> revert`;
        this.rev.addEventListener('mousedown', e => {
            e.preventDefault();
            e.stopPropagation();
            const i = +(this.rev.dataset.h ?? -1);
            if (i >= 0) {
                this.revert(i);
            }
        });
        this.map = document.createElement('div');
        this.map.className = 'sd-map';
        this.map.setAttribute('aria-hidden', 'true');
        this.map.addEventListener('mousedown', e => {
            const t = (e.target as HTMLElement).closest<HTMLElement>('i[data-y]');
            if (t) {
                e.preventDefault();
                e.stopPropagation();
                this.scrollToY(+t.dataset.y!);
            }
        });
        this.leftEl = document.createElement('div');
        this.leftEl.className = 'sd-left';
        card.append(this.rev, this.map, this.leftEl);
        this.toDispose.push(control.onDidChangeModelContent(() => this.soon()));
        this.toDispose.push(control.onDidChangeModel(() => this.fileChanged()));
        this.toDispose.push(control.onDidChangeCursorPosition(() => this.placeRev()));
        this.toDispose.push(control.onDidScrollChange(e => {
            this.placeRev();
            if (this.left && this.shownSplit && !this.syncing) {
                this.syncing = true;
                this.left.setScrollTop(e.scrollTop);
                this.left.setScrollLeft(e.scrollLeft);
                this.syncing = false;
            }
        }));
        this.toDispose.push(control.onDidContentSizeChange(() => this.paintMap()));
        this.toDispose.push(control.onDidLayoutChange(() => {
            if (this.on && this.wantSplit !== this.shownSplit) {
                this.render();
            } else {
                this.placeRev();
                this.paintMap();
            }
            this.host.changed();
        }));
        this.toDispose.push(control.onMouseMove(e => this.hoverAt(e.target)));
        this.toDispose.push(control.onMouseLeave(() => this.hoverAt(undefined)));
        this.toDispose.push(host.git.onDidChange(() => this.fileChanged()));
        this.toDispose.push(Disposable.create(() => {
            this.clear();
            this.left?.getModel()?.dispose();
            this.left?.dispose();
            this.rev.remove();
            this.map.remove();
            this.leftEl.remove();
        }));
    }

    get on(): boolean {
        return EditorDiff.on;
    }

    /** whether the file differs from the last commit */
    get has(): boolean {
        return this.add + this.del > 0;
    }

    /** there is room for split */
    get room(): boolean {
        return this.card.clientWidth >= SPLIT_MIN;
    }

    protected get wantSplit(): boolean {
        return EditorDiff.split && this.room;
    }

    // ------------------------------------------------------------------ data

    /** Another file in the editor (or git moved on): read its last commit's text again. */
    fileChanged(): void {
        const path = this.host.path();
        const token = ++this.headFor;
        if (!path) {
            this.head = undefined;
            this.headOf = undefined;
            this.compute();
            return;
        }
        if (path !== this.headOf) {
            /* nothing from the last file stays on screen while the new one's is read */
            this.head = undefined;
            this.headOf = path;
            this.hunks = [];
            this.add = this.del = 0;
            this.clear();
            this.host.changed();
        }
        this.host.git.head(path).then(h => {
            if (token !== this.headFor || path !== this.host.path()) {
                return;
            }
            this.head = 'text' in h ? linesOf(h.text) : this.host.git.repo && 'missing' in h ? [] : undefined;
            /* a new file (or one git doesn't know yet) counts as all added; outside git there is no diff */
            if (this.head && !this.head.length && !this.host.git.repo) {
                this.head = undefined;
            }
            this.compute();
        });
    }

    protected soon(): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.compute(), SETTLE);
    }

    /** Works out the blocks of changes and puts them on screen. */
    compute(): void {
        window.clearTimeout(this.timer);
        const model = this.control.getModel();
        const was = `${this.add}/${this.del}`;
        if (!model || !this.head) {
            this.hunks = [];
        } else {
            const now = model.getLinesContent();
            /* a new file: everything is added (an empty file has one empty line) */
            this.hunks = this.head.length ? computeHunks(this.head, now)
                : now.length === 1 && !now[0] ? [] : [{ o0: 1, o1: 1, m0: 1, m1: now.length + 1, wo: [], wm: [] }];
        }
        this.add = this.hunks.reduce((n, h) => n + h.m1 - h.m0, 0);
        this.del = this.hunks.reduce((n, h) => n + h.o1 - h.o0, 0);
        this.render();
        if (`${this.add}/${this.del}` !== was) {
            this.host.changed();
        }
    }

    // ------------------------------------------------------------------ on / off

    toggle(): void {
        if (!this.has) {
            this.host.flash('No changes in this file');
            return;
        }
        EditorDiff.on = !EditorDiff.on;
        this.render();
        this.host.changed();
        if (EditorDiff.on) {
            this.revealFirst();
        }
    }

    setSplit(split: boolean): void {
        if (EditorDiff.split === split) {
            return;
        }
        /* switching layout keeps your place */
        const top = this.control.getVisibleRanges()[0]?.startLineNumber;
        EditorDiff.split = split;
        this.render();
        if (top) {
            this.control.revealLineNearTop(top, monaco.editor.ScrollType.Immediate);
        }
        this.host.changed();
    }

    /** Turning it on takes you to the first change when it's off screen. */
    protected revealFirst(): void {
        const h = this.hunks[0];
        if (!h) {
            return;
        }
        const y = this.rowTop(0), top = this.control.getScrollTop(), ht = this.control.getLayoutInfo().height;
        if (y < top || y > top + ht - 40) {
            this.scrollToY(y);
        }
    }

    protected scrollToY(y: number): void {
        const ht = this.control.getLayoutInfo().height;
        this.control.setScrollTop(Math.max(0, y - ht / 3), calm() ? monaco.editor.ScrollType.Immediate : monaco.editor.ScrollType.Smooth);
    }

    // ------------------------------------------------------------------ drawing

    protected clear(): void {
        this.deco.clear();
        this.control.changeViewZones(acc => this.zones.forEach(z => acc.removeZone(z)));
        this.zones = [];
        this.zoneHunk.clear();
        this.zoneDom.clear();
        this.rightFill.clear();
        if (this.left) {
            this.left.changeViewZones(acc => this.leftZones.forEach(z => acc.removeZone(z)));
            this.leftZones = [];
            this.leftDeco?.clear();
        }
        this.setSplitLayout(false);
        this.rev.classList.remove('on');
        this.map.innerHTML = '';
    }

    /** Puts the diff on screen as the setting says (or takes it away). */
    render(): void {
        this.clear();
        if (!EditorDiff.on || !this.hunks.length || this.host.busy()) {
            return;
        }
        if (this.wantSplit) {
            this.renderSplit();
        } else {
            this.renderInline();
        }
        this.placeRev();
        this.paintMap();
    }

    protected get lineHeight(): number {
        return this.control.getOption(monaco.editor.EditorOption.lineHeight);
    }

    /** The removed lines of a block, as rows (with their changed characters). */
    protected delRows(h: Hunk, numbers: boolean): string {
        const rows: string[] = [];
        for (let l = h.o0; l < h.o1; l++) {
            const t = this.head![l - 1] ?? '';
            const w = h.wo.filter(x => x[0] === l).sort((a, b) => a[1] - b[1]);
            let html = '', at = 0;
            for (const [, a, b] of w) {
                html += esc(t.slice(at, a - 1)) + `<span class="sd-w">${esc(t.slice(a - 1, b - 1))}</span>`;
                at = b - 1;
            }
            html += esc(t.slice(at));
            rows.push(`<div class="sd-row">${numbers ? `<span class="sd-no">${l}</span>` : ''}${html || ' '}</div>`);
        }
        return rows.join('');
    }

    protected addDecorations(): monaco.editor.IModelDeltaDecoration[] {
        const d: monaco.editor.IModelDeltaDecoration[] = [];
        this.hunks.forEach(h => {
            if (h.m1 > h.m0) {
                d.push({ range: new monaco.Range(h.m0, 1, h.m1 - 1, 1), options: { isWholeLine: true, className: 'sd-add', linesDecorationsClassName: 'sd-add-bar' } });
            }
            for (const [l, a, b] of h.wm) {
                d.push({ range: new monaco.Range(l, a, l, b), options: { inlineClassName: 'sd-addw' } });
            }
        });
        return d;
    }

    protected renderInline(): void {
        const lh = this.lineHeight;
        this.deco.set(this.addDecorations());
        this.control.changeViewZones(acc => {
            this.hunks.forEach((h, i) => {
                if (h.o1 <= h.o0) {
                    return;
                }
                const dom = document.createElement('div');
                dom.className = 'sd-zone sd-del';
                dom.innerHTML = this.delRows(h, false);
                const margin = document.createElement('div');
                margin.className = 'sd-zone-margin sd-del';
                /* the red bar sits where the green one does (the line decorations column) */
                margin.style.setProperty('--bar', `${this.control.getLayoutInfo().decorationsLeft + 4}px`);
                const id = acc.addZone({ afterLineNumber: h.m0 - 1, heightInPx: (h.o1 - h.o0) * lh, domNode: dom, marginDomNode: margin, suppressMouseDown: false });
                this.zones.push(id);
                this.zoneHunk.set(id, i);
                this.zoneDom.set(i, dom);
            });
        });
    }

    protected setSplitLayout(on: boolean): void {
        this.shownSplit = on;
        this.card.classList.toggle('sd-split', on);
    }

    protected ensureLeft(): monaco.editor.IStandaloneCodeEditor {
        if (!this.left) {
            const o = this.control.getRawOptions();
            this.left = monaco.editor.create(this.leftEl, {
                readOnly: true, domReadOnly: true, lineNumbers: 'on', lineNumbersMinChars: o.lineNumbersMinChars, lineDecorationsWidth: o.lineDecorationsWidth,
                glyphMargin: false, folding: false, minimap: { enabled: false }, overviewRulerLanes: 0, hideCursorInOverviewRuler: true,
                renderLineHighlight: 'none', scrollBeyondLastLine: o.scrollBeyondLastLine, automaticLayout: true, fontSize: o.fontSize, lineHeight: o.lineHeight,
                fontFamily: o.fontFamily, padding: o.padding, wordWrap: 'off', stickyScroll: { enabled: false }, contextmenu: false, matchBrackets: 'never',
                occurrencesHighlight: 'off', selectionHighlight: false, guides: { indentation: false }, links: false,
                scrollbar: { vertical: 'hidden', horizontal: 'hidden', useShadows: false, handleMouseWheel: true }
            });
            this.leftDeco = this.left.createDecorationsCollection();
            this.toDispose.push(this.left.onDidScrollChange(e => {
                if (this.shownSplit && !this.syncing) {
                    this.syncing = true;
                    this.control.setScrollTop(e.scrollTop);
                    this.control.setScrollLeft(e.scrollLeft);
                    this.syncing = false;
                }
            }));
        }
        return this.left;
    }

    protected renderSplit(): void {
        const left = this.ensureLeft(), lh = this.lineHeight;
        const text = this.head!.join('\n'), lang = this.control.getModel()?.getLanguageId() ?? 'plaintext';
        let m = left.getModel();
        if (!m || m.getValue() !== text || m.getLanguageId() !== lang) {
            m?.dispose();
            m = monaco.editor.createModel(text, lang);
            left.setModel(m);
        }
        this.setSplitLayout(true);
        this.deco.set(this.addDecorations());
        const ld: monaco.editor.IModelDeltaDecoration[] = [];
        this.hunks.forEach(h => {
            if (h.o1 > h.o0) {
                ld.push({ range: new monaco.Range(h.o0, 1, h.o1 - 1, 1), options: { isWholeLine: true, className: 'sd-del-line', linesDecorationsClassName: 'sd-del-bar' } });
            }
            for (const [l, a, b] of h.wo) {
                ld.push({ range: new monaco.Range(l, a, l, b), options: { inlineClassName: 'sd-delw' } });
            }
        });
        this.leftDeco!.set(ld);
        /* rows line up: the shorter side of a block gets a hatched gap */
        const fill = () => {
            const d = document.createElement('div');
            d.className = 'sd-fill';
            return d;
        };
        left.changeViewZones(acc => {
            this.hunks.forEach(h => {
                const extra = (h.m1 - h.m0) - (h.o1 - h.o0);
                if (extra > 0) {
                    this.leftZones.push(acc.addZone({ afterLineNumber: h.o1 - 1, heightInPx: extra * lh, domNode: fill() }));
                }
            });
        });
        this.control.changeViewZones(acc => {
            this.hunks.forEach((h, i) => {
                const extra = (h.o1 - h.o0) - (h.m1 - h.m0);
                if (extra > 0) {
                    const dom = fill();
                    const id = acc.addZone({ afterLineNumber: h.m1 - 1, heightInPx: extra * lh, domNode: dom });
                    this.zones.push(id);
                    this.zoneHunk.set(id, i);
                    this.rightFill.set(i, dom);
                }
            });
        });
        left.setScrollTop(this.control.getScrollTop());
        left.setScrollLeft(this.control.getScrollLeft());
    }

    // ------------------------------------------------------------------ revert

    /** The block the cursor is in: its lines, or a removal right above or below the cursor line. */
    hunkAtCursor(): number {
        const line = this.control.getPosition()?.lineNumber ?? -1;
        return this.hunks.findIndex(h => h.m1 > h.m0 ? line >= h.m0 && line < h.m1 : h.m0 === line || h.m0 === line + 1);
    }

    /** ⌘⇧R in the code. */
    revertAtCursor(): void {
        if (!EditorDiff.on || this.host.busy()) {
            this.host.flash(`Turn the diff on first · ${DIFF_KEY}`);
            return;
        }
        const i = this.hunkAtCursor();
        if (i < 0) {
            this.host.flash('No change on this line');
            return;
        }
        this.revert(i);
    }

    /** One block back to the last commit, as one undo step; line notes follow like with any edit. */
    revert(i: number): void {
        const h = this.hunks[i], model = this.control.getModel();
        if (!h || !model || !this.head) {
            return;
        }
        const old = this.head.slice(h.o0 - 1, h.o1 - 1), n = model.getLineCount();
        let range: monaco.Range, text: string;
        if (h.m1 > h.m0) {
            if (old.length) {
                range = new monaco.Range(h.m0, 1, h.m1 - 1, model.getLineMaxColumn(h.m1 - 1));
                text = old.join('\n');
            } else if (h.m1 <= n) {
                range = new monaco.Range(h.m0, 1, h.m1, 1);
                text = '';
            } else if (h.m0 > 1) {
                range = new monaco.Range(h.m0 - 1, model.getLineMaxColumn(h.m0 - 1), n, model.getLineMaxColumn(n));
                text = '';
            } else {
                range = new monaco.Range(1, 1, n, model.getLineMaxColumn(n));
                text = '';
            }
        } else if (h.m0 <= n) {
            range = new monaco.Range(h.m0, 1, h.m0, 1);
            text = old.join('\n') + '\n';
        } else {
            range = new monaco.Range(n, model.getLineMaxColumn(n), n, model.getLineMaxColumn(n));
            text = '\n' + old.join('\n');
        }
        this.control.pushUndoStop();
        this.control.executeEdits('sutide.revert', [{ range, text, forceMoveMarkers: true }]);
        this.control.pushUndoStop();
        const line = Math.min(h.m0, model.getLineCount());
        this.control.setPosition({ lineNumber: line, column: 1 });
        this.host.flash('Change reverted · u to undo');
        this.compute();
    }

    // ------------------------------------------------------------------ the revert hint and the change map

    /** Where a block's first row is, in the editor's content (px from the top). */
    protected rowTop(i: number): number {
        const h = this.hunks[i], lh = this.lineHeight, n = this.control.getModel()?.getLineCount() ?? 1;
        const dels = h.o1 - h.o0, adds = h.m1 - h.m0;
        if (adds && (this.shownSplit || !dels)) {
            return this.control.getTopForLineNumber(h.m0);
        }
        /* the removed lines (inline), or the gap where they were (split), sit right above line m0 */
        return h.m0 <= n ? this.control.getTopForLineNumber(h.m0) - dels * lh : this.control.getTopForLineNumber(n) + lh;
    }

    protected hoverAt(t: monaco.editor.IMouseTarget | undefined): void {
        let i = -1;
        if (t && EditorDiff.on && this.hunks.length) {
            const zone = (t as unknown as { detail?: { viewZoneId?: string } }).detail?.viewZoneId;
            if (zone !== undefined && this.zoneHunk.has(zone)) {
                i = this.zoneHunk.get(zone)!;
            } else if (t.position) {
                const l = t.position.lineNumber;
                i = this.hunks.findIndex(h => l >= h.m0 && l < h.m1);
            }
        }
        if (i !== this.hover) {
            this.hover = i;
            this.placeRev();
        }
    }

    /** "⌘⇧R revert" at the right end of the block's first row: the block the cursor is in, or the one under the mouse. */
    placeRev(): void {
        const shown = EditorDiff.on && this.hunks.length && !this.host.busy();
        const i = !shown ? -1 : this.hover >= 0 ? this.hover : this.host.inCode() ? this.hunkAtCursor() : -1;
        if (i < 0 || !this.hunks[i]) {
            this.rev.classList.remove('on');
            return;
        }
        const top = this.rowTop(i) - this.control.getScrollTop(), ht = this.control.getLayoutInfo().height;
        if (top < -4 || top > ht - 10) {
            this.rev.classList.remove('on');
            return;
        }
        this.rev.dataset.h = String(i);
        this.rev.style.top = `${this.codeEl.offsetTop + top + 2}px`;
        this.rev.style.height = `${this.lineHeight - 4}px`;
        this.rev.classList.add('on');
    }

    /** A tick per block of changes on the right edge (green added, red removed, both half and half). */
    protected paintMap(): void {
        if (!EditorDiff.on || !this.hunks.length || this.host.busy()) {
            this.map.innerHTML = '';
            return;
        }
        const H = Math.max(1, this.control.getScrollHeight()), lh = this.lineHeight;
        this.map.style.top = `${this.codeEl.offsetTop}px`;
        this.map.innerHTML = this.hunks.map((h, i) => {
            const y = this.rowTop(i), rows = this.shownSplit ? Math.max(h.o1 - h.o0, h.m1 - h.m0) : (h.o1 - h.o0) + (h.m1 - h.m0);
            const k = h.o1 > h.o0 && h.m1 > h.m0 ? 'm' : h.m1 > h.m0 ? 'a' : 'd';
            return `<i class="${k}" data-y="${Math.round(y)}" style="top:${(y / H * 100).toFixed(2)}%;height:max(4px,${(rows * lh / H * 100).toFixed(2)}%)"></i>`;
        }).join('');
    }

    dispose(): void {
        this.toDispose.dispose();
    }
}
