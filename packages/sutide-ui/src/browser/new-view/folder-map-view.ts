// *****************************************************************************
// The folder map: the New view's node graph of the open project.
// Ported from the approved "SutIDE prototype" (sizes, timings and easing match it),
// drawn on real files in SutIDE Dark.
//
// Every layer has the same left-to-right shape:
//   left column  = all folders of the previous level (parents)
//   right column = all their children, fanned out from each parent with curves
//
// Keys (Ben's mapping, the reverse of vim's j/k): j up, k down, h left, l right.
// l from the right column or Space goes a layer deeper; h from the left column
// or Shift+Space goes back up. "." shows or hides ignored files.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { CommandService } from '@theia/core/lib/common/command';
import { isOSX } from '@theia/core/lib/common/os';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { FolderMapModel, MapEntry } from './folder-map-model.js';
import { FolderDrawer, sidebarIcon } from './folder-drawer.js';
import { kindOf } from './kind.js';
import { FileLeaf, LeafClose } from './file-leaf.js';
export { kindOf };
import '../../../src/browser/new-view/new-view.css';

/* layout, from the prototype */
const W = 220, H = 48, FH = 38, EH = 34, GAP = 10, GGAP = 22, CX = 360;
/* routes: a quiet bracket per group (trunk from the parent, a spine beside the children) */
const SPINE = CX - 24, R = 10;
const EASE = 'cubic-bezier(.2,.8,.2,1)';
/** Above this many nodes only the part of the map near the camera is in the DOM. */
const FULL_RENDER_LIMIT = 300;

export type MapKey = 'h' | 'j' | 'k' | 'l' | ' ' | 'up' | '.';

interface Item {
    e: MapEntry;
    gi: number;
    x: number;
    y: number;
    h: number;
    /** parents only: the span of their children */
    top?: number;
    bot?: number;
    empty?: boolean;
    /** parents only: where it is drawn, when it sticks beside the focused row */
    vy?: number;
    file?: boolean;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const folderIcon = (cls: string) => `<svg class="${cls}" width="16" height="16" viewBox="0 0 24 24" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>`;
const fileIcon = '<svg class="fi" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';

@injectable()
export class FolderMapView {

    @inject(FolderMapModel) protected readonly model: FolderMapModel;
    @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService;
    @inject(CommandService) protected readonly commands: CommandService;
    @inject(FolderDrawer) protected readonly drawer: FolderDrawer;
    @inject(FileLeaf) protected readonly leaf: FileLeaf;

    /** whether the drawer was open when the file opened, so closing the file brings it back */
    protected drawerWasOpen = false;
    /** a path to focus on the next refresh (revealing a file opened from the drawer) */
    protected want: string | undefined;

    protected host: HTMLElement;
    protected stage: HTMLElement;
    protected graph: HTMLElement;
    protected area: HTMLElement;
    protected edgesSvg: SVGSVGElement;
    protected trunk: SVGGElement;
    protected trunkGi = -1;
    protected nodesEl: HTMLElement;
    protected titleLabel: HTMLElement;
    protected titleText: HTMLElement;
    protected ignoredBtn: HTMLButtonElement;
    protected toastEl: HTMLElement;
    protected keysEl: HTMLElement;
    protected emptyEl: HTMLElement;
    protected statusEl: HTMLElement;

    protected readonly toDispose = new DisposableCollection();

    /* map state, as in the prototype */
    protected layer = 1;
    protected focus = { c: 0, i: 0 };
    protected memo: Record<number, number> = {};
    protected trail: string[] = [];
    protected P: Item[] = [];
    protected C: Item[] = [];
    protected kids: number[][] = [];
    protected GW = CX + W;
    protected GH = 0;
    protected cam = { s: 1, tx: 0, ty: 0 };
    /** y range of the map currently in the DOM (culled mode) */
    protected win = { from: -Infinity, to: Infinity };
    protected busy = false;
    protected rootKey: string | undefined;

