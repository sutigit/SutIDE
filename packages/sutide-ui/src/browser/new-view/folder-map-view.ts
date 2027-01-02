// *****************************************************************************
// The New view's three views of the open project, on real files:
//   Atlas View  - the whole project as one tree, one column per depth (atlas-view.ts)
//   Folder View - only the path from the root, and the folder you're in with its children
//   File View   - an open file (file-leaf.ts)
// F goes one view in, D one view out. Behaviour, layout and motion follow the
// approved prototype; the look is SutIDE's own.
//
// Keys (Ben's mapping, the reverse of vim's j/k): j up, k down, h left, l right.
// ⌃O / ⌃I walk back and forward through the places you jumped from.
// "." shows or hides ignored files. Space does not navigate.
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
import { kindOf } from './kind.js';
import { FileLeaf, LeafClose, LGO, Rects } from './file-leaf.js';
import { NotesStore } from './notes-store.js';
import { PathFollow } from './path-follow.js';
import { NoteBox } from './note-box.js';
import { MarkersStore } from './markers-store.js';
import { aiClass, aiHTML, diffHTML, gitClass, markClass, markHTML, refreshAi, refreshGit, refreshMarks } from './node-marks.js';
import { GitState } from './git-state.js';
import { isLegendKey, isPickKey, MarkerLegend, MarkerPicker, nameFromPath, PickTarget } from './marker-ui.js';
import { SutideAi } from './sutide-ai.js';
import { AtlasHost, AtlasView, FOCUS, fileIcon, folderIcon } from './atlas-view.js';
import { NodeJobs, SutideNodeAiClientImpl } from './node-jobs.js';
export { kindOf };
import '../../../src/browser/new-view/new-view.css';

/* Folder View layout, from the prototype: 96 px between columns */
const W = 220, H = 48, FH = 38, EH = 34, GAP = 10, CX = 316;
const SPINE = CX - 24, R = 10;
const EASE = 'cubic-bezier(.2,.8,.2,1)';
const SLOW = 'cubic-bezier(.45,0,.25,1)';
/* timings, from the prototype's T */
const T = { camera: 380, layerMove: 420, pathBack: 480, nodeIn: 280, nodeDelay: 60, spring: 19, zDive: 460, zFar: 0.5, zNear: 1.9, toast: 1400 };
/** F F / D D: a second press within this many ms */
const D_WAIT = 150;
/** Folders with more children than this only keep the rows near the screen in the DOM. */
const ALL_ROWS = 400;

export type ViewName = 'atlas' | 'folder' | 'file';

interface Item {
    e: MapEntry;
    x: number;
    y: number;
    h: number;
    file?: boolean;
    empty?: boolean;
    anc?: boolean;
    hidden?: boolean;
}

interface Place { v: ViewName | 'code'; path: string; line?: number; column?: number }
interface Snap { rects: Map<string, DOMRect>; fills: Map<string, [string, string]>; ghost?: HTMLElement }
interface Leave { ghost: HTMLElement; from: { x: number; y: number } }

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const KEYS: Record<string, string> = {
    folder: '<kbd data-k="h">h</kbd><kbd data-k="j">j</kbd><kbd data-k="k">k</kbd><kbd data-k="l">l</kbd> move · <kbd data-k="d">d</kbd> Atlas View · <kbd data-k="f">f</kbd> File View · <kbd data-k="n">⌘N</kbd> note · <kbd data-k="m">⌘M</kbd> marker · <kbd data-k="i">⌘I</kbd> code / ask · <kbd data-k="^o">⌃O</kbd> / <kbd data-k="^i">⌃I</kbd> back / forward · <kbd>⌘L</kbd> AI chat',
    atlas: '<kbd data-k="h">h</kbd><kbd data-k="j">j</kbd><kbd data-k="k">k</kbd><kbd data-k="l">l</kbd> move · <kbd data-k="f">f</kbd> Folder View · <kbd data-k="f">ff</kbd> File View · <kbd data-k="n">⌘N</kbd> note · <kbd data-k="m">⌘M</kbd> marker · <kbd data-k="i">⌘I</kbd> code / ask · <kbd data-k="^o">⌃O</kbd> / <kbd data-k="^i">⌃I</kbd> back / forward · <kbd>⌘L</kbd> AI chat',
    tree: '<kbd data-k="j">j</kbd><kbd data-k="k">k</kbd> move · <kbd data-k="l">l</kbd> into the code · <kbd data-k="H">H</kbd><kbd data-k="J">J</kbd><kbd data-k="K">K</kbd><kbd data-k="L">L</kbd> pan · <kbd data-k="d">d</kbd> Folder View · <kbd data-k="d">dd</kbd> Atlas View · <kbd data-k="n">⌘N</kbd> note · <kbd data-k="m">⌘M</kbd> marker · <kbd data-k="i">⌘I</kbd> code / ask · <kbd data-k="^o">⌃O</kbd> / <kbd data-k="^i">⌃I</kbd> back / forward · <kbd>⌘L</kbd> AI chat',
    code: '<kbd>h</kbd> at the line start back to the tree · <kbd>⌘N</kbd> line note · <kbd>⌃O</kbd> / <kbd>⌃I</kbd> back / forward · <kbd>⌘L</kbd> AI chat · <button class="sm-vimkeys" type="button" tabindex="-1">the editor uses vim keys ↗</button>'
};

/** the focus spot's move when the box of ⌘I on a node opens or closes */
const NODE_AI_SHIFT = 240;

@injectable()
export class FolderMapView implements AtlasHost {

    @inject(FolderMapModel) readonly model: FolderMapModel;
    @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService;
    @inject(CommandService) protected readonly commands: CommandService;
    @inject(FileLeaf) protected readonly leaf: FileLeaf;
    @inject(NotesStore) protected readonly notes: NotesStore;
    @inject(PathFollow) protected readonly follow: PathFollow;
    @inject(MarkersStore) readonly markers: MarkersStore;
    @inject(SutideAi) protected readonly ai: SutideAi;
    @inject(NodeJobs) readonly jobs: NodeJobs;
    @inject(SutideNodeAiClientImpl) protected readonly nodeAiClient: SutideNodeAiClientImpl;
    @inject(GitState) readonly git: GitState;
    protected noteBox: NoteBox;
    protected picker: MarkerPicker;
    protected legend: MarkerLegend;
    jUp = true;

    host: HTMLElement;
    stage: HTMLElement;
    graph: HTMLElement;
    protected mainEl: HTMLElement;
    protected titleText: HTMLElement;
    protected lvlEl: HTMLElement;
    protected ignoredBtn: HTMLButtonElement;
    protected toastEl: HTMLElement;
    protected keysEl: HTMLElement;
    protected emptyEl: HTMLElement;
    protected statusEl: HTMLElement;

    protected readonly toDispose = new DisposableCollection();
    protected rootKey: string | undefined;

    /* which view is on screen */
    protected zoom = false;
    protected readonly atlas = new AtlasView(this);

    /* Folder View: the folder you're in (P[0]) and its children (C); the rest of the path left of it */
    protected top = false;
    protected trail: string[] = [];
    protected fi = 0;
    protected P: Item[] = [];
    protected C: Item[] = [];
    protected GW = CX + W;
    protected GH = 0;
    protected readonly lastIn = new Map<string, string>();
    protected cam = { s: 1, tx: 0, ty: 0 };
    protected KY = 0;
    protected readonly slide = { x: 0, v: 0, raf: 0, last: 0 };
    protected rows: { b: HTMLElement; y: number; h: number; o: string }[] = [];
    protected kfade: SVGLinearGradientElement | undefined;
    protected win = { a: 0, b: -1 };

    /* moves that can be taken over */
    protected fly: { lv: Leave; arr: Animation; at: number } | undefined;
    protected fWait = 0;
    protected dWait = 0;

    /* jump list */
    protected jl: Place[] = [];
    protected ji = 0;
    protected jbusy = false;

