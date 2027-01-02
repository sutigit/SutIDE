// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Reading an answer, the same in the three AI chats (⌘I in the code, ⌘I on a node, ⌘L):
//   ⌃J / ⌃K scroll it a few lines, PageDown / PageUp a page, while you keep typing in the box;
//   while it streams in, the view follows it only until its start reaches the top, then stays
//   there so you read from the start.

/** ⌃J / ⌃K / PageDown / PageUp scroll `el`. True when the key was one of them. */
export function scrollKey(e: KeyboardEvent, el: HTMLElement | null | undefined): boolean {
    if (!el || e.metaKey || e.altKey || e.shiftKey) {
        return false;
    }
    const k = e.key.toLowerCase();
    const line = parseFloat(getComputedStyle(el).lineHeight) || 22;
    let by = 0;
    if (e.ctrlKey && (k === 'j' || k === 'k')) {
        by = (k === 'j' ? 1 : -1) * line * 3;
    } else if (!e.ctrlKey && (e.key === 'PageDown' || e.key === 'PageUp')) {
        by = (e.key === 'PageDown' ? 1 : -1) * el.clientHeight * 0.85;
    } else {
        return false;
    }
    e.preventDefault();
    e.stopPropagation();
    glide(el, by);
    return true;
}

/* a short ease of its own, frame by frame: a streaming answer redraws under it, which stops the browser's smooth scroll */
const glides = new WeakMap<HTMLElement, { to: number; raf: number }>();
function glide(el: HTMLElement, by: number): void {
    const g = glides.get(el);
    const max = el.scrollHeight - el.clientHeight;
    const to = Math.max(0, Math.min(max, (g ? g.to : el.scrollTop) + by));
    if (g) {
        cancelAnimationFrame(g.raf);
    }
    const from = el.scrollTop, t0 = performance.now(), ms = 160;
    const s = { to, raf: 0 };
    const step = (t: number) => {
        const k = Math.min(1, (t - t0) / ms);
        el.scrollTop = from + (to - from) * (1 - Math.pow(1 - k, 3));
        if (k < 1) {
            s.raf = requestAnimationFrame(step);
        } else {
            glides.delete(el);
        }
    };
    s.raf = requestAnimationFrame(step);
    glides.set(el, s);
}

/** Where a streaming answer may follow to: the end, but never past its start at the top. */
export function followTop(view: HTMLElement, start: Element | null | undefined, gap = 12): number {
    const end = view.scrollHeight - view.clientHeight;
    if (!start) {
        return end;
    }
    const top = start.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop - gap;
    return Math.max(0, Math.min(end, top));
}