    mount(host: HTMLElement): void {
        this.host = host;
        host.classList.add('sutide-map');
        host.tabIndex = -1;
        host.setAttribute('aria-label', 'Folder map');
        host.innerHTML = `
            <aside class="sm-drawer" aria-hidden="true"></aside>
            <button class="sm-drawer-toggle" type="button" tabindex="-1" title="File explorer (${isOSX ? '⌘B' : 'Ctrl+B'})" aria-label="Toggle file explorer">${sidebarIcon}</button>
            <div class="sm-main">
            <div class="sm-title"><span class="sm-label"></span><b></b>
              <button class="sm-ignored" type="button" title="Show or hide ignored files (.)"></button></div>
            <div class="sm-stage"><div class="sm-graph"><div class="sm-area" aria-hidden="true"></div>
              <svg class="sm-edges" aria-hidden="true"></svg><svg class="sm-edges sm-trunk" aria-hidden="true"><g><path class="on"/><circle class="port" r="3"/></g></svg><div class="sm-nodes"></div></div></div>
            <div class="sm-empty"></div>
            <div class="sm-status"></div>
            <div class="sm-toast" role="status"></div>
            <div class="sm-keys"></div>
            <div class="sm-leaf"></div>
            </div>`;
        const q = <T extends Element>(s: string) => host.querySelector(s) as T;
        this.titleLabel = q('.sm-label');
        this.titleText = q('.sm-title b');
        this.ignoredBtn = q('.sm-ignored');
        this.stage = q('.sm-stage');
        this.graph = q('.sm-graph');
        this.area = q('.sm-area');
        this.edgesSvg = q('.sm-edges');
        this.trunk = q('.sm-trunk g');
        this.trunk.querySelector('path')!.setAttribute('d', `M${W} 0H${SPINE}`);
        this.trunk.querySelector('circle')!.setAttribute('cx', String(W));
        this.nodesEl = q('.sm-nodes');
        this.emptyEl = q('.sm-empty');
        this.statusEl = q('.sm-status');
        this.toastEl = q('.sm-toast');
        this.keysEl = q('.sm-keys');
        this.keysEl.innerHTML = '<kbd data-k="h">h</kbd><kbd data-k="j">j</kbd><kbd data-k="k">k</kbd><kbd data-k="l">l</kbd> move · '
            + '<kbd data-k="l">l</kbd> / <kbd data-k=" ">space</kbd> deeper · <kbd data-k="h">h</kbd> / <kbd data-k="up">⇧space</kbd> back up · '
            + '<kbd data-k=".">.</kbd> ignored files';

        this.drawer.mount(q('.sm-drawer'));
        this.leaf.mount(q('.sm-leaf'));
        this.leaf.onDidClose(e => this.leafClosed(e));
        this.leaf.onDidChangeFile(path => this.drawer.setSelected(path));
        this.drawer.onDidOpenFile(({ entry, rect }) => this.openFile(entry, rect));
        this.drawer.onDidToggle(open => host.classList.toggle('drawer-open', open));
        q<HTMLElement>('.sm-drawer-toggle').addEventListener('click', () => {
            this.toggleDrawer();
            this.focusHost();
        });
        q<HTMLElement>('.sm-drawer').addEventListener('click', () => this.focusHost());
        this.graph.addEventListener('click', e => this.onClick(e));
        this.ignoredBtn.addEventListener('click', () => this.key('.'));
        this.emptyEl.addEventListener('click', e => this.onEmptyClick(e));
        const ro = new ResizeObserver(() => this.layoutChanged());
        ro.observe(this.stage);
        this.toDispose.push({ dispose: () => ro.disconnect() });
        this.toDispose.push(this.model.onDidChange(() => this.refresh()));
        this.toDispose.push(this.workspaceService.onWorkspaceChanged(() => this.leaf.isOpen && this.leaf.close()));
        this.toDispose.push(this.model.onDidLoad(() => this.renderNodes(true)));
        this.refresh();
    }

    toggleDrawer(): boolean {
        if (!this.host) {
            return false;
        }
        this.drawer.toggle();
        return true;
    }

    focusHost(): void {
        this.host?.focus({ preventScroll: true });
    }

    /** Whether the map can take keys right now (a project is open). */
    get active(): boolean {
        return !!this.model.root && this.P.length > 0;
    }

    // ------------------------------------------------------------------ data → layout

