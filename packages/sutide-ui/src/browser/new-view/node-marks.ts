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
//   git      +N −M in a file's right slot: git, the working copy against the last commit
//            (the AI's changes are in the working copy, so they simply add to it). A new or
//            removed file or folder shows the word "new" / "removed" there instead (a folder:
//            in place of its count), and a removed one stays in place as a faded ghost
//   ai       the AI at work on the node (⌘I on nodes): a spinner in the right slot and a
//            gray flow across the node; a quiet ring while it waits its turn; a speech bubble (a reply) or
//            a red "!" with a calm glow when it finished out of sight
//            ⌘I in a file: the same spinner and flow while it writes; a white "!" with a
//            still glow and an AI WORK TO REVIEW tag (in focus) while changes wait for review
//   unsaved  a save icon in place of the file icon
//   health   a dot on the icon's corner (rock 21: reserved, no data yet)

import { MarkersStore } from './markers-store.js';
import { NodeJobs } from './node-jobs.js';
import { GitState } from './git-state.js';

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

/** The class a new or removed node gets. */
export function gitClass(git: GitState, path: string): string {
    const m = git.mark(path);
    return m ? ` g-${m}` : '';
}

/**
 * A node's git slot ('' when it has none): "new" / "removed" for a new or removed file or folder,
 * a changed file's +N −M. Folders only ever show the word (otherwise their count).
 */
export function diffHTML(git: GitState, path: string, file = true): string {
    const m = git.mark(path);
    if (m) {
        return `<span class="diff gst ${m}" title="${m === 'new' ? 'New: not in the last commit' : 'Removed: in the last commit, gone now'}">${m === 'new' ? 'new' : 'removed'}</span>`;
    }
    const d = file ? git.diff(path) : undefined;
    if (!d) {
        return '';
    }
    if (d.add < 0) {
        return '<span class="diff" title="A changed binary file"><s>bin</s></span>';
    }
    return `<span class="diff" title="Lines added and removed since the last commit">${d.add ? `<b>+${d.add}</b>` : ''}${d.del ? `<s>−${d.del}</s>` : ''}</span>`;
}

/**
 * Puts a node's git slot in place again, without redrawing the node: `fallback` is what the slot
 * shows without git (a file's kind, a folder's count).
 */
export function refreshGit(git: GitState, el: HTMLElement, path: string, file: boolean, fallback: string): void {
    const m = git.mark(path);
    el.classList.toggle('g-new', m === 'new');
    el.classList.toggle('g-gone', m === 'gone');
    const h = diffHTML(git, path, file) || fallback, old = el.querySelector(':scope > .diff, :scope > .kind, :scope > .badge');
    if (old) {
        if (old.outerHTML !== h) {
            old.outerHTML = h;
        }
    } else if (h) {
        (el.querySelector(':scope > b, :scope > .t, :scope > .nm') ?? el.lastElementChild)?.insertAdjacentHTML('afterend', h);
    }
}

/** a speech bubble: the node's chat has a reply */
const REPLY = '<svg width="9" height="9" viewBox="0 0 8 8" fill="currentColor" aria-hidden="true"><path d="M1.6 1.2h4.8c.6 0 1 .4 1 1v2.7c0 .6-.4 1-1 1H3.5L1.9 7.2V5.9h-.3c-.6 0-1-.4-1-1V2.2c0-.6.4-1 1-1z"/></svg>';

/** The class a node gets while the AI works or waits on it, or finished out of sight. */
export function aiClass(jobs: NodeJobs, path: string): string {
    if (!jobs.any) {
        return '';
    }
    const s = jobs.state(path);
    return (s || jobs.flows(path) ? ` aiw ai-${s ?? 'working'}` : '') + (jobs.unsaved.has(path) ? ' unsaved' : '');
}

const SAVE = '<svg class="sv" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4"/><path d="M8 20v-6h8v6"/></svg>';

/** The AI's mark on a node ('' when there is none). */
export function aiHTML(jobs: NodeJobs, path: string): string {
    if (!jobs.any) {
        return '';
    }
    return (jobs.unsaved.has(path) ? `<span class="ai-sv" title="Unsaved changes">${SAVE}</span>` : '') + stateHTML(jobs, path);
}

function stateHTML(jobs: NodeJobs, path: string): string {
    const flows = jobs.flows(path);
    const band = flows ? '<i class="ai-halo"></i><i class="ai-flow"><i></i></i>' : '';
    const glow = flows ? '' : '<i class="ai-glow"></i>';
    let slot = '';
    switch (jobs.state(path)) {
        case 'working': slot = '<span class="ai-mark ai-spin" title="The AI is working here"></span>'; break;
        case 'waiting': slot = '<span class="ai-mark ai-queue" title="The AI waits its turn here"></span>'; break;
        case 'done': slot = `${glow}<span class="ai-mark ai-ok" title="The AI replied here · ⌘I to see">${REPLY}</span>`; break;
        case 'fail': slot = `${glow}<span class="ai-mark ai-ok fail" title="The AI failed here · ⌘I to see">!</span>`; break;
        case 'review': slot = `${flows ? '' : '<i class="ai-glow still"></i>'}<span class="ai-mark ai-ok" title="AI work waits for your review">!</span>`; break;
    }
    /* the label shows whenever ⌘I work waits, even when the node chat's mark wins the slot */
    return band + slot + (jobs.waits(path) ? '<span class="ai-tag" aria-hidden="true">AI WORK TO REVIEW</span>' : '');
}

/** Puts a node's AI mark in place again, without redrawing the node. */
export function refreshAi(jobs: NodeJobs, el: HTMLElement, path: string): void {
    el.querySelectorAll(':scope > .ai-halo, :scope > .ai-flow, :scope > .ai-mark, :scope > .ai-glow, :scope > .ai-tag, :scope > .ai-sv').forEach(x => x.remove());
    el.classList.remove('aiw', 'ai-working', 'ai-waiting', 'ai-done', 'ai-fail', 'ai-review', 'unsaved');
    const s = jobs.state(path);
    if (s || jobs.flows(path)) {
        el.classList.add('aiw', `ai-${s ?? 'working'}`);
    }
    el.classList.toggle('unsaved', jobs.unsaved.has(path));
    const h = aiHTML(jobs, path);
    if (h) {
        el.insertAdjacentHTML('beforeend', h);
    }
}

/** A node's health dot. Reserved for rock 21: no data yet. */
export function healthHTML(_path: string): string {
    return '';
}
