// *****************************************************************************
// The code's camera (rock 12, locked by Ben 1 Jan): the view follows the cursor
// on a critically damped spring. It starts slowly from rest, speeds up and
// settles softly, with no overshoot. A new target while moving keeps the current
// speed, so held or fast j/k make the view trail smoothly a few rows from the
// centre, and long jumps (G, gg, over a card) ease the same way.
//
// ONE DRIVER: only the camera glides the view. Monaco's own reveals (the cursor
// leaving the screen, vim's scrollIntoView) are taken back before they are drawn
// and the camera glides there instead. A mouse wheel or a drag on the scrollbar
// lets go of it. zt / zz / zb glide to their place; ⌃E / ⌃Y and the tree's ⇧J/⇧K
// scroll as asked and let go.
//
// Where the view settles is the cursor row centred, unless `aim` (the ⌘I cards)
// says otherwise. `shift(d)` moves the view and the camera's aim together by d,
// for space that opens or closes above the cursor row: the row stays put on
// screen and the glide goes on undisturbed.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as monaco from '@theia/monaco-editor-core';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';

type Control = monaco.editor.ICodeEditor;

/** natural frequency per ms (Ben, 1 Jan) */
const W = 1 / 62;
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export class CodeCamera implements Disposable {

    protected readonly toDispose = new DisposableCollection();
    /** gliding */
    on = false;
    /** the view's position as the camera sees it, and where it heads */
    y = 0;
    to = 0;
    protected v = 0;
    protected t = 0;
    protected raf = 0;
    /** we are writing the scroll position */
    protected writing = false;
    /** a scroll the user asked for (wheel, scrollbar, ⌃E) is in progress: nothing is taken back */
    protected userUntil = 0;
    protected dragging = false;
    /** a new file or view state is being put in place: whatever it scrolls to stands */
    protected quiet = 0;
    protected pending: number | undefined;
    /** the settle point, when something other than the cursor row decides it (undefined = the cursor row centred) */
    aim: () => number | undefined = () => undefined;
    /** the cursor's row, top in content pixels, when it is not a line of the file (the ⌘I rows) */
    cursorTop: () => number | undefined = () => undefined;
    /** called on every frame the view moves */
    onMove: () => void = () => undefined;

    constructor(protected readonly control: Control, dom: HTMLElement) {
        const c = control as Control & Record<string, unknown>;
        /* the camera owns vertical scrolling: Monaco only keeps the cursor on screen, at once, and the camera takes that back */
        control.updateOptions({ smoothScrolling: false, cursorSurroundingLines: 0 });
        const orig = {
            setScrollTop: control.setScrollTop.bind(control),
            revealRangeAtTop: control.revealRangeAtTop.bind(control),
            revealRangeInCenter: control.revealRangeInCenter.bind(control),
            _revealRange: (c._revealRange as Function | undefined)?.bind(control),
            restoreViewState: control.restoreViewState.bind(control),
            setModel: control.setModel.bind(control)
        };
        this.set = top => {
            this.writing = true;
            try {
                orig.setScrollTop(top, monaco.editor.ScrollType.Immediate);
            } finally {
                this.writing = false;
            }
        };
        /* scrolls asked for from outside (the tree's ⇧J/⇧K, ⌃E/⌃Y, the diff's map): a smooth one glides, an immediate one stands */
        c.setScrollTop = ((top: number, type?: monaco.editor.ScrollType) => {
            if (Math.abs(top - control.getScrollTop()) < 0.5 && !this.on) {
                return;
            }
            if (type === monaco.editor.ScrollType.Smooth && !calm()) {
                this.glide(top);
            } else {
                this.stop();
                this.userUntil = performance.now() + 50;
                orig.setScrollTop(top, monaco.editor.ScrollType.Immediate);
                this.y = this.to = control.getScrollTop();
            }
        }) as Control['setScrollTop'];
        const lineTop = (r: monaco.IRange) => control.getTopForLineNumber(r.startLineNumber);
        const lh = () => control.getOption(monaco.editor.EditorOption.lineHeight);
        const height = () => control.getLayoutInfo().height;
        /* zt, zz and zb glide to their place */
        c.revealRangeAtTop = ((r: monaco.IRange) => this.glide(lineTop(r))) as Control['revealRangeAtTop'];
        c.revealRangeInCenter = ((r: monaco.IRange) => this.glide(lineTop(r) + lh() / 2 - height() / 2)) as Control['revealRangeInCenter'];
        if (orig._revealRange) {
            c._revealRange = (r: monaco.IRange, type: number, ...rest: unknown[]) => {
                /* 4 = VerticalRevealType.Bottom */
                if (type === 4) {
                    this.glide(lineTop(r) + lh() - height());
                } else {
                    orig._revealRange!(r, type, ...rest);
                }
            };
        }
        c.restoreViewState = ((s: monaco.editor.ICodeEditorViewState | null) => this.quietly(() => orig.restoreViewState(s))) as Control['restoreViewState'];
        c.setModel = ((m: monaco.editor.ITextModel | null) => this.quietly(() => orig.setModel(m))) as Control['setModel'];
        this.toDispose.push(Disposable.create(() => Object.assign(c, orig)));

        const wheel = () => {
            this.userUntil = performance.now() + 250;
            this.stop();
        };
        dom.addEventListener('wheel', wheel, { capture: true, passive: true });
        const down = (e: MouseEvent) => {
            if ((e.target as HTMLElement).closest('.scrollbar, .slider')) {
                this.dragging = true;
                this.stop();
            }
        };
        const up = () => this.dragging = false;
        dom.addEventListener('mousedown', down, true);
        window.addEventListener('mouseup', up, true);
        this.toDispose.push(Disposable.create(() => {
            dom.removeEventListener('wheel', wheel, true);
            dom.removeEventListener('mousedown', down, true);
            window.removeEventListener('mouseup', up, true);
            cancelAnimationFrame(this.raf);
        }));

        this.toDispose.push(control.onDidScrollChange(e => {
            if (!e.scrollTopChanged || this.writing) {
                return;
            }
            if (this.quiet || this.dragging || performance.now() < this.userUntil) {
                this.stop();
                this.y = this.to = e.scrollTop;
                return;
            }
            /* a reveal of Monaco's own: looked at once the current change is through */
            if (this.pending === undefined) {
                queueMicrotask(() => this.settleForeign());
            }
            this.pending = e.scrollTop;
        }));
        /* every cursor move aims the camera, except the mouse's (the view stays where you clicked) */
        this.toDispose.push(control.onDidChangeCursorPosition(e => {
            if (e.source !== 'mouse' && !this.quiet) {
                this.follow();
            }
        }));
        this.toDispose.push(control.onDidChangeModel(() => {
            this.stop();
            this.y = this.to = control.getScrollTop();
        }));
        this.y = this.to = control.getScrollTop();
    }

    protected set: (top: number) => void;

    protected quietly<T>(fn: () => T): T {
        this.quiet++;
        try {
            return fn();
        } finally {
            this.quiet--;
            this.stop();
            this.y = this.to = this.control.getScrollTop();
        }
    }

    protected get max(): number {
        return Math.max(0, this.control.getScrollHeight() - this.control.getLayoutInfo().height);
    }

    protected settleForeign(): void {
        const top = this.pending;
        this.pending = undefined;
        if (top === undefined) {
            return;
        }
        const want = Math.max(0, Math.min(this.on ? this.y : this.to, this.max));
        if (Math.abs(this.control.getScrollTop() - want) >= 1) {
            this.set(want);
        }
        this.follow();
    }

    /** The default settle point: the cursor row centred. */
    rowTarget(): number {
        const lh = this.control.getOption(monaco.editor.EditorOption.lineHeight);
        const pos = this.control.getPosition();
        const top = this.cursorTop() ?? (pos ? this.control.getTopForLineNumber(pos.lineNumber) : 0);
        return top + lh / 2 - this.control.getLayoutInfo().height / 2;
    }

    /** Aims at where the view should settle now. */
    follow(): void {
        if (!this.control.getModel()) {
            return;
        }
        this.glide(this.aim() ?? this.rowTarget());
    }

    /** Glides to a scroll position. */
    glide(r: number): void {
        /* not clamped: a target below 0 still carries the growth to come (shift() adds it back); tick() clamps */
        const to = r;
        if (calm()) {
            this.stop();
            this.to = this.y = Math.max(0, Math.min(to, this.max));
            this.set(this.y);
            return;
        }
        if (!this.on) {
            this.y = this.control.getScrollTop();
        }
        this.to = to;
        if (this.on) {
            return;
        }
        this.on = true;
        this.t = 0;
        this.v = 0;
        this.raf = requestAnimationFrame(() => this.tick());
    }

    protected tick(): void {
        if (!this.on) {
            return;
        }
        const now = performance.now();
        /* the first step after a redraw counts as one frame; later ones at most about two, so a slow redraw never becomes a leap */
        const dt = this.t ? Math.max(0, Math.min(34, now - this.t)) : 16;
        this.t = now;
        const to = Math.max(0, Math.min(this.to, this.max));
        for (let left = dt; left > 0; left -= 8) {
            const h = Math.min(8, left), a = W * W * (to - this.y) - 2 * W * this.v;
            this.v += a * h;
            this.y += this.v * h;
        }
        if (Math.abs(to - this.y) < 0.5 && Math.abs(this.v) < 0.02) {
            this.y = to;
            this.on = false;
        }
        this.set(this.y);
        this.onMove();
        if (this.on) {
            this.raf = requestAnimationFrame(() => this.tick());
        }
    }

    stop(): void {
        this.on = false;
        this.v = 0;
        cancelAnimationFrame(this.raf);
    }

    /**
     * Space changed by `d` above the cursor row: the view and the camera's aim move by exactly that,
     * so the row holds still on screen. Near the top of the file the view can't go below 0: then the
     * code moves down instead and the camera glides to its place. `cap` limits how far the view may
     * go down (an opening card never pushes itself above the view's top).
     */
    shift(d: number, cap = Infinity): void {
        if (!d) {
            return;
        }
        const was = this.control.getScrollTop();
        this.to += d;
        let want = was + d;
        if (d > 0) {
            want = Math.min(want, Math.max(was, cap, this.to));
        }
        const got = Math.max(0, Math.min(want, this.max + Math.max(0, d)));
        this.set(got);
        const now = this.control.getScrollTop();
        this.y = this.on ? this.y + (now - was) : now;
        if (Math.abs(now - want) >= 0.5) {
            /* the view could not go there (the top or the end of the file): the camera glides the rest.
               A capped step just doesn't hold your row; the camera's aim already keeps the card in view */
            this.glide(this.to);
        }
    }

    /** Puts the view where another motion drives it (a card opening on its own curve): no glide, no speed left over. */
    put(top: number): void {
        this.stop();
        this.to = this.y = Math.max(0, Math.min(top, this.max));
        this.set(this.y);
    }

    /** Puts the view at once where it should be (a file opened, a jump list step). */
    snap(): void {
        this.stop();
        const r = this.aim() ?? this.rowTarget();
        this.to = this.y = Math.max(0, Math.min(r, this.max));
        this.set(this.y);
    }

    dispose(): void {
        this.toDispose.dispose();
    }
}