    /** Re-reads what the current layer needs and redraws, keeping the focus by path. */
    protected async refresh(): Promise<void> {
        const root = this.model.root;
        this.updateChrome();
        if (!root) {
            this.P = []; this.C = [];
            this.nodesEl.innerHTML = '';
            this.edgesSvg.innerHTML = '';
            this.area.style.display = 'none';
            await this.renderEmpty();
            return;
        }
        this.emptyEl.style.display = 'none';
        if (root.uri.toString() !== this.rootKey) {
            /* a different project: start over at the top folder, layer 1 */
            this.rootKey = root.uri.toString();
            this.layer = 1;
            this.trail = [];
            this.memo = {};
            this.focus = { c: 0, i: 0 };
            this.P = [];
            this.C = [];
        }
        const keep = this.want ?? this.focused()?.e.path;
        const keepCol = this.want !== undefined ? 1 : this.focus.c;
        this.want = undefined;
        if (!this.P.length) {
            this.status('Reading project…');
        }
        await this.model.ensureDepth(this.layer - 1);
        await this.withTimeout(this.model.ensureDepth(this.layer), 250);
        /* folders on the trail may be gone: climb back to one that exists */
        while (this.layer > 1 && !this.model.isFolder(this.trail[this.trail.length - 1])) {
            this.trail.pop();
            this.layer--;
        }
        this.status('');
        this.layout();
        this.focus = this.findFocus(keep, keepCol);
        this.draw(false);
        this.prefetch();
    }

    protected findFocus(path: string | undefined, col: number): { c: number; i: number } {
        if (path !== undefined) {
            for (const c of [col, 1 - col]) {
                const i = (c === 0 ? this.P : this.C).findIndex(it => it.e.path === path);
                if (i >= 0) {
                    return { c, i };
                }
            }
        }
        if (col === 1 && this.C.length) {
            return { c: 1, i: Math.min(this.focus.i, this.C.length - 1) };
        }
        return { c: 0, i: Math.min(this.focus.c === 0 ? this.focus.i : 0, Math.max(0, this.P.length - 1)) };
    }

    protected prefetch(): void {
        /* the next layer down, so going deeper is instant */
        this.model.ensureDepth(this.layer + 1).catch(() => undefined);
    }

    protected layout(): void {
        this.P = []; this.C = []; this.kids = [];
        let y = 0;
        this.model.foldersAt(this.layer - 1).forEach((e, gi) => {
            if (gi) {
                y += GGAP;
            }
            this.kids[gi] = [];
            const kids = this.model.children(e.path) ?? [];
            if (!kids.length) {
                this.P.push({ e, gi, x: 0, y, h: EH, top: y, bot: y + EH, empty: true });
                y += EH;
                return;
            }
            const top = y;
            for (const k of kids) {
                const h = k.isDir ? H : FH;
                this.kids[gi].push(this.C.length);
                this.C.push({ e: k, gi, x: CX, y, h, file: !k.isDir });
                y += h + GAP;
            }
            const bot = y - GAP;
            this.P.push({ e, gi, x: 0, y: (top + bot) / 2 - H / 2, h: H, top, bot });
        });
        this.GH = y;
        this.GW = CX + W;
        this.graph.style.width = this.GW + 'px';
        this.graph.style.height = this.GH + 'px';
        this.edgesSvg.setAttribute('width', String(this.GW));
        this.edgesSvg.setAttribute('height', String(this.GH));
    }

    // ------------------------------------------------------------------ drawing

    protected focused(): Item | undefined {
        return (this.focus.c === 0 ? this.P : this.C)[this.focus.i];
    }

    protected activeGroup(): number {
        return this.focused()?.gi ?? 0;
    }

    protected get culled(): boolean {
        return this.P.length + this.C.length > FULL_RENDER_LIMIT;
    }

    /** Full redraw of the current layer. */
    protected draw(pan: boolean): void {
        this.updateChrome();
        this.win = { from: Infinity, to: -Infinity }; // force a node render
        this.drawFocus(pan);
    }

    protected drawFocus(pan = true): void {
        const it = this.focused();
        if (!it) {
            return;
        }
        const gi = it.gi;
        /* a tall group keeps its parent beside the focused row, like a sticky header */
        for (const q of this.P) {
            q.vy = undefined;
        }
        const ap = this.P.find(q => q.gi === gi)!;
        if (this.focus.c === 1 && !ap.empty) {
            ap.vy = Math.min(Math.max(it.y + it.h / 2 - H / 2, ap.top!), ap.bot! - H);
        }
        this.camera(pan);
        this.renderNodes(false);
        /* the highlighted area: the parent and everything that fans out of it */
        const p = this.P.find(q => q.gi === gi)!;
        const top = Math.min(p.top!, p.y) - 14, bot = Math.max(p.bot!, p.y + p.h) + 14;
        Object.assign(this.area.style, {
            display: '', left: '-16px', top: top + 'px', width: (p.empty ? W + 32 : this.GW + 32) + 'px', height: bot - top + 'px'
        });
        this.titleText.textContent = this.layer === 1 ? 'Layer 1 · top-level folders' : `Layer ${this.layer} · inside ${p.e.path}/`;
    }

