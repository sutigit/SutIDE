// *****************************************************************************
// The file explorer drawer of the New view: the open project as a file tree.
// Closed by default; a toggle button at the top left (and ⌘B) opens it.
// Folders expand and collapse, the selected file is highlighted. It reads the
// same model as the folder map, so ignored files, live updates and the "."
// toggle behave the same in both.
//
// Rows are virtualized, so expanding a huge folder stays smooth.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { FolderMapModel, MapEntry } from './folder-map-model.js';

const ROW = 28, INDENT = 14, OVERSCAN = 12;

export interface DrawerOpen {
    entry: MapEntry;
    rect: DOMRect;
}

interface Row {
    e: MapEntry;
    depth: number;
    open: boolean;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const chevron = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
const folderIcon = '<svg class="fo" width="15" height="15" viewBox="0 0 24 24" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>';
const fileIcon = '<svg class="fi" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
export const sidebarIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="3.5"/><path d="M9.5 4.5v15"/></svg>';

@injectable()
export class FolderDrawer {

    @inject(FolderMapModel) protected readonly model: FolderMapModel;

    protected el: HTMLElement;
    protected nameEl: HTMLElement;
    protected scroller: HTMLElement;
    protected spacer: HTMLElement;
    protected rowsEl: HTMLElement;

    protected readonly expanded = new Set<string>();
    protected selected: string | undefined;
    protected rows: Row[] = [];
    protected rootKey: string | undefined;
    protected _open = false;

    protected readonly onDidToggleEmitter = new Emitter<boolean>();
    readonly onDidToggle: Event<boolean> = this.onDidToggleEmitter.event;

    protected readonly onDidOpenFileEmitter = new Emitter<DrawerOpen>();
    /** a file was clicked: it opens in the leaf */
    readonly onDidOpenFile: Event<DrawerOpen> = this.onDidOpenFileEmitter.event;

    get open(): boolean { return this._open; }

    /** Highlights the file in front, opening the folders above it. */
    setSelected(path: string): void {
        this.selected = path;
        const parts = path.split('/');
        for (let k = 1; k < parts.length; k++) {
            this.expanded.add(parts.slice(0, k).join('/'));
        }
        this.refresh();
    }

    mount(el: HTMLElement): void {
        this.el = el;
        el.setAttribute('aria-label', 'File explorer');
        el.innerHTML = `<div class="sd-head"><span class="sd-name"></span></div>
            <div class="sd-tree" role="tree"><div class="sd-spacer"><div class="sd-rows"></div></div></div>`;
        this.nameEl = el.querySelector('.sd-name')!;
        this.scroller = el.querySelector('.sd-tree')!;
        this.spacer = el.querySelector('.sd-spacer')!;
        this.rowsEl = el.querySelector('.sd-rows')!;
        this.scroller.addEventListener('scroll', () => this.renderRows(), { passive: true });
        this.rowsEl.addEventListener('click', e => this.onClick(e));
        this.model.onDidChange(() => this.refresh());
        this.model.onDidLoad(() => this.open && this.refresh());
        this.refresh();
    }

    toggle(open = !this._open): void {
        if (open === this._open) {
            return;
        }
        this._open = open;
        this.el.setAttribute('aria-hidden', String(!open));
        this.onDidToggleEmitter.fire(open);
        if (open) {
            this.refresh();
        }
    }

    /** Rebuilds the visible rows from the model, loading expanded folders that are not read yet. */
    protected refresh(): void {
        const root = this.model.root;
        if (root?.uri.toString() !== this.rootKey) {
            this.rootKey = root?.uri.toString();
            this.expanded.clear();
            this.selected = undefined;
            this.scroller.scrollTop = 0;
        }
        this.nameEl.textContent = root?.name ?? 'No project open';
        if (!root || !this._open) {
            this.rows = [];
            this.renderRows();
            return;
        }
        const rows: Row[] = [];
        const missing: MapEntry[] = [];
        const walk = (path: string, depth: number) => {
            const kids = this.model.children(path);
            if (!kids) {
                missing.push(path === '' ? root : this.findEntry(path)!);
                return;
            }
            for (const e of kids) {
                const open = e.isDir && this.expanded.has(e.path);
                rows.push({ e, depth, open });
                if (open) {
                    walk(e.path, depth + 1);
                }
            }
        };
        walk('', 0);
        this.rows = rows;
        this.renderRows();
        for (const m of missing.filter(Boolean)) {
            this.model.ensureFolder(m); // onDidLoad refreshes
        }
    }

    protected findEntry(path: string): MapEntry | undefined {
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        return this.model.children(parent)?.find(e => e.path === path);
    }

    protected renderRows(): void {
        this.spacer.style.height = `${this.rows.length * ROW + 12}px`;
        const top = this.scroller.scrollTop, h = this.scroller.clientHeight || 800;
        const from = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
        const to = Math.min(this.rows.length, Math.ceil((top + h) / ROW) + OVERSCAN);
        const html: string[] = [];
        for (let i = from; i < to; i++) {
            const { e, depth, open } = this.rows[i];
            const cls = `sd-row${e.isDir ? ' dir' : ''}${open ? ' open' : ''}${e.path === this.selected ? ' sel' : ''}${e.ignored ? ' ignored' : ''}`;
            html.push(`<button class="${cls}" type="button" tabindex="-1" role="treeitem" data-i="${i}"${e.isDir ? ` aria-expanded="${open}"` : ''}`
                + ` style="top:${i * ROW}px;padding-left:${10 + depth * INDENT}px" title="${esc(e.path)}">`
                + `<span class="chev">${e.isDir ? chevron : ''}</span>${e.isDir ? folderIcon : fileIcon}<span class="nm">${esc(e.name)}</span></button>`);
        }
        this.rowsEl.innerHTML = html.join('');
    }

    protected onClick(event: MouseEvent): void {
        const b = (event.target as HTMLElement).closest('.sd-row') as HTMLElement | null;
        if (!b) {
            return;
        }
        const row = this.rows[+b.dataset.i!];
        if (!row) {
            return;
        }
        if (row.e.isDir) {
            /* nested folders keep their own open state, like the prototype */
            if (!this.expanded.delete(row.e.path)) {
                this.expanded.add(row.e.path);
            }
        } else {
            this.selected = row.e.path;
            this.onDidOpenFileEmitter.fire({ entry: row.e, rect: b.getBoundingClientRect() });
        }
        this.refresh();
    }
}