    mount(host: HTMLElement): void {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const view = this;
        this.host = host;
        host.classList.add('sutide-map');
        host.tabIndex = -1;
        host.setAttribute('aria-label', 'Project views');
        host.innerHTML = `
            <div class="sm-main">
            <div class="sm-title"><b></b></div>
            <div class="sm-lvl" aria-hidden="true"><svg width="30" height="24" viewBox="0 0 32 26"><path data-v="file" d="M2 19L16 14L30 19L16 24Z"/><path data-v="folder" d="M2 13L16 8L30 13L16 18Z"/><path data-v="atlas" d="M2 7L16 2L30 7L16 12Z"/></svg><span></span></div>
            <button class="sm-ignored" type="button" tabindex="-1" title="Show or hide ignored files (.)"></button>
            <div class="sm-stage"><div class="sm-graph"></div></div>
            <div class="sm-empty"></div>
            <div class="sm-status"></div>
            <div class="sm-toast" role="status"></div>
            <div class="sm-keys"></div>
            <div class="sm-leaf"></div>
            </div>`;
        const q = <E extends Element>(s: string) => host.querySelector(s) as E;
        this.mainEl = q('.sm-main');
        this.noteBox = new NoteBox(this.mainEl);
        this.toDispose.push(this.notes.onDidChange(() => this.markNotes()));
        this.picker = new MarkerPicker(this.mainEl, this.markers, {
            get jUp(): boolean { return view.jUp; },
            suggest: t => this.suggestName(t),
            fallbackName: t => nameFromPath(t.path, this.model.root?.name ?? ''),
            closed: () => this.focusHost()
        });
        this.legend = new MarkerLegend(this.mainEl, this.markers, {
            get jUp(): boolean { return view.jUp; },
            flash: m => this.flash(m),
            closed: () => this.focusHost()
        });
        this.toDispose.push(this.markers.onDidChange(() => this.markMarkers()));
        this.toDispose.push(this.jobs.onDidChange(path => this.markAi(path)));
        this.toDispose.push(this.git.onDidChange(() => this.markGit()));
        this.nodeAiClient.unsaved = () => this.leaf.unsaved;
        this.titleText = q('.sm-title b');
        this.lvlEl = q('.sm-lvl');
        this.ignoredBtn = q('.sm-ignored');
        this.stage = q('.sm-stage');
        this.graph = q('.sm-graph');
        this.emptyEl = q('.sm-empty');
        this.statusEl = q('.sm-status');
        this.toastEl = q('.sm-toast');
        this.keysEl = q('.sm-keys');

        this.leaf.mount(q('.sm-leaf'));
        this.leaf.onDidClose(e => this.leafClosed(e));
        this.leaf.onDidChangeFile(path => this.setTitle('File View', path));
        this.leaf.onDidChangeMode(() => this.showKeys());
        this.leaf.onDidJump(p => this.pushPlace({ v: 'code', path: p.path, line: p.line, column: p.column }));
        this.leaf.flasher = m => this.flash(m);
        this.leaf.onNav = back => back ? this.back() : this.forward();
        this.leaf.onDefinition = to => this.goDefinition(to);
        this.graph.addEventListener('click', e => this.onClick(e));
        this.keysEl.addEventListener('click', e => {
            if ((e.target as HTMLElement).closest('.sm-vimkeys')) {
                this.flash('A guide to the vim keys is coming · for now they work as in vim');
            }
        });
        this.ignoredBtn.addEventListener('click', () => { this.toggleIgnored(); this.focusHost(); });
        this.emptyEl.addEventListener('click', e => this.onEmptyClick(e));
        let wh = '';
        const ro = new ResizeObserver(() => {
            const now = `${this.stage.clientWidth}x${this.stage.clientHeight}`;
            if (now !== wh) {
                wh = now;
                this.layoutChanged();
            }
        });
        ro.observe(this.stage);
        this.toDispose.push({ dispose: () => ro.disconnect() });
        this.toDispose.push(this.model.onDidChange(() => this.refresh()));
        this.toDispose.push(this.workspaceService.onWorkspaceChanged(() => this.leaf.isOpen && this.leaf.close()));
        this.toDispose.push(this.model.onDidLoad(() => this.loaded()));
        this.refresh();
    }

    /** What has the focus in the view on screen: the item the chat talks about. */
    focusInfo(): { path: string; file: boolean } | undefined {
        if (!this.model.root) {
            return undefined;
        }
        if (this.leaf.isOpen) {
            const c = this.leaf.current;
            return c ? { path: c.path, file: !c.isDir } : undefined;
        }
        if (this.zoom) {
            const f = this.atlas.focused;
            return f ? { path: f.path, file: !f.e.isDir } : undefined;
        }
        if (this.top) {
            return { path: '', file: false };
        }
        const c = this.C[this.fi];
        return c ? { path: c.e.path, file: !c.e.isDir } : { path: this.P[0]?.e.path ?? '', file: false };
    }

    focusHost(): void {
        this.host?.focus({ preventScroll: true });
    }