    /** Puts the nodes (and curves) near the camera into the DOM, or all of them for small maps. */
    protected renderNodes(force: boolean): void {
        if (!this.P.length) {
            return;
        }
        const span = (this.stage.clientHeight || 800) / this.cam.s;
        const cy = (this.stage.clientHeight / 2 - this.cam.ty) / this.cam.s;
        let from = -Infinity, to = Infinity;
        if (this.culled) {
            if (!force && cy - span * 0.75 >= this.win.from && cy + span * 0.75 <= this.win.to) {
                this.applyFocusClasses();
                return;
            }
            from = cy - span * 1.6;
            to = cy + span * 1.6;
        } else if (!force && this.win.from === -Infinity) {
            this.applyFocusClasses();
            return;
        }
        this.win = { from, to };
        const inWin = (y: number, h: number) => y + h >= from && y <= to;
        const html: string[] = [];
        this.P.forEach((p, i) => inWin(p.y, p.h) && html.push(this.nodeHTML(p, 0, i)));
        this.C.forEach((c, i) => inWin(c.y, c.h) && html.push(this.nodeHTML(c, 1, i)));
        this.nodesEl.innerHTML = html.join('');
        this.applyFocusClasses();
    }

    /** Moves the active group's trunk with its (sticky) parent, gliding within a group, snapping between groups. */
    protected placeTrunk(gi: number, y: number | undefined): void {
        const g = this.trunk;
        g.style.display = y === undefined ? 'none' : '';
        if (y === undefined) {
            this.trunkGi = -1;
            return;
        }
        const glide = gi === this.trunkGi && !calm();
        g.style.transition = glide ? `transform .38s ${EASE}` : 'none';
        g.style.transform = `translateY(${y}px)`;
        if (!glide) {
            void g.getBoundingClientRect();
        }
        this.trunkGi = gi;
    }

    protected nodeHTML(it: Item, c: number, i: number): string {
        const e = it.e, ign = e.ignored ? ' ignored' : '';
        const pos = `data-c="${c}" data-i="${i}" style="left:${it.x}px;top:${it.vy ?? it.y}px;height:${it.h}px"`;
        if (it.file) {
            return `<button class="node file${ign}" ${pos} tabindex="-1">${fileIcon}<span class="t"><b>${esc(e.name)}</b></span><small class="kind">${esc(kindOf(e.name))}</small></button>`;
        }
        const isP = c === 0;
        const counts = this.model.counts(e.path);
        const meta = counts ? [
            counts.folders ? `${counts.folders} ${counts.folders === 1 ? 'folder' : 'folders'}` : '',
            counts.files ? `${counts.files} ${counts.files === 1 ? 'file' : 'files'}` : ''
        ].filter(Boolean).join(' · ') || 'empty' : '…';
        const dir = isP && e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/') + 1) : '';
        const came = isP && this.trail.length && e.path === this.trail[this.trail.length - 1] ? '<em class="came">came from</em>' : '';
        const sub = !isP && counts?.folders ? `<span class="badge" title="Has subfolders">+${counts.folders}</span>` : '';
        const name = isP && e.path === '' ? e.name : e.name;
        return `<button class="node${isP ? ' parent' : ''}${it.empty ? ' empty' : ''}${ign}" ${pos} tabindex="-1">`
            + `${folderIcon(isP ? 'fo p' : 'fo')}<span class="t"><b>${esc(name)}</b>`
            + `${it.empty ? '' : `<small>${esc(dir + (dir ? ' · ' : '') + meta)}</small>`}</span>${came}${sub}`
            + `${it.empty ? '<small class="none">empty</small>' : ''}</button>`;
    }

