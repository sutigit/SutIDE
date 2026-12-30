// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// What a node shows besides its icon, name and one right slot. The same parts in the
// Atlas, the Folder View and the File View tree, so they are changed in one place,
// without touching navigation:
//   markers  a thin segmented stripe on the left edge; in focus, a named tag per marker
//            off the right edge (under the NOTE tag)
//   note     a folded corner at the top right (the `has-note` class; CSS only); NOTE tag in focus
//   diff     +N −M in a file's right slot: for now the lines the AI changed this session
//            (git's own numbers come with rock 11)
//   ai       the AI at work on the node (⌘I on nodes): a spinner in the right slot and a
//            gray flow across the node; a quiet ring while it waits its turn; a check or
//            a red "!" with a calm glow when it finished out of sight
//   health   a dot on the icon's corner (rock 21: reserved, no data yet)

import { MarkersStore } from './markers-store.js';
import { NodeJobs } from './node-jobs.js';

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** The marker stripe and the focus tags of one node, as HTML ('' when it has none). */
export function markHTML(store: MarkersStore, path: string): string {
    const ms = store.of(path);
    if (!ms.length) {
        return '';
    }
    return `<span class="mk-stripe" title="${esc(ms.map(m => m.name!).join(', '))}">${ms.map(m => `<i style="--mc:${m.color}"></i>`).join('')}</span>`
        + `<span class="mk-tags" aria-hidden="true">${ms.map(m => `<i><b style="background:${m.color}"></b>${esc(m.name!)}</i>`).join('')}</span>`;
}

/** Puts a node's marks in place again, without redrawing the node. */
export function refreshMarks(store: MarkersStore, el: HTMLElement, path: string): void {
    el.querySelectorAll(':scope > .mk-stripe, :scope > .mk-tags').forEach(x => x.remove());
    const h = markHTML(store, path);
    el.classList.toggle('mk', !!h);
    if (h) {
        el.insertAdjacentHTML('beforeend', h);
    }
}

/** The class a node gets when it carries markers. */
export function markClass(store: MarkersStore, path: string): string {
    return store.mask(path) ? ' mk' : '';
}

/** A file's diff numbers, for its right slot ('' when it has none). */
export function diffHTML(jobs: NodeJobs, path: string): string {
    const d = jobs.diff(path);
    return d ? `<span class="diff" title="Lines the AI changed this session"><b>+${d.add}</b><s>−${d.del}</s></span>` : '';
}

/** Puts a file's diff numbers in its right slot again (or `fallback`, the kind pill, when it has none). */
export function refreshDiff(jobs: NodeJobs, el: HTMLElement, path: string, fallback: string): void {
    const h = diffHTML(jobs, path) || fallback, old = el.querySelector(':scope > .diff, :scope > .kind');
    if (old) {
        old.outerHTML = h;
    } else if (h) {
        (el.querySelector(':scope > b, :scope > .t, :scope > .nm') ?? el.lastElementChild)?.insertAdjacentHTML('afterend', h);
    }
}

const CHECK = '<svg width="9" height="9" viewBox="0 0 8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 4.2 3.3 6 6.5 2"/></svg>';

/** The class a node gets while the AI works or waits on it, or finished out of sight. */
export function aiClass(jobs: NodeJobs, path: string): string {
    if (!jobs.any) {
        return '';
    }
    const s = jobs.state(path);
    return s ? ` aiw ai-${s}` : '';
}

/** The AI's mark on a node ('' when there is none). */
export function aiHTML(jobs: NodeJobs, path: string): string {
    if (!jobs.any) {
        return '';
    }
    switch (jobs.state(path)) {
        case 'working': return '<i class="ai-halo"></i><i class="ai-flow"><i></i></i><span class="ai-mark ai-spin" title="The AI is working here"></span>';
        case 'waiting': return '<span class="ai-mark ai-queue" title="The AI waits its turn here"></span>';
        case 'done': return `<i class="ai-glow"></i><span class="ai-mark ai-ok" title="The AI finished here · ⌘I to see">${CHECK}</span>`;
        case 'fail': return '<i class="ai-glow"></i><span class="ai-mark ai-ok fail" title="The AI failed here · ⌘I to see">!</span>';
        default: return '';
    }
}

/** Puts a node's AI mark in place again, without redrawing the node. */
export function refreshAi(jobs: NodeJobs, el: HTMLElement, path: string): void {
    el.querySelectorAll(':scope > .ai-halo, :scope > .ai-flow, :scope > .ai-mark, :scope > .ai-glow').forEach(x => x.remove());
    el.classList.remove('aiw', 'ai-working', 'ai-waiting', 'ai-done', 'ai-fail');
    const s = jobs.state(path);
    if (s) {
        el.classList.add('aiw', `ai-${s}`);
        el.insertAdjacentHTML('beforeend', aiHTML(jobs, path));
    }
}

/** A node's health dot. Reserved for rock 21: no data yet. */
export function healthHTML(_path: string): string {
    return '';
}