    calm(): boolean {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    get view(): ViewName {
        return this.leaf.isOpen ? 'file' : this.zoom ? 'atlas' : 'folder';
    }

    // ------------------------------------------------------------------ data

    /** Re-reads what the view needs and redraws it, keeping your place. */
    protected async refresh(): Promise<void> {
        const root = this.model.root;
        this.updateChrome();
        if (!root) {
            this.P = []; this.C = [];
            this.atlas.stop();
            this.graph.innerHTML = '';
            await this.renderEmpty();
            return;
        }
        this.emptyEl.style.display = 'none';
        const fresh = root.uri.toString() !== this.rootKey;
        if (fresh) {
            this.follow.setRoot(root.uri);
            this.notes.load(root.uri);
            this.markers.load(root.uri);
        }
        if (fresh) {
            /* a different project: start in the Atlas View, on the first top-level item */
            this.rootKey = root.uri.toString();
            this.top = false; this.trail = []; this.fi = 0;
            this.lastIn.clear();
            this.atlas.memo.clear();
            this.jl = []; this.ji = 0;
            this.zoom = true;
            this.status('Reading project…');
            await this.model.ensureFolder(root);
            this.status('');
            this.atlas.build();
            this.atlas.zf = this.atlas.ZI[0]?.kids[0] ?? 0;
            this.atlas.render();
            this.model.loadTree().catch(() => undefined);
            this.showKeys();
            return;
        }
        if (this.zoom) {
            this.model.loadTree().catch(() => undefined);
            this.rebuildAtlas();
            return;
        }
        /* Folder View: folders on the path may be gone, climb back to one that exists */
        const keep = this.here().path;
        while (this.trail.length && !this.model.isFolder(this.trail[this.trail.length - 1])) {
            this.trail.pop();
        }
        await this.model.ensureFolder(this.model.entry(this.trail[this.trail.length - 1] ?? '') ?? root);
        this.layout();
        const i = this.C.findIndex(c => c.e.path === keep);
        this.fi = i >= 0 ? i : Math.min(this.fi, Math.max(0, this.C.length - 1));
        this.draw();
        this.drawFocus(false);
        this.prefetch();
    }

    protected atlasCount = 0;
    protected rebuildTimer = 0;
    protected loaded(): void {
        if (!this.model.root) {
            return;
        }
        if (this.zoom && !this.leaf.isOpen) {
            /* listings arrive in bursts while the whole project is read: redraw at most every 250 ms */
            if (!this.rebuildTimer) {
                this.rebuildTimer = window.setTimeout(() => {
                    this.rebuildTimer = 0;
                    if (this.zoom && !this.leaf.isOpen) {
                        this.rebuildAtlas();
                    }
                }, 250);
            }
        } else if (!this.zoom) {
            this.refreshCounts();
        }
    }

    /** New listings arrived while the Atlas is up: rebuild it, keeping the focus by path. */
    protected rebuildAtlas(): void {
        const keep = this.atlas.focused?.path;
        let n = 0;
        const count = (p: string) => {
            for (const k of this.model.children(p) ?? []) {
                n++;
                if (k.isDir) {
                    count(k.path);
                }
            }
        };
        count('');
        if (n === this.atlasCount && this.atlas.ZI.length) {
            return;
        }
        this.atlasCount = n;
        this.atlas.build();
        let i = keep === undefined ? -1 : this.atlas.indexOf(keep);
        for (let p = keep; i < 0 && p; p = parentOf(p)) {
            i = this.atlas.indexOf(parentOf(p));
        }
        this.atlas.zf = Math.max(0, i);
        this.atlas.render();
    }

    protected prefetch(): void {
        for (const c of this.C) {
            if (!c.file && !this.model.isLoaded(c.e.path)) {
                this.model.ensureFolder(c.e).catch(() => undefined);
            }
        }
    }

    // ------------------------------------------------------------------ Folder View layout

    protected layout(): void {
        this.P = []; this.C = [];
        const root = this.model.root!;
        if (this.top) {
            /* above the root: the root is the only node, a focused child of an invisible parent */
            this.P.push({ e: root, x: 0, y: 0, h: H, hidden: true });
            this.C.push({ e: root, x: CX, y: 0, h: H });
            this.GH = H;
            return;
        }
        const chain = ['', ...this.trail], path = chain[chain.length - 1];
        const n = this.model.entry(path) ?? root;
        let y = 0;
        const kids = this.model.children(path) ?? [];
        if (!kids.length) {
            this.P.push({ e: n, x: 0, y: 0, h: EH, empty: true });
        } else {
            for (const k of kids) {
                const h = k.isDir ? H : FH;
                this.C.push({ e: k, x: CX, y, h, file: !k.isDir });
                y += h + GAP;
            }
            this.P.push({ e: n, x: 0, y: 0, h: H });
        }
        for (let k = chain.length - 2, a = 1; k >= 0; k--, a++) {
            this.P.push({ e: this.model.entry(chain[k]) ?? root, x: -a * CX, y: 0, h: H, anc: true });
        }
        this.GH = Math.max(y - GAP, H);
    }

    protected nodeHTML(it: Item, c: number, i: number): string {
        if (it.hidden) {
            return '';
        }
        const e = it.e, ign = (e.ignored ? ' ignored' : '') + (this.notes.has(e.path) ? ' has-note' : '') + markClass(this.markers, e.path) + aiClass(this.jobs, e.path) + gitClass(this.git, e.path);
        const mk = markHTML(this.markers, e.path) + aiHTML(this.jobs, e.path);
        const pos = `data-c="${c}" data-i="${i}" data-path="${esc(e.path)}" tabindex="-1" style="left:${it.x}px;top:${it.y}px;height:${it.h}px"`;
        if (it.file) {
            return `<button class="node file${ign}" ${pos}>${fileIcon(15)}<span class="t"><b>${esc(e.name)}</b></span>${diffHTML(this.git, e.path) || `<small class="kind">${esc(kindOf(e.name))}</small>`}${mk}</button>`;
        }
        const isP = c === 0;
        return `<button class="node${isP ? ' parent' : ''}${it.empty ? ' empty' : ''}${ign}" ${pos}>`
            + `${folderIcon()}<span class="t"><b>${esc(e.name)}</b>${it.empty ? '' : `<small>${esc(this.describe(e.path))}</small>`}</span>`
            + `${diffHTML(this.git, e.path, false) || (it.empty ? '<small class="none">empty</small>' : this.countPill(e.path))}${mk}</button>`;
    }

    protected describe(path: string): string {
        const c = this.model.counts(path);
        if (!c) {
            return '…';
        }
        return [c.folders ? `${c.folders} ${c.folders === 1 ? 'folder' : 'folders'}` : '', c.files ? `${c.files} ${c.files === 1 ? 'file' : 'files'}` : '']
            .filter(Boolean).join(' · ') || 'empty';
    }

    /** All visible items inside, folders and files, as a plain number. */
    protected countPill(path: string): string {
        const n = this.model.children(path)?.length ?? 0;
        return n ? `<span class="badge">${n}</span>` : '';
    }

    /** Full redraw of the Folder View. */
    protected draw(): void {
        this.atlas.hideMinimap();
        const g = this.graph;
        g.className = 'sm-graph folder';
        this.GW = CX + W;
        g.style.width = this.GW + 'px';
        g.style.height = this.GH + 'px';
        g.innerHTML = '<div class="lens" aria-hidden="true"></div>'
            + `<svg class="sm-edges kids" width="${this.GW}" height="${this.GH}" aria-hidden="true"><defs><linearGradient id="sm-kfade" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="${H}">`
            + '<stop offset="0" stop-color="rgba(255,255,255,0.05)"/><stop offset=".43" stop-color="rgba(255,255,255,0.22)"/><stop offset=".57" stop-color="rgba(255,255,255,0.22)"/><stop offset="1" stop-color="rgba(255,255,255,0.05)"/></linearGradient></defs><path class="kid"/></svg>'
            + `<svg class="sm-edges st" width="${this.GW}" height="${this.GH}" aria-hidden="true"></svg><div class="sm-nodes"></div>`;
        this.kfade = g.querySelector('#sm-kfade') as SVGLinearGradientElement;
        this.win = { a: 0, b: -1 };
        this.renderNodes(true);
        this.updateChrome();
    }

    /** The children near the screen (all of them for normal folders), and the path. */
    protected renderNodes(force: boolean): void {
        const nodes = this.graph.querySelector('.sm-nodes');
        if (!nodes) {
            return;
        }
        let a = 0, b = this.C.length - 1;
        if (this.C.length > ALL_ROWS) {
            const Ht = this.stage.clientHeight || 800, s = this.cam.s || 1, ty = (Ht / 2) - (H / 2) * s;
            const lo = Math.min(this.slide.x, this.KY), hi = Math.max(this.slide.x, this.KY);
            const y0 = (-Ht - ty) / s - hi, y1 = (2 * Ht - ty) / s - lo;
            if (!force && this.win.b >= this.win.a && this.C[this.win.a].y <= y0 && this.C[this.win.b].y >= y1) {
                return;
            }
            const pad = Ht / s;
            a = this.C.findIndex(c => c.y + c.h >= y0 - pad);
            if (a < 0) {
                a = this.C.length - 1;
            }
            b = a;
            while (b < this.C.length - 1 && this.C[b + 1].y <= y1 + pad) {
                b++;
            }
        } else if (!force && this.win.b === b && this.win.a === 0) {
            return;
        }
        this.win = { a, b };
        const html = this.P.map((p, i) => this.nodeHTML(p, 0, i));
        for (let i = a; i <= b && i < this.C.length; i++) {
            html.push(this.nodeHTML(this.C[i], 1, i));
        }
        nodes.innerHTML = html.join('');
        this.rows = [...nodes.querySelectorAll<HTMLElement>('.node[data-c="1"]')].map(el => {
            const c = this.C[+el.dataset.i!];
            return { b: el, y: c.y + c.h / 2, h: c.h, o: '' };
        });
        this.renderEdges();
        this.applyFocus();
        this.fadeKids();
    }

    protected refreshCounts(): void {
        this.graph.querySelectorAll<HTMLElement>('.sm-nodes .node:not(.file):not(.empty)').forEach(b => {
            const path = b.dataset.path!;
            const small = b.querySelector('.t small');
            if (small) {
                small.textContent = this.describe(path);
            }
            const pill = b.querySelector('.badge');
            const n = this.model.children(path)?.length ?? 0;
            if (this.git.mark(path)) {
                return;
            }
            if (pill) {
                pill.textContent = String(n);
            } else if (n) {
                b.insertAdjacentHTML('beforeend', `<span class="badge">${n}</span>`);
            }
        });
    }

    protected applyFocus(): void {
        for (const r of this.rows) {
            const on = +r.b.dataset.i! === this.fi;
            r.b.classList.toggle('focus', on);
            r.b.setAttribute('aria-current', on ? 'true' : 'false');
        }
    }

    /** Lines: the path line between parents (static), the children's spine and ticks (slide with them), the line into the focused child (on top). */
    protected renderEdges(): void {
        const st: string[] = [], p = this.P[0], py = H / 2;
        const kid = this.graph.querySelector('svg.kids path') as SVGPathElement | null;
        const stEl = this.graph.querySelector('svg.st');
        if (!stEl || !kid) {
            return;
        }
        if (p.hidden) {
            stEl.innerHTML = '';
            kid.setAttribute('d', '');
            return;
        }
        for (const a of this.P) {
            if (a.anc) {
                st.push(`<path class="anc" d="M${a.x + W} ${py}H${a.x + CX}"/>`);
            }
        }
        if (!p.empty && this.C.length) {
            st.push(`<path class="anc" d="M${W} ${py}H${SPINE}"/>`);
            const ys = this.C.map(c => c.y + c.h / 2), y0 = ys[0], yn = ys[ys.length - 1];
            if (ys.length === 1) {
                kid.setAttribute('d', `M${SPINE} ${y0}H${CX}`);
            } else {
                const r = Math.min(R, (yn - y0) / 2);
                const ticks: string[] = [];
                for (let i = Math.max(1, this.win.a); i <= Math.min(ys.length - 2, this.win.b); i++) {
                    ticks.push(`M${SPINE} ${ys[i]}H${CX}`);
                }
                kid.setAttribute('d', `M${CX} ${y0}H${SPINE + r}Q${SPINE} ${y0} ${SPINE} ${y0 + r}V${yn - r}Q${SPINE} ${yn} ${SPINE + r} ${yn}H${CX}${ticks.join('')}`);
            }
            st.push(`<path class="hot" d="M${W} ${py}H${CX}"/>`);
        } else {
            kid.setAttribute('d', '');
        }
        stEl.innerHTML = st.join('');
    }

    /** Like a picker wheel: the row on the path line and its neighbours are full strength, the rest fade with distance. */
    protected fadeKids(): void {
        const mid = H / 2 - this.slide.x;
        if (this.kfade) {
            this.kfade.setAttribute('y1', String(mid - 420));
            this.kfade.setAttribute('y2', String(mid + 420));
        }
        for (const r of this.rows) {
            const o = Math.max(0.38, 1 - Math.max(0, Math.abs(r.y - mid) - 62) / 360).toFixed(2);
            if (o !== r.o) {
                r.o = o;
                r.b.style.opacity = o;
            }
        }
    }

    /** The slide is a critically damped spring: each j/k only moves the target. */
    protected slideTo(target: number, now: boolean): void {
        const sl = this.slide;
        if (now) {
            cancelAnimationFrame(sl.raf);
            sl.raf = 0; sl.x = target; sl.v = 0;
            this.graph.style.setProperty('--ky', target + 'px');
            this.renderNodes(false);
            this.fadeKids();
            return;
        }
        this.renderNodes(false);
        if (sl.raf) {
            return;
        }
        sl.last = performance.now();
        const step = (t: number) => {
            const dt = Math.min(0.034, (t - sl.last) / 1000), w = T.spring;
            sl.last = t;
            sl.v += (-2 * w * sl.v - w * w * (sl.x - this.KY)) * dt;
            sl.x += sl.v * dt;
            if (Math.abs(sl.x - this.KY) < 0.3 && Math.abs(sl.v) < 4) {
                sl.x = this.KY; sl.v = 0; sl.raf = 0;
            } else {
                sl.raf = requestAnimationFrame(step);
            }
            this.graph.style.setProperty('--ky', sl.x + 'px');
            this.fadeKids();
        };
        sl.raf = requestAnimationFrame(step);
    }

    /** The path row stays in the vertical centre; the children column slides so the focused child sits on it. */
    protected drawFocus(pan = true): void {
        const fc = this.C[this.fi];
        this.KY = fc ? H / 2 - (fc.y + fc.h / 2) : 0;
        if (fc && !this.top && this.P[0]) {
            this.lastIn.set(this.P[0].e.path, fc.e.path);
        }
        const lens = this.graph.querySelector('.lens') as HTMLElement | null;
        if (lens) {
            lens.style.display = fc ? '' : 'none';
            if (fc) {
                Object.assign(lens.style, { left: CX - 10 + 'px', top: H / 2 - fc.h / 2 - 8 + 'px', width: W + 20 + 'px', height: fc.h + 16 + 'px' });
            }
        }
        this.camera(pan);
        this.slideTo(this.KY, !pan || this.calm());
        this.applyFocus();
        this.setTitle('Folder View', this.top ? '' : this.P[0].e.path);
    }

    protected camera(animated: boolean): void {
        const Wd = this.stage.clientWidth, Ht = this.stage.clientHeight;
        if (!Wd || !Ht) {
            return;
        }
        const s = Math.max(0.6, Math.min(1, (Wd - 80) / this.GW));
        const tx = Wd * FOCUS.x - (CX + W / 2) * s, ty = Ht / 2 - (H / 2) * s;
        this.graph.style.transition = animated && !this.calm() ? `transform ${T.camera}ms ${EASE}` : 'none';
        this.graph.style.transform = `translate(${tx}px,${ty}px) scale(${s})`;
        if (!animated) {
            void this.graph.offsetWidth;
        }
        this.cam = { s, tx, ty };
    }

    protected layoutChanged(): void {
        if (!this.model.root || this.leaf.isOpen) {
            if (this.model.root) {
                this.fitTitle();
            }
            return;
        }
        if (this.zoom) {
            /* only the width changed (the chat drawer): move the camera, keep the columns */
            if (this.atlas.ZI.length && this.graph.classList.contains('atlas') && this.graph.querySelector('.zcol')) {
                this.atlas.camera(false);
                this.atlas.drawMinimap();
            } else {
                this.atlas.render();
            }
        } else if (this.P.length) {
            this.camera(false);
            this.renderNodes(true);
        }
        this.fitTitle();
    }

    // ------------------------------------------------------------------ chrome

    protected titleSegs: string[] = [];
    /** The path you're at, top left; long paths fold their middle into "…". */
    setTitle(view: string, path: string): void {
        const root = this.model.root?.name ?? '';
        this.titleSegs = [root, ...(path ? path.split('/') : [])];
        const v = view.split(' ')[0].toLowerCase();
        this.lvlEl.querySelectorAll('path').forEach(p => p.classList.toggle('on', p.dataset.v === v));
        this.lvlEl.querySelector('span')!.textContent = view;
        this.fitTitle();
        this.showKeys();
    }

    protected fitTitle(): void {
        const el = this.titleText, segs = this.titleSegs;
        el.textContent = segs.join(' / ');
        el.title = segs.join(' / ');
        const max = this.ignoredBtn.getBoundingClientRect().left - el.getBoundingClientRect().left - 32;
        if (max <= 0) {
            return;
        }
        for (let cut = 1; el.scrollWidth > max && segs.length - cut > 2; cut++) {
            el.textContent = [segs[0], '…', ...segs.slice(cut + 1)].join(' / ');
        }
    }

    protected keysMode = '';
    protected showKeys(): void {
        const m = this.leaf.isOpen ? (this.leaf.inCode ? 'code' : 'tree') : this.zoom ? 'atlas' : 'folder';
        if (m !== this.keysMode) {
            this.keysMode = m;
            this.keysEl.innerHTML = KEYS[m];
        }
    }

    afterFocus(): void { /* notes hook (step 7) */ }

    protected updateChrome(): void {
        const root = this.model.root;
        this.host.classList.toggle('no-project', !root);
        if (!root) {
            this.titleText.textContent = '';
        }
        this.ignoredBtn.textContent = this.model.showIgnored ? 'Ignored shown' : 'Ignored hidden';
        this.ignoredBtn.classList.toggle('on', this.model.showIgnored);
    }

    protected toggleIgnored(): void {
        this.model.showIgnored = !this.model.showIgnored;
        this.flash(this.model.showIgnored ? 'Showing ignored files' : 'Hiding ignored files');
        this.updateChrome();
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
        if (b?.dataset.uri) {
            this.workspaceService.open(new URI(b.dataset.uri));
        } else if (b?.dataset.open) {
            this.commands.executeCommand(isOSX ? 'workspace:open' : 'workspace:openFolder');
        }
    }

    // ------------------------------------------------------------------ keys

    /** Handles a key for the views (not typed into a text field). Returns true when it was used. */
    keyEvent(event: KeyboardEvent, jUp: boolean): boolean {
        this.jUp = jUp;
        if (!this.model.root) {
            return false;
        }
        const ctrl = event.ctrlKey && !event.metaKey && !event.altKey;
        const k0 = event.key.length === 1 ? event.key.toLowerCase() : event.key;
        if (ctrl && k0 === 'o') {
            this.pressKey('^o');
            this.back();
            return true;
        }
        if (ctrl && k0 === 'i') {
            this.pressKey('^i');
            this.forward();
            return true;
        }
        if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
            /* only ⌃O / ⌃I walk the jump list; Tab stays in the map */
            return true;
        }
        if ((isOSX ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && k0 === 'n') {
            this.pressKey('n');
            this.noteKey();
            return true;
        }
        if (event.metaKey || event.ctrlKey || event.altKey) {
            return false;
        }
        let k = k0;
        if (!jUp && (k === 'j' || k === 'k')) {
            k = k === 'j' ? 'k' : 'j';
        }
        if (k === '.') {
            this.pressKey('.');
            this.toggleIgnored();
            return true;
        }
        if (k === 'd' || k === 'f') {
            this.pressKey(k);
            k === 'd' ? this.keyD() : this.keyF();
            return true;
        }
        if (event.shiftKey && this.leaf.isOpen && ['h', 'j', 'k', 'l'].includes(k)) {
            this.pressKey(k.toUpperCase());
            return this.leaf.scrollKey(k, event);
        }
        if (!['h', 'j', 'k', 'l'].includes(k) || event.shiftKey) {
            return k === ' ';
        }
        this.pressKey(k);
        if (this.leaf.isOpen) {
            if (k === 'h') {
                this.flash('D Folder View · DD Atlas View');
                return true;
            }
            return this.leaf.key(k);
        }
        if (this.zoom) {
            const hint = this.atlas.key(k);
            if (hint) {
                this.flash(hint);
            }
            return true;
        }
        this.go(k);
        return true;
    }

    /** F: one view in. On a file in the Atlas it waits a moment for a second F (straight to the File View). */
    protected keyF(): void {
        if (this.leaf.isOpen) {
            return;
        }
        if (this.zoom) {
            const it = this.atlas.focused;
            if (!it) {
                return;
            }
            if (this.fWait) {
                window.clearTimeout(this.fWait);
                this.fWait = 0;
                this.zoomTo(it.path, true);
                return;
            }
            if (it.file) {
                this.fWait = window.setTimeout(() => {
                    this.fWait = 0;
                    if (this.zoom) {
                        this.zoomTo(this.atlas.focused!.path, false);
                    }
                }, D_WAIT);
                return;
            }
            this.zoomTo(it.path, false);
            return;
        }
        /* a second F just after the Atlas -> Folder View dive started: the file straight away */
        const it = this.C[this.fi];
        if (it?.file) {
            this.openFile(it.e, this.graphRects());
        } else {
            this.flash('Already in the Folder View · F on a file opens it');
        }
    }

    /** D: one view out. In the File View it waits a moment for a second D (straight to the Atlas). */
    protected keyD(): void {
        if (this.leaf.isOpen) {
            if (this.leaf.inCode) {
                return;
            }
            if (this.dWait) {
                window.clearTimeout(this.dWait);
                this.dWait = 0;
                this.leafToAtlas();
                return;
            }
            this.dWait = window.setTimeout(() => {
                this.dWait = 0;
                if (this.leaf.isOpen && !this.leaf.inCode) {
                    this.leaf.close();
                }
            }, D_WAIT);
            return;
        }
        if (this.zoom) {
            this.flash('Already showing the whole project');
            return;
        }
        this.zoomOut();
    }

    protected go(k: string): void {
        if (k === 'j' || k === 'k') {
            const n = this.fi + (k === 'j' ? -1 : 1);
            if (n >= 0 && n < this.C.length && !this.top) {
                this.fi = n;
                this.drawFocus();
            }
            return;
        }
        if (k === 'l') {
            const it = this.C[this.fi];
            if (!it) {
                return;
            }
            if (it.file) {
                this.flash('F File View');
                return;
            }
            this.deeper(it);
            return;
        }
        this.up();
    }

    protected async deeper(it: Item): Promise<void> {
        const kids = await this.model.ensureFolder(it.e);
        if (!kids.length) {
            this.flash(`${it.e.name} is empty`);
            return;
        }
        this.mark();
        const was = this.pathSnap();
        if (this.top) {
            this.top = false;
        } else {
            this.trail.push(it.e.path);
        }
        this.layout();
        const back = this.C.findIndex(c => c.e.path === this.lastIn.get(this.P[0].e.path));
        this.fi = back >= 0 ? back : this.C.length > 2 ? 1 : 0;
        this.draw();
        this.drawFocus(false);
        this.pathMove(was, undefined);
        this.prefetch();
    }

    protected up(): void {
        if (this.top) {
            this.flash('Already at the top folder');
            return;
        }
        this.mark();
        const was = this.pathSnap();
        if (!this.trail.length) {
            this.top = true;
            this.layout();
            this.fi = 0;
            this.draw();
            this.drawFocus(false);
            this.pathMove(was, '');
            return;
        }
        const back = this.trail.pop()!;
        this.layout();
        this.fi = Math.max(0, this.C.findIndex(c => c.e.path === back));
        this.draw();
        this.drawFocus(false);
        this.pathMove(was, back);
    }

    /** Click a folder on the path: up to it, focused on the folder you came through. */
    protected jumpUp(k: number): void {
        this.mark();
        const back = this.P[k - 1].e.path, was = this.pathSnap();
        this.trail = this.trail.slice(0, this.trail.length - k);
        this.layout();
        this.fi = Math.max(0, this.C.findIndex(c => c.e.path === back));
        this.draw();
        this.drawFocus(false);
        this.pathMove(was, back);
    }

    protected onClick(e: MouseEvent): void {
        this.focusHost();
        if (this.zoom) {
            this.atlas.clickAt(e.target as HTMLElement);
            return;
        }
        const b = (e.target as HTMLElement).closest('.node') as HTMLElement | null;
        if (!b) {
            return;
        }
        const c = +b.dataset.c!, i = +b.dataset.i!;
        if (c === 0) {
            if (this.P[i]?.anc) {
                this.jumpUp(i);
            } else {
                this.up();
            }
            return;
        }
        this.fi = i;
        this.drawFocus();
    }

    protected nodeEl(i: number): HTMLElement | undefined {
        return this.graph.querySelector(`.node[data-c="1"][data-i="${i}"]`) as HTMLElement ?? undefined;
    }

    protected pressKey(k: string): void {
        this.keysEl.querySelectorAll(`[data-k="${k}"]`).forEach(b => {
            b.classList.add('hit');
            window.setTimeout(() => b.classList.remove('hit'), 140);
        });
    }

    protected flashTimer: number | undefined;
    protected flashSwap: number | undefined;
    /** A hint toast; a new hint while one is up dips out, swaps its text and fades back. */
    flash(msg: string): void {
        const t = this.toastEl;
        window.clearTimeout(this.flashSwap);
        if (t.classList.contains('show') && t.textContent !== msg && !this.calm()) {
            t.animate([{ opacity: 1 }, { opacity: 0, offset: 0.4 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], { duration: 320, easing: 'ease-in-out' });
            this.flashSwap = window.setTimeout(() => t.textContent = msg, 140);
        } else {
            t.textContent = msg;
        }
        t.classList.add('show');
        window.clearTimeout(this.flashTimer);
        this.flashTimer = window.setTimeout(() => t.classList.remove('show'), this.leaf.isOpen ? 1800 : T.toast);
    }

    protected status(msg: string): void {
        this.statusEl.textContent = msg;
        this.statusEl.classList.toggle('show', !!msg);
    }

    // ------------------------------------------------------------------ Folder View motion

    protected pathSnap(): Snap | undefined {
        if (this.calm() || this.zoom) {
            return undefined;
        }
        const rects = new Map<string, DOMRect>(), fills = new Map<string, [string, string]>();
        this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => {
            rects.set(b.dataset.path!, b.getBoundingClientRect());
            const cs = getComputedStyle(b);
            fills.set(b.dataset.path!, [cs.backgroundColor, cs.color]);
        });
        return { rects, fills, ghost: this.makeGhost() };
    }

    protected makeGhost(): HTMLElement | undefined {
        if (this.calm()) {
            return undefined;
        }
        const g = this.graph.cloneNode(true) as HTMLElement;
        g.classList.add('ghost');
        g.setAttribute('aria-hidden', 'true');
        g.querySelector('#sm-kfade')?.removeAttribute('id');
        this.stage.appendChild(g);
        return g;
    }

    /** Going deeper glides into a new area; `backTo` set = going back up, a return to an existing place. */
    protected pathMove(was: Snap | undefined, backTo: string | undefined): void {
        if (!was) {
            return;
        }
        const back = backTo !== undefined;
        this.fillMove(was, back ? T.pathBack : T.layerMove);
        if (back) {
            this.pathBack(was, backTo!);
            return;
        }
        const { rects, ghost } = was, now = new Set<string>();
        this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => now.add(b.dataset.path!));
        if (ghost) {
            ghost.querySelectorAll<HTMLElement>('.node').forEach(b => now.has(b.dataset.path!) && b.remove());
            ghost.querySelectorAll('svg, .lens').forEach(s => s.remove());
            ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease-out', fill: 'forwards' }).onfinish = () => ghost.remove();
            window.setTimeout(() => ghost.remove(), 400);
        }
        const s = this.cam.s || 1, opt = { duration: T.layerMove, easing: EASE };
        const fadeIn = { duration: T.nodeIn, delay: T.nodeDelay, easing: 'ease-out', fill: 'backwards' as FillMode };
        this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => {
            const r0 = rects.get(b.dataset.path!), r1 = b.getBoundingClientRect();
            if (r0) {
                b.animate([{ transform: this.from(r0, r1, s) }, { transform: 'none' }], opt);
            } else {
                b.animate([{ opacity: 0 }, { opacity: b.style.opacity || 1 }], fadeIn);
            }
        });
        this.graph.querySelector('svg.kids')?.animate([{ opacity: 0 }, { opacity: 1 }], fadeIn);
        this.graph.querySelector('.lens')?.animate([{ opacity: 0 }, { opacity: 1 }], fadeIn);
        /* lines between path nodes move with them; the line into the new focused child appears in place */
        const p0 = this.graph.querySelector<HTMLElement>('.node[data-c="0"][data-i="0"]'), a0 = p0 && rects.get(p0.dataset.path!), b0 = p0?.getBoundingClientRect();
        const st = this.graph.querySelector('svg.st');
        if (a0 && b0 && st) {
            const tr = `translate(${(a0.left - b0.left) / s}px,${(a0.top + a0.height / 2 - b0.top - b0.height / 2) / s}px)`;
            st.querySelectorAll('.anc').forEach(el => el.animate([{ transform: tr }, { transform: 'none' }], opt));
            st.querySelectorAll('.hot').forEach(el => el.animate([{ opacity: 0 }, { opacity: 1 }], fadeIn));
        }
    }

    protected from(a: DOMRect, r: DOMRect, s: number): string {
        return `translate(${(a.left + a.width / 2 - r.left - r.width / 2) / s}px,${(a.top + a.height / 2 - r.top - r.height / 2) / s}px) scale(${a.width / r.width},${a.height / r.height})`;
    }

    /** Back up: the whole scene pans back as one piece, following the folder you came from into its slot. */
    protected pathBack(was: Snap, backTo: string): void {
        const { rects, ghost } = was, s = this.cam.s || 1, opt = { duration: T.pathBack, easing: SLOW };
        const me = [...this.graph.querySelectorAll<HTMLElement>('.node')].find(b => b.dataset.path === backTo);
        const r0 = rects.get(backTo), r1 = me?.getBoundingClientRect();
        const px = r0 && r1 ? (r0.left + r0.width / 2) - (r1.left + r1.width / 2) : 0, py = r0 && r1 ? (r0.top + r0.height / 2) - (r1.top + r1.height / 2) : 0;
        if (ghost) {
            const now = new Set([...this.graph.querySelectorAll<HTMLElement>('.node')].map(b => b.dataset.path));
            ghost.querySelectorAll<HTMLElement>('.node').forEach(b => now.has(b.dataset.path) && b.remove());
            ghost.querySelectorAll('.lens').forEach(l => l.remove());
            const cur = ghost.style.transform;
            ghost.animate([{ opacity: 1, transform: cur }, { opacity: 0, transform: `translate(${-px}px,${-py}px) ${cur}` }], { ...opt, fill: 'forwards' }).onfinish = () => ghost.remove();
            window.setTimeout(() => ghost.remove(), T.pathBack + 100);
        }
        const pan = `translate(${px / s}px,${py / s}px)`;
        this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => {
            const a = rects.get(b.dataset.path!), r = b.getBoundingClientRect();
            if (a) {
                b.animate([{ transform: this.from(a, r, s) }, { transform: 'none' }], opt);
            } else {
                b.animate([{ transform: pan, opacity: 0 }, { opacity: 0, offset: 0.35 }, { transform: 'none', opacity: b.style.opacity || 1 }], opt);
            }
        });
        this.graph.querySelector('svg.st')?.animate([{ transform: pan }, { transform: 'none' }], opt);
        this.graph.querySelector('svg.kids')?.animate([{ transform: pan, opacity: 0 }, { opacity: 0, offset: 0.35 }, { transform: 'none', opacity: 1 }], opt);
        this.graph.querySelector('.lens')?.animate([{ opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: 1 }], opt);
    }

    /** A folder that turns from child to parent (or back) fades its fill as it moves. */
    protected fillMove(was: Snap, ms: number): void {
        this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => {
            const f = was.fills.get(b.dataset.path!);
            if (!f) {
                return;
            }
            const cs = getComputedStyle(b);
            if (f[0] === cs.backgroundColor) {
                return;
            }
            b.animate([{ backgroundColor: f[0], color: f[1] }, { backgroundColor: cs.backgroundColor, color: cs.color }], { duration: ms, easing: SLOW });
            b.querySelectorAll('small, svg').forEach(el => el.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: ms, easing: 'ease' }));
        });
    }

    /** Inside the Folder View, glide to the folder that holds `path`, focused on it. */
    protected folderAt(path: string): void {
        const parts = path ? path.split('/') : [], nt = parts.slice(0, -1).map((_, k) => parts.slice(0, k + 1).join('/'));
        if (!!path === !this.top && nt.join('|') === this.trail.join('|')) {
            const ci = this.C.findIndex(c => c.e.path === path);
            if (ci >= 0) {
                this.fi = ci;
                this.drawFocus();
            }
            return;
        }
        const was = this.pathSnap();
        this.top = !path;
        this.trail = nt;
        this.layout();
        this.fi = Math.max(0, this.C.findIndex(c => c.e.path === path));
        this.draw();
        this.drawFocus(false);
        this.pathMove(was, path ? parentOf(path) : '');
    }

    /** Lays out the Folder View on `path` (no motion), loading what it needs. */
    protected async setFolderTo(path: string): Promise<void> {
        const parts = path ? path.split('/') : [];
        this.top = !path;
        this.trail = parts.slice(0, -1).map((_, k) => parts.slice(0, k + 1).join('/'));
        const dir = this.model.entry(parentOf(path));
        if (dir && path) {
            await this.model.ensureFolder(dir);
        }
        this.layout();
        this.fi = Math.max(0, this.C.findIndex(c => c.e.path === path));
    }

    // ------------------------------------------------------------------ Atlas <-> Folder View: a move on the z axis

    protected focusPt(): { x: number; y: number } {
        const el = this.graph.querySelector(this.zoom ? '.znode.focus' : '.node.focus'), sr = this.stage.getBoundingClientRect();
        if (!el) {
            return { x: sr.width / 2, y: sr.height / 2 };
        }
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2 - sr.left, y: r.top + r.height / 2 - sr.top };
    }

    /** The transform that scales the view by k around screen point a, then shifts it by d. */
    protected aroundPt(base: string, a: { x: number; y: number }, k: number, d: { x: number; y: number }): string {
        const m = new DOMMatrix(base || 'none');
        return `translate(${a.x + d.x + k * (m.e - a.x)}px,${a.y + d.y + k * (m.f - a.y)}px) scale(${k * m.a})`;
    }

    /** The view as it is on screen right now, even mid-move, as a ghost to fly through. */
    protected leave(src: HTMLElement = this.graph, at?: { x: number; y: number }): Leave | undefined {
        if (this.calm()) {
            return undefined;
        }
        const from = at ?? this.focusPt();
        const ghost = src.cloneNode(true) as HTMLElement;
        const live = [src, ...src.querySelectorAll<HTMLElement>('*')], copy = [ghost, ...ghost.querySelectorAll<HTMLElement>('*')];
        live.forEach((el, i) => {
            if (!el.getAnimations().length || !copy[i]) {
                return;
            }
            const cs = getComputedStyle(el);
            Object.assign(copy[i].style, { transform: cs.transform === 'none' ? '' : cs.transform, opacity: cs.opacity });
            el.getAnimations().forEach(a => a.cancel());
        });
        ghost.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
        ghost.classList.add('ghost', 'zghost');
        ghost.style.transition = 'none';
        this.mainEl.querySelectorAll('.ghost').forEach(g => g.remove());
        if (src === this.graph) {
            this.stage.appendChild(ghost);
        } else {
            ghost.style.transformOrigin = '0 0';
            ghost.style.pointerEvents = 'none';
            this.mainEl.appendChild(ghost);
        }
        return { ghost, from };
    }

    protected arrive(lv: Leave | undefined, dir: 'out' | 'in', target: HTMLElement = this.graph, at?: { x: number; y: number }): void {
        if (!lv) {
            return;
        }
        const to = at ?? this.focusPt(), opt = { duration: T.zDive, easing: SLOW };
        const d = { x: to.x - lv.from.x, y: to.y - lv.from.y }, back = { x: -d.x, y: -d.y };
        const g = lv.ghost, gb = g.style.transform, nb = target.style.transform;
        const kg = dir === 'out' ? T.zFar : T.zNear, kn = dir === 'out' ? T.zNear : T.zFar;
        g.animate([{ transform: gb, opacity: g.style.opacity || 1 }, { opacity: 0, offset: 0.45 }, { transform: this.aroundPt(gb, lv.from, kg, d), opacity: 0 }], { ...opt, fill: 'forwards' }).onfinish = () => g.remove();
        window.setTimeout(() => g.remove(), T.zDive + 100);
        const arr = target.animate([{ transform: this.aroundPt(nb, to, kn, back), opacity: 0 }, { opacity: 0, offset: 0.3 }, { transform: nb || 'none', opacity: 1 }], opt);
        this.fly = dir === 'in' ? { lv, arr, at: performance.now() } : undefined;
    }

    /** D: out to the Atlas View, on the item you were on. */
    protected zoomOut(given?: Leave, at?: string): void {
        const path = at ?? this.here().path;
        if (!given) {
            this.mark();
        }
        const lv = given ?? this.leave();
        cancelAnimationFrame(this.slide.raf);
        this.slide.raf = 0;
        this.zoom = true;
        this.atlas.build();
        this.atlasCount = 0;
        this.atlas.zf = Math.max(0, this.atlas.indexOf(path));
        if (path === '' && this.atlas.ZI[0]?.kids.length) {
            this.atlas.zf = 0;
        }
        this.atlas.render();
        this.arrive(lv, 'out');
        this.model.loadTree().catch(() => undefined);
    }

    /** F: into the Folder View on `path`; `openIt` = F F on a file, straight on into the File View. */
    protected async zoomTo(path: string, openIt: boolean): Promise<void> {
        this.mark();
        const lv = this.leave();
        this.atlas.stop();
        this.zoom = false;
        await this.setFolderTo(path);
        this.draw();
        this.drawFocus(false);
        const it = this.C[this.fi];
        if (openIt && it?.file) {
            /* F F: the File View itself comes in; the Folder View is never shown */
            this.jbusy = true;
            try {
                this.openFile(it.e);
            } finally {
                this.jbusy = false;
            }
            this.arrive(lv, 'in', this.leaf.el, this.leaf.focusPoint());
            return;
        }
        this.arrive(lv, 'in');
        this.prefetch();
    }

    /** D D: the File View, exactly as it looks, dives out while the Atlas comes in. */
    protected leafToAtlas(): void {
        const path = this.leaf.current?.path ?? '';
        this.mark();
        const lv = this.leave(this.leaf.el, this.leaf.focusPoint());
        this.landing = false;
        this.leaf.close(false);
        this.zoomOut(lv, path);
    }

    // ------------------------------------------------------------------ jump list

    protected here(): Place {
        if (this.leaf.isOpen) {
            const c = this.leaf.codePlace;
            return c ? { v: 'code', path: c.path, line: c.line, column: c.column } : { v: 'file', path: this.leaf.current?.path ?? '' };
        }
        if (this.zoom) {
            return { v: 'atlas', path: this.atlas.focused?.path ?? '' };
        }
        return { v: 'folder', path: this.top ? '' : (this.C[this.fi] ?? this.P[0])?.e.path ?? '' };
    }

    /** Before every jump the place you leave is saved; a new jump after going back drops the places ahead. */
    mark(): void {
        if (this.jbusy || !this.model.root) {
            return;
        }
        this.pushPlace(this.here());
    }

    protected same(a: Place | undefined, b: Place): boolean {
        return !!a && a.v === b.v && a.path === b.path && a.line === b.line && a.column === b.column;
    }

    /** Saves a place in the jump list (also vim's own jumps in the code: one list for the whole app). */
    protected pushPlace(h: Place): void {
        if (this.jbusy) {
            return;
        }
        this.jl = this.jl.slice(0, this.ji);
        if (!this.same(this.jl[this.jl.length - 1], h)) {
            this.jl.push(h);
        }
        if (this.jl.length > 100) {
            this.jl.shift();
        }
        this.ji = this.jl.length;
    }

    protected back(): void {
        if (this.ji === this.jl.length) {
            const h = this.here();
            if (!this.same(this.jl[this.jl.length - 1], h)) {
                this.jl.push(h);
            }
            this.ji = this.jl.length - 1;
        }
        if (this.ji <= 0) {
            this.flash('No earlier place');
            return;
        }
        this.goPlace(this.jl[--this.ji]);
    }

    protected forward(): void {
        if (this.ji >= this.jl.length - 1) {
            this.flash('No later place');
            return;
        }
        this.goPlace(this.jl[++this.ji]);
    }

    /** gd: a jump like any other, so ⌃O comes back to the exact place you left, even from another file. */
    protected async goDefinition(to: { uri: string; line: number; column: number }): Promise<void> {
        const root = this.model.root;
        const rel = root && root.uri.path.relative(new URI(to.uri).path);
        if (!root || rel === undefined) {
            this.flash('The definition is outside this project');
            return;
        }
        const path = rel.toString();
        const entry = await this.entryAt(path);
        if (!entry) {
            this.flash(`The definition is in ${path}, which isn't on the map`);
            return;
        }
        this.mark();
        await this.goPlace({ v: 'code', path, line: to.line, column: to.column });
    }

    /** ⌘P: a file picked from the search, as a jump (⌃O comes back); with a line, straight into the code there. */
    async openFound(uri: URI, at?: { line: number; column: number }): Promise<void> {
        const root = this.model.root;
        const rel = root && root.uri.path.relative(uri.path);
        if (!root || rel === undefined) {
            this.flash('That file is outside this project');
            return;
        }
        const path = rel.toString();
        const entry = await this.entryAt(path);
        if (!entry) {
            this.flash(`${path} isn't on the map`);
            return;
        }
        this.mark();
        await this.goPlace(at ? { v: 'code', path, line: at.line, column: at.column } : { v: 'file', path });
    }

    /** The entry at a path, reading the folders on the way if they haven't been read yet. */
    protected async entryAt(path: string): Promise<MapEntry | undefined> {
        const parts = path.split('/');
        let dir = this.model.root;
        for (let i = 0; dir && i < parts.length; i++) {
            await this.model.ensureFolder(dir);
            dir = this.model.entry(parts.slice(0, i + 1).join('/'));
        }
        return dir;
    }

    /** Goes to a saved place with the same moves as going there by hand. */
    protected async goPlace(to: Place): Promise<void> {
        this.jbusy = true;
        try {
            const label = { atlas: 'Atlas', file: 'File', folder: 'Folder', code: 'Code' }[to.v];
            this.flash(`${label} · ${to.path || this.model.root?.name}${to.line ? ` · line ${to.line}` : ''}`);
            const entry = this.model.entry(to.path);
            if (to.v === 'code') {
                if (!entry) {
                    return;
                }
                if (!this.leaf.isOpen) {
                    if (this.zoom) {
                        await this.zoomTo(to.path, true);
                    } else {
                        await this.setFolderTo(to.path);
                        this.draw();
                        this.drawFocus(false);
                        this.openFile(entry, this.graphRects());
                    }
                }
                await this.leaf.goCode(entry, to.line ?? 1, to.column ?? 1);
                return;
            }
            if (to.v === 'file') {
                if (!entry) {
                    return;
                }
                if (this.leaf.isOpen) {
                    this.leaf.open(entry);
                    return;
                }
                if (this.zoom) {
                    await this.zoomTo(to.path, true);
                    return;
                }
                if (this.C.some(c => c.e.path === to.path)) {
                    this.fi = this.C.findIndex(c => c.e.path === to.path);
                    this.drawFocus(false);
                } else {
                    await this.setFolderTo(to.path);
                    this.draw();
                    this.drawFocus(false);
                }
                this.openFile(entry, this.graphRects());
                return;
            }
            if (this.leaf.isOpen) {
                this.closing = to;
                this.leaf.close();
                return;
            }
            this.goView(to);
        } finally {
            this.jbusy = false;
        }
    }

    /** a place to land on once the open file has closed (a jump out of the File View) */
    protected closing: Place | undefined;

    protected goView(to: Place): void {
        if (to.v === 'atlas') {
            if (!this.zoom) {
                const was = this.jbusy;
                this.jbusy = true;
                this.zoomOut();
                this.jbusy = was;
                const i = this.atlas.indexOf(to.path);
                if (i >= 0 && i !== this.atlas.zf) {
                    this.atlas.zf = i;
                    this.atlas.focus(false);
                }
                return;
            }
            const i = this.atlas.indexOf(to.path);
            if (i >= 0) {
                this.atlas.zf = i;
                this.atlas.focus();
            }
            return;
        }
        if (this.zoom) {
            const was = this.jbusy;
            this.jbusy = true;
            this.zoomTo(to.path, false).finally(() => this.jbusy = was);
            return;
        }
        this.folderAt(to.path);
    }

    // ------------------------------------------------------------------ the File View (the leaf)

    // ------------------------------------------------------------------ notes

    /** ⌘N on the focused node (Atlas, Folder View) or the focused item of the File View's tree. */
    protected noteKey(): void {
        if (this.noteBox.isOpen) {
            this.noteBox.close();
            return;
        }
        let entry: MapEntry | undefined, rect: DOMRect | undefined;
        if (this.leaf.isOpen) {
            entry = this.leaf.current;
            rect = this.leaf.itemRect();
        } else if (this.zoom) {
            const f = this.atlas.focused;
            entry = f && this.model.entry(f.path);
            rect = this.atlas.focusRect();
        } else if (!this.top || this.C.length) {
            const it = this.C[this.fi] ?? this.P[0];
            entry = it?.e;
            rect = this.nodeEl(this.fi)?.getBoundingClientRect();
        }
        if (!entry || !rect) {
            this.flash('Nothing here to note');
            return;
        }
        const e = entry, was = this.notes.get(e.path, e.isDir);
        this.noteBox.open({
            what: e.path ? e.name : this.model.root?.name ?? '',
            text: was,
            done: async text => {
                this.focusHost();
                if (text.trim() === was.trim()) {
                    return;
                }
                await this.notes.set(e.path, e.isDir, text);
                this.flash(!text.trim() ? 'Note deleted' : was ? 'Note saved' : 'Note added');
            }
        });
        this.noteBox.placeBy(rect);
    }

    // ------------------------------------------------------------------ markers

    /**
     * ⌘M (picker) and ⇧⌘M (legend), and every key while either is open.
     * Sees keys typed in text fields too (the picker's name field, the code).
     */
    markerKey(event: KeyboardEvent, jUp: boolean): boolean {
        this.jUp = jUp;
        if (this.picker?.isOpen) {
            return this.picker.key(event);
        }
        if (this.legend?.isActive) {
            return this.legend.key(event);
        }
        const pick = isPickKey(event), leg = isLegendKey(event);
        if ((!pick && !leg) || !this.model.root || this.noteBox.isOpen) {
            return false;
        }
        this.pressKey('m');
        if (this.leaf.inCode) {
            this.flash('Markers go on nodes · h at the line start back to the tree');
            return true;
        }
        if (leg) {
            if (!this.legend.enter()) {
                this.flash(`No markers yet · ${isOSX ? '⌘M' : 'Ctrl+M'} on a node to add one`);
            }
            return true;
        }
        const t = this.pickTarget();
        if (!t) {
            this.flash('Nothing here to mark');
            return true;
        }
        if (this.markers.inUse().length < this.markers.markers.length) {
            this.ai.warmMarkerName();
        }
        this.picker.open(t);
        return true;
    }

    /** The focused node: Atlas, Folder View, or the File View's tree. */
    protected pickTarget(): PickTarget | undefined {
        let entry: MapEntry | undefined, rect: DOMRect | undefined;
        if (this.leaf.isOpen) {
            entry = this.leaf.current;
            rect = this.leaf.itemRect();
        } else if (this.zoom) {
            const f = this.atlas.focused;
            entry = f && this.model.entry(f.path);
            rect = this.atlas.focusRect();
        } else if (!this.top || this.C.length) {
            const it = this.C[this.fi] ?? this.P[0];
            entry = it?.e;
            rect = this.nodeEl(this.fi)?.getBoundingClientRect();
        }
        if (!entry) {
            return undefined;
        }
        return { path: entry.path, dir: entry.isDir, label: entry.path ? entry.name + (entry.isDir ? '/' : '') : (this.model.root?.name ?? '') + '/', rect };
    }

    protected suggestName(t: PickTarget): Promise<string | undefined> {
        const kids = t.dir ? (this.model.children(t.path) ?? []).slice(0, 30).map(e => e.name + (e.isDir ? '/' : '')) : [];
        return this.ai.suggestMarkerName(t.path, t.dir, kids, this.markers.inUse().map(m => m.name!));
    }

    /** The AI's state on a node changed: every view's node follows, without a redraw. */
    protected markAi(path: string): void {
        this.graph?.querySelectorAll<HTMLElement>('.node[data-path]').forEach(b => {
            if (b.dataset.path === path) {
                refreshAi(this.jobs, b, path);
            }
        });
        this.atlas.markAi(path);
        this.leaf.aiChanged(path);
    }

    /** Git changed: every view's nodes show the new numbers, words and ghosts, without a redraw. */
    protected markGit(): void {
        if (!this.zoom) {
            this.graph?.querySelectorAll<HTMLElement>('.node[data-path]').forEach(b => {
                const path = b.dataset.path!, file = b.classList.contains('file');
                if (b.classList.contains('empty')) {
                    return;
                }
                refreshGit(this.git, b, path, file, file ? `<small class="kind">${esc(kindOf(path.slice(path.lastIndexOf('/') + 1)))}</small>` : this.countPill(path));
            });
        }
        this.atlas.markGit();
        this.leaf.gitChanged();
    }

    // ------------------------------------------------------------------ ⌘I on a node (the box lives in node-ai-box.ts)

    /** The focused node for ⌘I: Atlas, Folder View, or the File View's tree. */
    nodeTarget(): PickTarget | undefined {
        return this.pickTarget();
    }

    /** Something else has the keys (the code, a note, the marker picker or legend): ⌘I on a node waits. */
    get nodeAiBlocked(): boolean {
        return !this.model.root || this.leaf.inCode || this.noteBox.isOpen || !!this.picker?.isOpen || !!this.legend?.isActive;
    }

    /** The views' area, where the box sits. */
    get mainArea(): HTMLElement {
        return this.mainEl;
    }

    /**
     * Moves the focus spot across the screen (0.5 the middle, 0.3 to make room for the box), in the
     * Atlas and the Folder View. Returns how long the move takes; the File View's tree already sits at the left.
     */
    shiftFocus(x: number): number {
        if (this.leaf.isOpen || FOCUS.x === x) {
            FOCUS.x = x;
            return 0;
        }
        FOCUS.x = x;
        if (this.zoom) {
            this.atlas.camera(true);
        } else if (this.P.length) {
            this.camera(true);
        } else {
            return 0;
        }
        if (this.calm()) {
            return 0;
        }
        /* quicker than a normal camera move */
        this.graph.style.transition = `transform ${NODE_AI_SHIFT}ms cubic-bezier(.3,.1,.2,1)`;
        return NODE_AI_SHIFT;
    }

    /** Markers changed: every view's marks follow, without a redraw. */
    protected markMarkers(): void {
        this.graph?.querySelectorAll<HTMLElement>('.node[data-path]').forEach(b => refreshMarks(this.markers, b, b.dataset.path!));
        this.atlas.markMarkers();
        this.leaf.marksChanged();
    }

    noted(path: string): boolean {
        return this.notes.has(path);
    }

    /** Notes changed: every view's marks follow. */
    protected markNotes(): void {
        this.graph.querySelectorAll<HTMLElement>('.node[data-path]').forEach(b => b.classList.toggle('has-note', this.notes.has(b.dataset.path!)));
        this.atlas.markNotes();
        this.leaf.notesChanged();
    }

    /** Where the Folder View's nodes are on screen, by path. */
    protected graphRects(): Rects {
        const r: Rects = new Map();
        if (!this.zoom) {
            this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => r.set(b.dataset.path!, b.getBoundingClientRect()));
        }
        return r;
    }

    /** Opens a file: the Folder View steps aside, the File View takes over. */
    openFile(entry: MapEntry, from?: Rects): void {
        if (!this.leaf.isOpen) {
            this.mark();
            if (this.zoom) {
                /* opened while in the Atlas (a jump): closing lands in the Folder View */
                this.atlas.stop();
                this.zoom = false;
                this.setFolderTo(entry.path).then(() => { this.draw(); this.drawFocus(false); });
            }
        }
        this.host.classList.add('leafing');
        this.leaf.open(entry, from);
        this.setTitle('File View', entry.path);
    }

    /** false while D D dives out: the Folder View is never drawn */
    protected landing = true;

    protected async leafClosed({ path, rects, enter, file }: LeafClose): Promise<void> {
        this.host.classList.remove('leafing');
        this.focusHost();
        if (!this.landing) {
            this.landing = true;
            return;
        }
        const to = this.closing;
        this.closing = undefined;
        if (!this.jbusy) {
            this.mark2(file ?? path);
        }
        this.zoom = false;
        if (enter !== undefined) {
            /* l on a folder of the tree: into it in the Folder View; the folder becomes the parent,
               "Open in Folder View" turns into the child you land on */
            const e = this.model.entry(enter);
            if (e) {
                await this.model.ensureFolder(e);
            }
            const parts = enter.split('/');
            this.top = false;
            this.trail = parts.map((_, k) => parts.slice(0, k + 1).join('/'));
            this.layout();
            const back = this.C.findIndex(c => c.e.path === this.lastIn.get(enter));
            this.fi = back >= 0 ? back : this.C.length > 2 ? 1 : 0;
            this.draw();
            this.drawFocus(false);
            const lgo = rects.get(LGO);
            if (lgo && this.C[this.fi]) {
                rects.set(this.C[this.fi].e.path, lgo);
            }
            this.arriveFromLeaf(rects);
            this.prefetch();
            return;
        }
        /* land on the item in the Folder View, moving to its folder if it was opened from elsewhere */
        if (!this.C.some(c => c.e.path === path) || this.top) {
            await this.setFolderTo(path);
        }
        this.fi = Math.max(0, this.C.findIndex(c => c.e.path === path));
        this.draw();
        this.drawFocus(false);
        if (to) {
            this.jbusy = true;
            try {
                this.goView(to);
            } finally {
                this.jbusy = false;
            }
            return;
        }
        this.arriveFromLeaf(rects);
    }

    /** Closing the file is a jump: the file is the place you leave. */
    protected mark2(path: string): void {
        this.pushPlace({ v: 'file', path });
    }

    /** The items glide back to their places; the rest fades in after the first third. */
    protected arriveFromLeaf(rects: Rects): void {
        if (this.calm()) {
            return;
        }
        const opt = { duration: T.pathBack, easing: SLOW }, s = this.cam.s || 1;
        const late = (el: Element) => el.animate([{ opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: (el as HTMLElement).style.opacity || 1 }], opt);
        this.graph.querySelectorAll<HTMLElement>('.node').forEach(b => {
            const a = rects.get(b.dataset.path!);
            if (a) {
                b.animate([{ transform: this.from(a, b.getBoundingClientRect(), s) }, { transform: 'none' }], opt);
            } else {
                late(b);
            }
        });
        this.graph.querySelectorAll('svg, .lens').forEach(late);
    }

    dispose(): void {
        this.atlas.stop();
        this.toDispose.dispose();
    }
}