    protected applyFocusClasses(): void {
        const gi = this.activeGroup();
        for (const b of Array.from(this.nodesEl.children) as HTMLElement[]) {
            const c = +b.dataset.c!, i = +b.dataset.i!;
            const on = c === this.focus.c && i === this.focus.i;
            const item = (c === 0 ? this.P : this.C)[i];
            b.classList.toggle('focus', on);
            b.classList.toggle('dim', item?.gi !== gi);
            if (c === 0 && item) {
                b.style.top = `${item.vy ?? item.y}px`;
            }
            b.setAttribute('aria-current', on ? 'true' : 'false');
        }
        this.renderEdges(gi);
    }

    /**
     * Routes. Every group gets one faint bracket: a trunk out of the parent and a
     * spine beside its children, so a crowded layer stays calm. Only the active
     * group gets ticks into each child, in the accent, and the focused child's
     * tick is the brightest.
     */
    protected renderEdges(gi: number): void {
        const { from, to } = this.win;
        const out: string[] = [];
        const hot: string[] = [];
        const f = this.focused();
        const ap = this.P.find(q => q.gi === gi);
        if (!ap || ap.empty || this.kids[ap.gi].length < 2) {
            this.placeTrunk(gi, undefined);
        }
        for (const p of this.P) {
            if (p.empty || p.bot! < from || p.top! > to) {
                continue;
            }
            const ks = this.kids[p.gi], on = p.gi === gi, cls = on ? 'on' : 'off';
            const py = (p.vy ?? p.y) + H / 2;
            const ys = ks.map(ci => this.C[ci].y + this.C[ci].h / 2);
            const y0 = ys[0], yn = ys[ys.length - 1];
            let d: string;
            if (ks.length === 1) {
                const mx = (W + CX) / 2;
                d = Math.abs(py - y0) < 0.5 ? `M${W} ${py}H${CX}` : `M${W} ${py}C${mx} ${py} ${mx} ${y0} ${CX} ${y0}`;
            } else {
                const r = Math.min(R, (yn - y0) / 2);
                d = `${on ? '' : `M${W} ${py}H${SPINE}`}M${CX} ${y0}H${SPINE + r}Q${SPINE} ${y0} ${SPINE} ${y0 + r}V${yn - r}Q${SPINE} ${yn} ${SPINE + r} ${yn}H${CX}`;
            }
            out.push(`<path class="${cls}" data-g="${p.gi}" d="${d}"/>`);
            if (on) {
                const ticks = ys.slice(1, -1).map(y => `M${SPINE} ${y}H${CX}`).join('');
                if (ticks && ks.length > 1) {
                    out.push(`<path class="tick" data-g="${p.gi}" d="${ticks}"/>`);
                }
                this.placeTrunk(p.gi, ks.length > 1 ? (p.vy ?? p.y) + H / 2 : undefined);
                if (f && this.focus.c === 1) {
                    const fy = f.y + f.h / 2;
                    const x0 = ks.length === 1 ? W : SPINE;
                    hot.push(`<path class="hot" data-g="${p.gi}" d="${ks.length === 1 ? d : `M${x0} ${fy}H${CX}`}"/>`,
                        `<circle class="port hot" data-g="${p.gi}" cx="${CX}" cy="${fy}" r="2.5"/>`);
                }
            }
        }
        this.edgesSvg.innerHTML = '<defs><linearGradient id="sm-route" gradientUnits="userSpaceOnUse" x1="' + W + '" y1="0" x2="' + CX + '" y2="0">'
            + '<stop offset="0" stop-color="#0a84ff" stop-opacity=".85"/><stop offset="1" stop-color="#0a84ff" stop-opacity=".35"/></linearGradient></defs>'
            + out.join('') + hot.join('');
    }

    protected updateChrome(): void {
        const root = this.model.root;
        this.host.classList.toggle('no-project', !root);
        this.titleLabel.textContent = root ? `FOLDER MAP · ${root.name}` : 'FOLDER MAP';
        if (!root) {
            this.titleText.textContent = '';
        }
        this.ignoredBtn.textContent = this.model.showIgnored ? 'Showing ignored files' : 'Ignored files hidden';
        this.ignoredBtn.classList.toggle('on', this.model.showIgnored);
    }

    // ------------------------------------------------------------------ no project

