// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The note box: one text box for a note on a node, a file or a line, in the node chat's look.
// ⌘N or Esc closes it and saves; closing it empty deletes the note.

import { isOSX } from '@theia/core/lib/common/os';

export interface NoteBoxOptions {
    /** what the note is on, shown in the box's head */
    what: string;
    text: string;
    /** called once, with the text as it is when the box closes */
    done: (text: string) => void;
    /** height changes (the line note pushes the code apart by this much) */
    resized?: (height: number) => void;
}

export class NoteBox {

    /** the open box, if any: ⌘N in it is caught by the key router, before the app's own keys take it */
    static current: NoteBox | undefined;

    /** ⌘N while a note box is open (typing in it): closes and saves it. */
    static key(e: KeyboardEvent): boolean {
        const mod = isOSX ? e.metaKey : e.ctrlKey;
        if (NoteBox.current && mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
            NoteBox.current.close();
            return true;
        }
        return false;
    }

    readonly el: HTMLElement;
    protected input: HTMLTextAreaElement;
    protected opts: NoteBoxOptions | undefined;

    constructor(parent: HTMLElement) {
        this.el = document.createElement('div');
        this.el.className = 'sn-box';
        /* the same shape as the node chat: a quiet label, one field, a hint line */
        this.el.innerHTML = '<div class="sn-head"><span class="sn-tag">Note</span><span class="sn-what"></span></div>'
            + '<div class="sn-field"><textarea class="sn-input" rows="4" spellcheck="false" placeholder="Write a note…"></textarea>'
            + '<div class="sn-foot"><span><kbd>⌘N</kbd> or <kbd>Esc</kbd> saves and closes</span><span>Empty deletes it</span></div></div>';
        parent.appendChild(this.el);
        this.input = this.el.querySelector('textarea')!;
        this.input.addEventListener('input', () => this.grow());
        this.input.addEventListener('keydown', e => {
            const mod = isOSX ? e.metaKey : e.ctrlKey;
            if (e.key === 'Escape' || (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n')) {
                e.preventDefault();
                e.stopPropagation();
                this.close();
            } else {
                /* keys typed in the note stay in the note */
                e.stopPropagation();
            }
        });
        this.input.addEventListener('blur', () => setTimeout(() => this.opts && !this.el.contains(document.activeElement) && this.close(), 0));
        this.el.addEventListener('mousedown', e => e.stopPropagation());
    }

    get isOpen(): boolean {
        return !!this.opts;
    }

    open(opts: NoteBoxOptions): void {
        this.opts = opts;
        NoteBox.current = this;
        (this.el.querySelector('.sn-what') as HTMLElement).textContent = opts.what;
        this.input.value = opts.text;
        this.el.classList.add('open');
        this.grow();
        requestAnimationFrame(() => {
            this.input.focus();
            this.input.setSelectionRange(this.input.value.length, this.input.value.length);
        });
    }

    /** Saves and closes. */
    close(): void {
        const o = this.opts;
        if (!o) {
            return;
        }
        this.opts = undefined;
        if (NoteBox.current === this) {
            NoteBox.current = undefined;
        }
        this.el.classList.remove('open');
        this.anchor = undefined;
        if (document.activeElement === this.input) {
            this.input.blur();
        }
        o.done(this.input.value);
    }

    /** the node the box sits by (placeBy): as the note grows the box stays clear of it */
    protected anchor: DOMRect | undefined;

    /** Puts the box at a spot inside its parent, in px. */
    moveTo(left: number, top: number, width?: number): void {
        this.el.style.left = `${left}px`;
        this.el.style.top = `${top}px`;
        if (width !== undefined) {
            this.el.style.width = `${width}px`;
        }
    }

    /**
     * Above the anchor (below it when there is no room), always fully inside the parent.
     */
    placeBy(anchor: DOMRect): void {
        this.anchor = anchor;
        const p = this.el.parentElement!.getBoundingClientRect();
        const w = Math.min(460, p.width - 16);
        const h = this.el.offsetHeight || 170;
        let top = anchor.top - p.top - h - 10;
        if (top < 8) {
            top = anchor.bottom - p.top + 10;
        }
        top = Math.max(8, Math.min(p.height - h - 8, top));
        const left = Math.max(8, Math.min(p.width - w - 8, anchor.left - p.left));
        this.moveTo(left, top, w);
    }

    get height(): number {
        return this.el.offsetHeight;
    }

    protected grow(): void {
        this.input.style.height = 'auto';
        this.input.style.height = `${Math.max(88, Math.min(360, this.input.scrollHeight))}px`;
        if (this.anchor && this.opts) {
            this.placeBy(this.anchor);
        }
        this.opts?.resized?.(this.el.offsetHeight);
    }
}
