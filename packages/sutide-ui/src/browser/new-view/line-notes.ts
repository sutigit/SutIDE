// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Notes on lines of code. Each note is a Monaco decoration, so it follows its
// line as code above it is added or deleted (typing, dd, p, undo, an accepted
// ⌘I change). Where the notes are is written back when the file is saved, so
// the notes file always matches the code on disk.

import * as monaco from '@theia/monaco-editor-core';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { NotesStore } from './notes-store.js';
import { NoteBox } from './note-box.js';

const TAG_MAX = 48;

interface Marks {
    model: monaco.editor.ITextModel;
    /** decoration id → note */
    ids: Map<string, string>;
}

export class LineNotes implements Disposable {

    protected marks = new Map<string, Marks>();
    protected path: string | undefined;
    protected box: NoteBox;
    protected zoneId: string | undefined;
    protected zoneLine = 0;
    /** the open box has been on screen: until then the code is still gliding to its line */
    protected seen = false;
    /** our own writes don't repaint the notes from the file */
    protected writing = false;
    protected readonly toDispose = new DisposableCollection();

    constructor(protected readonly control: monaco.editor.ICodeEditor, protected readonly store: NotesStore,
        protected readonly flash: (m: string) => void) {
        const host = document.createElement('div');
        host.className = 'sn-zonehost';
        this.box = new NoteBox(host);
        const widget: monaco.editor.IOverlayWidget = { getId: () => 'sutide.lineNote', getDomNode: () => host, getPosition: () => null };
        control.addOverlayWidget(widget);
        this.toDispose.push(Disposable.create(() => control.removeOverlayWidget(widget)));
        this.toDispose.push(store.onDidChange(p => !this.writing && (p === '' || p === this.path) && this.paint(true)));
        this.toDispose.push(control.onDidScrollChange(() => this.place()));
        this.toDispose.push(control.onDidLayoutChange(() => this.place()));
    }

    get isOpen(): boolean {
        return this.box.isOpen;
    }

    /** The file now in the editor. */
    show(path: string | undefined): void {
        this.box.close();
        this.path = path;
        this.paint(false);
    }

    /** Lays the notes on the code: once per file, again when its notes change from outside. */
    protected paint(reload: boolean): void {
        const model = this.control.getModel();
        if (!this.path || !model) {
            return;
        }
        let m = this.marks.get(this.path);
        if (m && m.model !== model) {
            this.marks.delete(this.path);
            m = undefined;
        }
        if (m && !reload) {
            return;
        }
        const notes = this.store.lines(this.path);
        if (m && reload && this.same(m, notes)) {
            return;
        }
        const old = m ? [...m.ids.keys()] : [];
        const entries = [...notes].filter(([l]) => l >= 1 && l <= model.getLineCount());
        const ids = model.deltaDecorations(old, entries.map(([l, t]) => this.decoration(model, l, t)));
        this.marks.set(this.path, { model, ids: new Map(ids.map((id, i) => [id, entries[i][1]])) });
    }

    protected same(m: Marks, notes: Map<number, string>): boolean {
        const now = this.current(m);
        return now.size === notes.size && [...notes].every(([l, t]) => now.get(l) === t);
    }