    protected async renderEmpty(): Promise<void> {
        if (!this.model.ready) {
            this.emptyEl.style.display = 'none';
            return;
        }
        let recent: string[] = [];
        try {
            recent = (await this.workspaceService.recentWorkspaces()).slice(0, 5);
        } catch { /* none */ }
        const shortcut = isOSX ? '⌘O' : 'Ctrl+O';
        this.emptyEl.innerHTML = `<div class="sm-empty-card">
              <div class="sm-empty-title">No project open</div>
              <div class="sm-empty-sub">Open a folder to see its map.</div>
              <button class="sm-open" type="button" data-open="1">Open Folder… <kbd>${shortcut}</kbd></button>
              ${recent.length ? `<div class="sm-recent-label">Recent</div>${recent.map(r => {
            const u = new URI(r);
            return `<button class="sm-recent" type="button" data-uri="${esc(r)}"><b>${esc(u.path.base)}</b><small>${esc(u.path.fsPath())}</small></button>`;
        }).join('')}` : ''}
            </div>`;
        this.emptyEl.style.display = '';
    }

    protected onEmptyClick(e: MouseEvent): void {
        const b = (e.target as HTMLElement).closest('button');
        if (!b) {
            return;
        }
        if (b.dataset.uri) {
            this.workspaceService.open(new URI(b.dataset.uri));
        } else if (b.dataset.open) {
            this.commands.executeCommand(isOSX ? 'workspace:open' : 'workspace:openFolder');
        }
    }

    // ------------------------------------------------------------------ keys

    /** Handles one map key. Returns false when the map is not taking keys. */
    key(key: MapKey): boolean {
        if (!this.model.root) {
            return false;
        }
        if (this.leaf.isOpen) {
            return key === '.' || this.leaf.key(key);
        }
        if (key === '.') {
            this.model.showIgnored = !this.model.showIgnored;
            this.flash(this.model.showIgnored ? 'Showing ignored files' : 'Hiding ignored files');
            this.pressKey(key);
            return true;
        }
        if (!this.active) {
            return false;
        }
        this.pressKey(key);
        if (!this.busy) {
            this.go(key);
        }
        return true;
    }

    protected async go(key: MapKey): Promise<void> {
        let k = key;
        if (k === 'l' && this.focus.c === 1) {
            k = ' ';   /* right from the children: one layer deeper */
        }
        if (k === 'h' && this.focus.c === 0) {
            k = 'up';  /* left from the parents: back up a layer */
        }
        const col = this.focus.c === 0 ? this.P : this.C;
        if (k === 'j' && this.focus.i > 0) {
            this.focus.i--;
        } else if (k === 'k' && this.focus.i < col.length - 1) {
            this.focus.i++;
        } else if (k === 'h' && this.focus.c === 1) {
            this.focus = { c: 0, i: this.P.findIndex(p => p.gi === this.C[this.focus.i].gi) };
        } else if (k === 'l' && this.focus.c === 0) {
            const p = this.P[this.focus.i], ks = this.kids[p.gi];
            if (!ks.length) {
                this.flash(`${p.e.name} is empty`);
            } else {
                const m = this.memo[p.gi];
                this.focus = { c: 1, i: m !== undefined && ks.includes(m) ? m : ks[0] };
            }
        } else if (k === ' ') {
            if (this.focus.c === 0) {
                return this.go('l');
            }
            return this.deeper(this.C[this.focus.i]);
        } else if (k === 'up') {
            return this.back();
        } else {
            return;
        }
        if (this.focus.c === 1) {
            this.memo[this.C[this.focus.i].gi] = this.focus.i;
        }
        this.drawFocus();
    }

    protected async deeper(it: Item): Promise<void> {
        if (it.file) {
            this.openFile(it.e, this.nodeEl(1, this.focus.i)?.getBoundingClientRect());
            return;
        }
        this.busy = true;
        try {
            const kids = await this.model.ensureFolder(it.e);
            if (!kids.length) {
                this.flash(`${it.e.name} is empty`);
                return;
            }
            await this.model.ensureDepth(this.layer);
            await this.withTimeout(this.model.ensureDepth(this.layer + 1), 250);
            const fromRect = this.nodeEl(1, this.focus.i)?.getBoundingClientRect();
            const ghost = this.makeGhost();
            this.layer++;
            this.memo = {};
            this.trail.push(it.e.path);
            this.layout();
            const pi = this.P.findIndex(p => p.e.path === it.e.path);
            this.focus = { c: 1, i: this.kids[this.P[pi].gi][0] };
            this.draw(false);
            this.transition('in', ghost, fromRect, this.nodeEl(0, pi), this.P[pi].gi);
            this.prefetch();
        } finally {
            this.busy = false;
        }
    }

