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
//   diff     git's +N −M in a file's right slot (rock 11: reserved, no data yet)
//   health   a dot on the icon's corner (rock 21: reserved, no data yet)

import { MarkersStore } from './markers-store.js';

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

/** A file's git diff, for its right slot. Reserved for rock 11: no data yet. */
export function diffHTML(_path: string): string {
    return '';
}

/** A node's health dot. Reserved for rock 21: no data yet. */
export function healthHTML(_path: string): string {
    return '';
}