    protected decoration(model: monaco.editor.ITextModel, line: number, text: string): monaco.editor.IModelDeltaDecoration {
        const first = text.split('\n')[0];
        /* the whole line, so the tag sits at its end */
        return {
            range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)),
            options: {
                stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
                lineNumberClassName: 'sn-ln',
                linesDecorationsClassName: 'sn-gut',
                after: { content: `  ${first.length > TAG_MAX ? first.slice(0, TAG_MAX - 1) + '…' : first}  `, inlineClassName: 'sn-ltag', cursorStops: monaco.editor.InjectedTextCursorStops.None }
            }
        };
    }

    /** line → note, where the code has moved them to */
    protected current(m: Marks): Map<number, string> {
        const r = new Map<number, string>();
        for (const [id, t] of m.ids) {
            const range = m.model.getDecorationRange(id);
            if (range) {
                /* two notes landing on one line (a deleted block): keep both */
                const l = range.startLineNumber;
                r.set(l, r.has(l) ? `${r.get(l)}\n\n${t}` : t);
            }
        }
        return r;
    }

    /** After a save: where the notes are now is written to the notes file. */
    async saved(path: string): Promise<void> {
        const m = this.marks.get(path);
        if (!m) {
            return;
        }
        const now = this.current(m), was = this.store.lines(path);
        if (now.size !== was.size || [...now].some(([l, t]) => was.get(l) !== t)) {
            this.writing = true;
            try {
                await this.store.moveLines(path, now);
            } finally {
                this.writing = false;
            }
        }
    }

    /** ⌘N in the code: opens the note of the cursor line, under that line, pushing the code apart. */
    toggle(): void {
        if (this.box.isOpen) {
            this.box.close();
            return;
        }
        const pos = this.control.getPosition(), path = this.path, model = this.control.getModel();
        if (!pos || !path || !model) {
            return;
        }
        const line = pos.lineNumber;
        const m = this.marks.get(path);
        const was = m ? this.current(m).get(line) ?? '' : '';
        this.zoneLine = line;
        this.seen = false;
        this.box.open({
            what: `Line ${line}`,
            text: was,
            done: text => this.closed(path, line, was, text),
            resized: h => this.resize(h)
        });
        this.control.changeViewZones(acc => {
            this.zoneId = acc.addZone({ afterLineNumber: line, heightInPx: this.box.height + 14, domNode: document.createElement('div'), onDomNodeTop: () => this.place() });
        });
        this.place();
        this.control.revealLineInCenterIfOutsideViewport(line);
    }

    protected resize(h: number): void {
        const id = this.zoneId;
        if (!id) {
            return;
        }
        this.control.changeViewZones(acc => {
            acc.removeZone(id);
            this.zoneId = acc.addZone({ afterLineNumber: this.zoneLine, heightInPx: h + 14, domNode: document.createElement('div'), onDomNodeTop: () => this.place() });
        });
    }

    /** where the open box belongs in the editor, as it is scrolled now */
    protected top(): number {
        return this.control.getTopForLineNumber(this.zoneLine + 1) - this.control.getScrollTop() - this.box.height - 7;
    }

    protected onScreen(top: number): boolean {
        return top + this.box.height > 0 && top < this.control.getLayoutInfo().height;
    }

    protected place(): void {
        if (!this.box.isOpen) {
            return;
        }
        const info = this.control.getLayoutInfo();
        const top = this.top(), onScreen = this.onScreen(top);
        if (onScreen && !this.seen) {
            /* a jump's glide first sets the end position, then starts from the old one: only what is still there a frame later counts */
            requestAnimationFrame(() => this.seen ||= this.box.isOpen && this.onScreen(this.top()));
        }
        /* a hidden box can't take the keys, and they would land in the code: before it is first seen it is only see-through, and waits inside the editor */
        const waiting = !this.seen && !onScreen, style = this.box.el.style;
        style.visibility = onScreen || waiting ? '' : 'hidden';
        style.opacity = waiting ? '0' : '';
        style.pointerEvents = waiting ? 'none' : '';
        this.box.moveTo(info.contentLeft, waiting ? Math.max(0, Math.min(top, info.height - this.box.height)) : top, Math.max(240, Math.min(560, info.width - info.contentLeft - info.verticalScrollbarWidth - 24)));
    }

    protected async closed(path: string, line: number, was: string, text: string): Promise<void> {
        const id = this.zoneId;
        this.zoneId = undefined;
        if (id) {
            this.control.changeViewZones(acc => acc.removeZone(id));
        }
        this.control.focus();
        text = text.trim();
        if (text === was.trim()) {
            return;
        }
        /* the notes file gets this note at the line it is on now, the others where they are on disk */
        const m = this.marks.get(path);
        if (m) {
            for (const [dId] of m.ids) {
                if (m.model.getDecorationRange(dId)?.startLineNumber === line) {
                    m.ids.delete(dId);
                    m.model.deltaDecorations([dId], []);
                }
            }
            if (text) {
                const [nid] = m.model.deltaDecorations([], [this.decoration(m.model, line, text)]);
                m.ids.set(nid, text);
            }
        }
        this.writing = true;
        try {
            await this.store.setLine(path, line, text);
        } finally {
            this.writing = false;
        }
        this.flash(!text ? 'Note deleted' : was ? 'Note saved' : 'Note added');
    }

    /** a file's model was let go: its marks go with it */
    forget(path: string): void {
        this.marks.delete(path);
    }

    dispose(): void {
        this.box.close();
        this.toDispose.dispose();
    }
}