    protected async back(): Promise<void> {
        if (this.layer === 1) {
            this.flash('Already at the top layer');
            return;
        }
        const back = this.trail[this.trail.length - 1];
        const fromIndex = this.P.findIndex(p => p.e.path === back);
        const fromRect = fromIndex >= 0 ? this.nodeEl(0, fromIndex)?.getBoundingClientRect() : undefined;
        const ghost = this.makeGhost();
        this.trail.pop();
        this.layer--;
        this.memo = {};
        this.layout();
        const ci = this.C.findIndex(c => c.e.path === back);
        this.focus = ci >= 0 ? { c: 1, i: ci } : { c: 0, i: 0 };
        if (ci >= 0) {
            this.memo[this.C[ci].gi] = ci;
        }
        this.draw(false);
        this.transition('out', ghost, fromRect, this.nodeEl(this.focus.c, this.focus.i), this.focused()!.gi);
    }

    protected onClick(e: MouseEvent): void {
        const b = (e.target as HTMLElement).closest('.node') as HTMLElement | null;
        if (!b) {
            return;
        }
        this.focus = { c: +b.dataset.c!, i: +b.dataset.i! };
        if (this.focus.c === 1) {
            this.memo[this.C[this.focus.i].gi] = this.focus.i;
        }
        this.focusHost();
        this.drawFocus();
    }

    protected nodeEl(c: number, i: number): HTMLElement | undefined {
        return this.nodesEl.querySelector(`.node[data-c="${c}"][data-i="${i}"]`) as HTMLElement ?? undefined;
    }

    protected pressKey(k: string): void {
        this.keysEl.querySelectorAll(`[data-k="${k === ' ' ? ' ' : k}"]`).forEach(b => {
            b.classList.add('hit');
            window.setTimeout(() => b.classList.remove('hit'), 140);
        });
    }

    protected flashTimer: number | undefined;
    protected flash(msg: string): void {
        this.toastEl.textContent = msg;
        this.toastEl.classList.add('show');
        window.clearTimeout(this.flashTimer);
        this.flashTimer = window.setTimeout(() => this.toastEl.classList.remove('show'), 1400);
    }

    protected status(msg: string): void {
        this.statusEl.textContent = msg;
        this.statusEl.classList.toggle('show', !!msg);
    }

    // ------------------------------------------------------------------ motion

    /** The "camera": fit the width, follow the focus up and down. */
    protected camera(animated: boolean): void {
        const Wd = this.stage.clientWidth, Ht = this.stage.clientHeight;
        if (!Wd || !Ht) {
            return;
        }
        const s = Math.max(0.6, Math.min(1, (Wd - 80) / this.GW));
        const it = this.focused();
        let cy = this.GH / 2;
        if (it && this.GH * s > Ht - 20) {
            const half = (Ht - 20) / 2 / s;
            cy = Math.min(Math.max(it.y + it.h / 2, half - 10), this.GH - half + 10);
        }
        const tx = Wd / 2 - (this.GW / 2) * s, ty = Ht / 2 - cy * s;
        this.graph.style.transition = animated && !calm() ? `transform .38s ${EASE}` : 'none';
        this.graph.style.transform = `translate(${tx}px,${ty}px) scale(${s})`;
        if (!animated) {
            void this.graph.offsetWidth;
        }
        this.cam = { s, tx, ty };
    }

    protected layoutChanged(): void {
        if (this.P.length) {
            this.camera(false);
            this.renderNodes(false);
        }
    }

    protected makeGhost(): HTMLElement | undefined {
        if (calm()) {
            return undefined;
        }
        const g = this.graph.cloneNode(true) as HTMLElement;
        g.classList.add('ghost');
        g.setAttribute('aria-hidden', 'true');
        this.stage.appendChild(g);
        return g;
    }

    protected transition(dir: 'in' | 'out', ghost: HTMLElement | undefined, fromRect: DOMRect | undefined, target: HTMLElement | undefined, gi: number): void {
        if (!ghost || !target || !fromRect) {
            ghost?.remove();
            return;
        }
        /* old layer slides out sideways: left when going deeper, right when coming back */
        const s = this.cam.s;
        const dx = dir === 'in' ? -(CX * s) : CX * s, cur = ghost.style.transform;
        ghost.style.transition = 'none';
        ghost.animate([{ opacity: 1, transform: cur }, { opacity: 0, transform: `translateX(${dx}px) ${cur}` }],
            { duration: 380, easing: EASE, fill: 'forwards' }).onfinish = () => ghost.remove();
        /* the folder you picked travels to its new place (right column -> left column, or back) */
        const tr = target.getBoundingClientRect();
        target.animate([
            { transform: `translate(${(fromRect.left - tr.left) / s}px,${(fromRect.top - tr.top) / s}px)` },
            { transform: 'none' }
        ], { duration: 420, easing: EASE });
        /* its children fan out from it; everything else fades in behind */
        const mine = new Set<Element>([target]);
        if (dir === 'in') {
            const ks = this.kids[gi] ?? [];
            this.nodesEl.querySelectorAll('.node[data-c="1"]').forEach(n => {
                const k = ks.indexOf(+(n as HTMLElement).dataset.i!);
                if (k < 0) {
                    return;
                }
                mine.add(n);
                n.animate([{ opacity: 0, transform: 'translateX(-60px)' }, { opacity: 1, transform: 'none' }],
                    { duration: 300, delay: 180 + Math.min(k, 20) * 35, easing: EASE, fill: 'backwards' });
            });
            this.edgesSvg.querySelectorAll(`[data-g="${gi}"]`).forEach(pth => {
                mine.add(pth);
                pth.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 200, fill: 'backwards' });
            });
        }
        this.graph.querySelectorAll('.node, path, circle, .sm-area').forEach(el => {
            if (mine.has(el)) {
                return;
            }
            el.animate([{ opacity: 0 }, { opacity: getComputedStyle(el).opacity }], { duration: 320, delay: 160, easing: 'ease-out', fill: 'backwards' });
        });
    }

    // ------------------------------------------------------------------ files (the leaf)

    /** Opens a file: the map steps aside, the drawer closes, the leaf takes over. */
    openFile(entry: MapEntry, fromRect?: DOMRect): void {
        if (!this.leaf.isOpen) {
            this.drawerWasOpen = this.drawer.open;
        }
        this.drawer.toggle(false);
        this.host.classList.add('leafing');
        this.leaf.open(entry, fromRect);
    }

    protected async leafClosed({ path, rect }: LeafClose): Promise<void> {
        this.host.classList.remove('leafing');
        if (this.drawerWasOpen) {
            this.drawer.toggle(true);
        }
        this.focusHost();
        /* land on the file in the map, moving to its folder's layer if it was opened from the drawer */
        let i = this.C.findIndex(c => c.e.path === path);
        if (i < 0 && this.model.root) {
            const parts = path.split('/');
            this.layer = parts.length;
            this.trail = parts.slice(0, -1).map((_, k) => parts.slice(0, k + 1).join('/'));
            this.memo = {};
            this.want = path;
            await this.refresh();
            i = this.C.findIndex(c => c.e.path === path);
        }
        if (i >= 0) {
            this.focus = { c: 1, i };
            this.memo[this.C[i].gi] = i;
            this.drawFocus(false);
            this.arrive(rect);
        }
    }

    /** The file's card travels back from the leaf to its place in the map; the rest fades in. */
    protected arrive(rect: DOMRect | undefined): void {
        const target = this.nodeEl(this.focus.c, this.focus.i);
        if (calm() || !target) {
            return;
        }
        if (rect) {
            const s = this.cam.s, tr = target.getBoundingClientRect();
            target.animate([
                { transform: `translate(${(rect.left - tr.left) / s}px,${(rect.top - tr.top) / s}px)` },
                { transform: 'none' }
            ], { duration: 420, easing: EASE });
        }
        this.graph.querySelectorAll('.node, path, circle, .sm-area').forEach(el => {
            if (el !== target) {
                el.animate([{ opacity: 0 }, { opacity: getComputedStyle(el).opacity }], { duration: 320, delay: 140, easing: 'ease-out', fill: 'backwards' });
            }
        });
        this.titleText.parentElement!.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 160, fill: 'backwards' });
    }

    protected async withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
        await Promise.race([p, new Promise(r => window.setTimeout(r, ms))]);
    }

    dispose(): void {
        this.toDispose.dispose();
    }
}
