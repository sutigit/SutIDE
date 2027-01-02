// *****************************************************************************
// The Atlas View: the whole project as one left-to-right tree, one column per
// depth. Behaviour, layout and motion follow the approved prototype; the look
// is SutIDE's own.
//
// Every column slides on its own (a spring) so the node group the path runs
// through sits on the center line. j/k inside a group only move the focus.
// The camera only moves sideways, keeping the focus at the shared focus spot.
//
// Scale: only the part of each column near the screen is in the DOM, and the
// columns move with transforms, so a project with tens of thousands of entries
// stays smooth.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { MapEntry, FolderMapModel } from './folder-map-model.js';
import { elbow } from './route.js';
import { MarkersStore } from './markers-store.js';
import { aiClass, aiHTML, diffHTML, gitClass, markClass, markHTML, refreshAi, refreshGit, refreshMarks } from './node-marks.js';
import { GitState } from './git-state.js';
import { NodeJobs } from './node-jobs.js';

export interface AtlasHost {
    readonly model: FolderMapModel;
    readonly graph: HTMLElement;
    readonly stage: HTMLElement;
    readonly host: HTMLElement;
    calm(): boolean;
    setTitle(view: string, path: string): void;
    afterFocus(): void;
    /** whether a folder or file has a note */
    noted(path: string): boolean;
    readonly markers: MarkersStore;
    readonly jobs: NodeJobs;
    readonly git: GitState;
}

export interface ZItem {
    e: MapEntry;
    path: string;
    d: number;
    pi: number;
    kids: number[];
    x: number;
    y: number;
    h: number;
    file: boolean;
    di: number;
}

/* the prototype's Atlas row size, gaps and timings */
const S = { w: 190, h: 32, gap: 5, col: 84, gg: 72 };
const STEP = S.w + S.col;
const T = { move: 500, step: 460, line: 430, fade: 400, spring: 19 };
/** Where the focused node sits across the screen: the middle, or further left while the box of ⌘I on a node is open. */
export const FOCUS = { x: 0.5 };

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const folderIcon = (cls = 'fo') => `<svg class="${cls}" width="15" height="15" viewBox="0 0 24 24" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>`;
export const fileIcon = (size = 14) => `<svg class="fi" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>`;

interface Col {
    el: HTMLElement;
    svg: SVGSVGElement;
    nodes: HTMLElement;
    /** rendered range, in tree y (without the column's slide) */
    lo: number;
    hi: number;
    /** rendered item index -> element */
    els: Map<number, HTMLElement>;
    /** connectors into this column: [sx, parent y, first kid y, last kid y, parent index] */
    conn: [number, number, number, number, number][];
}

export class AtlasView {

    ZI: ZItem[] = [];
    ZD: number[][] = [];
    zf = 0;
    GW = 0;
    GH = 0;
    /** last child you were on, per folder item path */
    readonly memo = new Map<string, string>();
    cam = { s: 1, tx: 0, ty: 0 };

    protected off: number[] = [];
    protected v: number[] = [];
    protected tgt: number[] = [];
    protected raf = 0;
    protected last = 0;
    protected cols: Col[] = [];
    protected links: SVGSVGElement;
    protected connEls: SVGPathElement[] = [];
    protected line: SVGPathElement[] = [];
    protected lens: HTMLElement | undefined;
    protected veil: HTMLElement | undefined;
    protected prevF = -1;
    protected prevLinks: Set<number> | undefined;
    protected lineSet = { keep: [] as number[], add: [] as number[], old: [] as number[] };
    protected snapMove = false;
    protected onPath = new Set<number>();
    protected mini: HTMLCanvasElement | undefined;
    protected miniBase: HTMLCanvasElement | undefined;
    protected vig: HTMLElement | undefined;
    /** where the minimap's first column starts */
    protected mx0 = 6;
    protected my0 = 4;
    protected lineTimers: number[] = [];

    constructor(protected readonly h: AtlasHost) { }

    // ------------------------------------------------------------------ layout

    get focused(): ZItem | undefined { return this.ZI[this.zf]; }

    /** path -> place in ZI, built once per layout */
    protected pidx: { zi: ZItem[]; n: number; map: Map<string, number> } | undefined;
    indexOf(path: string): number {
        if (this.pidx?.zi !== this.ZI || this.pidx.n !== this.ZI.length) {
            this.pidx = { zi: this.ZI, n: this.ZI.length, map: new Map(this.ZI.map((it, i) => [it.path, i])) };
        }
        return this.pidx.map.get(path) ?? -1;
    }

    /** Builds the tree from what the model has loaded (cone layout, as in the prototype). */
    build(): void {
        const root = this.h.model.root;
        this.ZI = []; this.ZD = [];
        if (!root) {
            return;
        }
        const walk = (e: MapEntry, d: number, pi: number): number => {
            const it: ZItem = { e, path: e.path, d, pi, kids: [], x: d * STEP, y: 0, h: S.h, file: !e.isDir, di: 0 };
            const i = this.ZI.push(it) - 1;
            (this.ZD[d] ??= []).push(i);
            it.di = this.ZD[d].length - 1;
            if (e.isDir) {
                for (const k of this.h.model.children(e.path) ?? []) {
                    it.kids.push(walk(k, d + 1, i));
                }
            }
            return i;
        };
        walk(root, 0, -1);
        this.cone();
        this.GW = this.ZD.length * STEP;
    }

    protected cone(): void {
        const step = S.h + S.gap, ZI = this.ZI;
        for (let c = this.ZD.length - 1; c >= 0; c--) {
            const col = this.ZD[c], slot: number[] = [];
            let acc = 0;
            col.forEach((i, k) => {
                if (k && ZI[i].pi !== ZI[col[k - 1]].pi) {
                    acc += S.gg;
                }
                slot.push(acc);
                acc += step;
            });
            const start = -(acc - step) / 2;
            let sw = 0, so = 0;
            col.forEach((i, k) => {
                const it = ZI[i];
                if (it.kids.length) {
                    sw += 1;
                    so += (ZI[it.kids[0]].y + ZI[it.kids[it.kids.length - 1]].y) / 2 - (start + slot[k]);
                }
            });
            const o = sw ? so / sw : 0;
            col.forEach((i, k) => { ZI[i].y = start + slot[k] + o; });
        }
        let min = Infinity, max = -Infinity;
        for (const it of ZI) {
            min = Math.min(min, it.y - 10);
            max = Math.max(max, it.y + it.h + 10);
        }
        for (const it of ZI) {
            it.y -= min;
        }
        this.GH = Math.max(1, max - min);
    }

    protected cl(): number { return this.GH / 2; }
    protected zy(it: ZItem): number { return it.y + (this.off[it.d] || 0); }

    // ------------------------------------------------------------------ render

    /** Draws the Atlas into the graph, focused on `zf`, columns already settled. */
    render(): void {
        const g = this.h.graph, n = this.ZD.length;
        g.className = 'sm-graph atlas';
        g.style.width = this.GW + 'px';
        g.style.height = this.GH + 'px';
        g.innerHTML = Array.from({ length: n }, (_, c) => `<div class="zcol" data-col="${c}"><svg class="sm-edges" width="1" height="1" aria-hidden="true"><path class="off"/></svg><div class="znodes"></div></div>`).join('')
            + `<svg class="sm-edges zlinks" width="1" height="1" aria-hidden="true">${Array.from({ length: n }, (_, c) => `<path class="off" data-conn="${c}"/>`).join('')}`
            + '<path class="hot" data-l="old"/><path class="hot" data-l="keep"/><path class="hot" data-l="add"/></svg>';
        this.cols = [...g.querySelectorAll<HTMLElement>('.zcol')].map(el => ({
            el, svg: el.querySelector('svg')!, nodes: el.querySelector('.znodes') as HTMLElement, lo: 1, hi: 0, els: new Map(), conn: []
        }));
        this.links = g.querySelector('svg.zlinks') as SVGSVGElement;
        this.connEls = [...this.links.querySelectorAll<SVGPathElement>('[data-conn]')];
        this.line = ['old', 'keep', 'add'].map(k => this.links.querySelector(`[data-l="${k}"]`) as SVGPathElement);
        this.lens = undefined;
        this.veil = undefined;
        this.prevLinks = undefined;
        this.prevF = -1;
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        this.off = []; this.v = []; this.tgt = [];
        this.miniBase = undefined;
        if (!this.ZI.length) {
            return;
        }
        this.targets(true);
        for (let c = 0; c < n; c++) {
            this.off[c] = this.tgt[c];
            this.v[c] = 0;
        }
        this.camera(false);
        this.paint(undefined);
        this.focus(false);
    }

    /** Puts the part of each column near the screen into the DOM. */
    protected ensureCols(force = false): void {
        const Ht = this.h.stage.clientHeight || 800, Wd = this.h.stage.clientWidth || 1200;
        const { tx, ty } = this.cam;
        for (let c = 0; c < this.cols.length; c++) {
            const col = this.cols[c], x = c * STEP + tx;
            if (x + S.w < -Wd || x > 2 * Wd) {
                if (col.hi >= col.lo) {
                    col.nodes.innerHTML = '';
                    col.svg.firstElementChild!.setAttribute('d', '');
                    col.els.clear();
                    col.conn = [];
                    col.lo = 1; col.hi = 0;
                }
                continue;
            }
            const o = this.off[c] || 0;
            const lo = -Ht * 0.6 - ty - o, hi = Ht * 1.6 - ty - o;
            if (!force && lo >= col.lo && hi <= col.hi) {
                continue;
            }
            this.renderCol(c, lo - Ht * 0.8, hi + Ht * 0.8);
        }
    }

    protected renderCol(c: number, lo: number, hi: number): void {
        const col = this.cols[c], ids = this.ZD[c] ?? [], ZI = this.ZI, model = this.h.model;
        col.lo = lo; col.hi = hi;
        col.els.clear();
        /* first item at or below lo: binary search on y (a column is in y order) */
        let a = 0, b = ids.length;
        while (a < b) {
            const m = (a + b) >> 1;
            if (ZI[ids[m]].y + S.h < lo) {
                a = m + 1;
            } else {
                b = m;
            }
        }
        const html: string[] = [], areas: string[] = [], paths: string[] = [], conn: Col['conn'] = [];
        const groups = new Set<number>();
        const half = S.h / 2;
        for (let k = a; k < ids.length && ZI[ids[k]].y <= hi; k++) {
            const i = ids[k], it = ZI[i];
            const all = it.file ? 0 : model.children(it.path)?.length ?? 0;
            html.push(`<button class="znode${it.file ? ' file' : ''}${it.e.ignored ? ' ignored' : ''}${this.h.noted(it.path) ? ' has-note' : ''}${markClass(this.h.markers, it.path)}${aiClass(this.h.jobs, it.path)}${gitClass(this.h.git, it.path)}" data-z="${i}" tabindex="-1" style="left:${it.x}px;top:${it.y}px;width:${S.w}px;height:${S.h}px">`
                + `${it.file ? fileIcon(13) : folderIcon()}<b>${esc(it.e.name)}</b>${diffHTML(this.h.git, it.path, it.file) || (all ? `<small class="badge">${all}</small>` : '')}${markHTML(this.h.markers, it.path)}${aiHTML(this.h.jobs, it.path)}</button>`);
            if (it.kids.length) {
                const x1 = it.x + S.w;
                paths.push(`M${x1} ${it.y + half}H${x1 + S.col / 2}`);
            }
            if (it.pi >= 0 && !groups.has(it.pi)) {
                groups.add(it.pi);
                const p = ZI[it.pi], f = ZI[p.kids[0]], l = ZI[p.kids[p.kids.length - 1]];
                const sx = p.x + S.w + S.col / 2, x2 = it.x, pad = S.gap + 3;
                const ticks = p.kids.filter(q => ZI[q].y + S.h >= lo && ZI[q].y <= hi).map(q => `M${sx} ${ZI[q].y + half}H${x2}`).join('');
                paths.push(`M${sx} ${f.y + half}V${l.y + half}${ticks}`);
                conn.push([sx, p.y + half, f.y + half, l.y + half, it.pi]);
                areas.push(`<div class="zarea" data-za="${it.pi}" style="left:${f.x - pad}px;top:${f.y - pad}px;width:${S.w + pad * 2}px;height:${l.y + l.h - f.y + pad * 2}px"></div>`);
            }
        }
        col.nodes.innerHTML = areas.join('') + html.join('');
        col.svg.firstElementChild!.setAttribute('d', paths.join(''));
        col.conn = conn;
        col.nodes.querySelectorAll<HTMLElement>('.znode').forEach(el => col.els.set(+el.dataset.z!, el));
        this.classes(c);
        this.paintConn(c);
        if (c + 1 < this.cols.length) {
            this.paintConn(c + 1);
        }
    }

    /** Sets the state classes on one column's rendered nodes and frames. */
    /** Notes changed: the note marks follow, without a re-render. */
    markNotes(): void {
        for (const col of this.cols ?? []) {
            for (const [i, el] of col.els) {
                const it = this.ZI[i];
                if (it) {
                    el.classList.toggle('has-note', this.h.noted(it.path));
                }
            }
        }
    }

    /** The AI's state on a node changed: its rendered nodes follow. */
    markAi(path: string): void {
        for (const col of this.cols ?? []) {
            for (const [i, el] of col.els) {
                const it = this.ZI[i];
                if (it && it.path === path) {
                    refreshAi(this.h.jobs, el, path);
                }
            }
        }
    }

    /** Git changed: the rendered nodes show the new numbers and words. */
    markGit(): void {
        for (const col of this.cols ?? []) {
            for (const [i, el] of col.els) {
                const it = this.ZI[i];
                if (it) {
                    const all = it.file ? 0 : this.h.model.children(it.path)?.length ?? 0;
                    refreshGit(this.h.git, el, it.path, !!it.file, all ? `<small class="badge">${all}</small>` : '');
                }
            }
        }
    }

    /** Markers changed: the marks on the rendered nodes follow, and the minimap's dots. */
    markMarkers(): void {
        for (const col of this.cols ?? []) {
            for (const [i, el] of col.els) {
                const it = this.ZI[i];
                if (it) {
                    refreshMarks(this.h.markers, el, it.path);
                }
            }
        }
        if (this.mini?.isConnected) {
            this.drawMinimap();
        }
    }

    protected classes(c: number): void {
        const col = this.cols[c], ZI = this.ZI, f = ZI[this.zf];
        if (!f) {
            return;
        }
        /* the focused column on top, so its NOTE and marker tags are never under the next column */
        col.el.classList.toggle('ztop', c === f.d);
        for (const [i, el] of col.els) {
            const it = ZI[i];
            if (!it) {
                continue;
            }
            el.classList.toggle('focus', i === this.zf);
            el.classList.toggle('onpath', i !== this.zf && this.onPath.has(i));
            el.classList.toggle('lit', it.pi === f.pi && f.pi >= 0);
        }
        col.nodes.querySelectorAll<HTMLElement>('.zarea').forEach(a => {
            const p = +a.dataset.za!;
            a.classList.toggle('on', p === f.pi);
            a.classList.toggle('onpath', p !== f.pi && this.onPath.has(p));
        });
    }

    // ------------------------------------------------------------------ columns slide

    /** Where each column should sit: the group the path runs through on the center line. */
    protected targets(first: boolean): void {
        const Ht = this.h.stage.clientHeight || 800, cl = this.cl(), m = 90, ZI = this.ZI;
        const put = (i: number) => {
            const it = ZI[i], g = it.pi >= 0 ? ZI[it.pi].kids : [i];
            const top = ZI[g[0]].y, bot = ZI[g[g.length - 1]].y + S.h;
            let t = cl - (top + bot) / 2;
            const fy = it.y + S.h / 2 + t, lo = cl - Ht / 2 + m, hi = cl + Ht / 2 - m;
            if (fy < lo) {
                t += lo - fy;
            } else if (fy > hi) {
                t -= fy - hi;
            }
            this.tgt[it.d] = t;
        };
        for (let i = this.zf; i >= 0; i = ZI[i].pi) {
            put(i);
        }
        if (first) {
            for (let i = this.zf; ZI[i].kids.length;) {
                const m2 = this.memo.get(ZI[i].path);
                const k = ZI[i].kids.find(q => ZI[q].path === m2);
                i = k ?? ZI[i].kids[0];
                put(i);
            }
        }
        for (let c = 0; c < this.ZD.length; c++) {
            if (this.tgt[c] === undefined) {
                this.tgt[c] = this.off[c] ?? 0;
            }
        }
    }

    protected slide(now: boolean): void {
        this.targets(false);
        if (now || this.h.calm()) {
            cancelAnimationFrame(this.raf);
            this.raf = 0;
            const all = new Set<number>();
            this.tgt.forEach((t, c) => {
                if (this.off[c] !== t) {
                    all.add(c);
                }
                this.off[c] = t;
                this.v[c] = 0;
            });
            this.paint(all);
            return;
        }
        if (this.raf) {
            return;
        }
        this.last = performance.now();
        const step = (t: number) => {
            const dt = Math.min(0.034, (t - this.last) / 1000), w = T.spring;
            this.last = t;
            const moved = new Set<number>();
            let busy = false;
            this.tgt.forEach((tg, c) => {
                let x = this.off[c], v = this.v[c] || 0;
                if (x === tg && !v) {
                    return;
                }
                v += (-2 * w * v - w * w * (x - tg)) * dt;
                x += v * dt;
                if (Math.abs(x - tg) < 0.3 && Math.abs(v) < 4) {
                    x = tg; v = 0;
                } else {
                    busy = true;
                }
                this.off[c] = x;
                this.v[c] = v;
                moved.add(c);
            });
            this.paint(moved);
            this.raf = busy ? requestAnimationFrame(step) : 0;
        };
        this.raf = requestAnimationFrame(step);
    }

    /** Puts the columns where they are now; redraws what joins them and the path line. */
    protected paint(moved: Set<number> | undefined): void {
        const n = this.cols.length;
        for (let c = 0; c < n; c++) {
            if (!moved || moved.has(c)) {
                this.cols[c].el.style.transform = `translateY(${this.off[c]}px)`;
            }
        }
        this.ensureCols();
        for (let c = 1; c < n; c++) {
            if (!moved || moved.has(c) || moved.has(c - 1)) {
                this.paintConn(c);
            }
        }
        this.drawLine();
        this.drawMinimap();
    }

    /** The short vertical piece between a folder and its group, stretched while the columns are offset. */
    protected paintConn(c: number): void {
        const el = this.connEls[c];
        if (!el) {
            return;
        }
        const op = this.off[c - 1] || 0, oc = this.off[c] || 0;
        let d = '';
        for (const [sx, py, y0, yn] of this.cols[c].conn) {
            const p = py + op, a = y0 + oc, b = yn + oc;
            if (p < a - 0.5) {
                d += `M${sx} ${p}V${a}`;
            } else if (p > b + 0.5) {
                d += `M${sx} ${b}V${p}`;
            }
        }
        el.setAttribute('d', d);
    }

    protected linkD(i: number): string {
        const ZI = this.ZI, it = ZI[i], p = ZI[it.pi], x1 = p.x + S.w;
        return elbow(x1, this.zy(p) + S.h / 2, x1 + S.col / 2, it.x, this.zy(it) + S.h / 2, 6);
    }

    protected drawLine(): void {
        if (!this.line.length) {
            return;
        }
        const [o, p, n] = this.line;
        /* after a rebuild (a folder appeared) the saved ids may point past the new tree */
        const ok = (i: number) => !!this.ZI[i] && this.ZI[i].pi >= 0 && !!this.ZI[this.ZI[i].pi];
        p.setAttribute('d', this.lineSet.keep.filter(ok).map(i => this.linkD(i)).join(''));
        n.setAttribute('d', this.lineSet.add.filter(ok).map(i => this.linkD(i)).join(''));
        o.setAttribute('d', this.lineSet.old.filter(ok).map(i => this.linkD(i)).join(''));
    }

    // ------------------------------------------------------------------ focus

    /** Lights the path to the focused item and moves the camera to it. */
    focus(pan = true): void {
        const ZI = this.ZI, f = ZI[this.zf];
        if (!f) {
            return;
        }
        const g = this.h.graph;
        /* within the same group the highlight snaps; only a move to another group animates */
        const snap = this.prevLinks !== undefined && this.prevF >= 0 && this.prevF !== this.zf && ZI[this.prevF]?.pi === f.pi;
        this.prevF = this.zf;
        this.snapMove = snap;
        if (snap) {
            g.classList.add('zsnap');
        }
        this.onPath = new Set();
        const links: number[] = [];
        for (let i = this.zf; i >= 0; i = ZI[i].pi) {
            this.onPath.add(i);
            if (ZI[i].pi >= 0) {
                links.unshift(i);
            }
        }
        if (f.pi >= 0) {
            this.memo.set(ZI[f.pi].path, f.path);
        }
        this.cols.forEach((_, c) => this.classes(c));
        /* the soft band behind the focused node, in its column, under the nodes */
        const fc = this.cols[f.d];
        if (fc) {
            let lens = this.lens;
            const moveIn = !lens || lens.parentNode !== fc.el || !snap || this.h.calm();
            if (!lens) {
                lens = this.lens = document.createElement('div');
                lens.className = 'zlens';
            }
            if (lens.parentNode !== fc.el) {
                fc.el.insertBefore(lens, fc.el.firstChild);
            }
            lens.style.transition = moveIn ? 'none' : '';
            Object.assign(lens.style, { left: f.x - 7 + 'px', top: f.y - 6 + 'px', width: S.w + 14 + 'px', height: S.h + 12 + 'px' });
            if (moveIn && pan && !this.h.calm()) {
                lens.animate([{ opacity: 0 }, { opacity: 1 }], { duration: T.move, easing: 'ease-out' });
            }
        }
        /* the path line: the shared part stays, the new part draws in from the parent, the old part fades */
        const was = this.prevLinks, now = new Set(links), soft = pan && !snap && was && !this.h.calm();
        const [o, , n] = this.line;
        n.getAnimations().forEach(a => a.cancel());
        o.getAnimations().forEach(a => a.cancel());
        this.lineTimers.forEach(t => window.clearTimeout(t));
        this.lineTimers = [];
        if (soft && was) {
            this.lineSet = { keep: links.filter(k => was.has(k)), add: links.filter(k => !was.has(k)), old: [...was].filter(k => !now.has(k)) };
            this.drawLine();
            const len = n.getTotalLength ? n.getTotalLength() : 0;
            if (len) {
                n.animate([{ strokeDasharray: `${len} ${len}`, strokeDashoffset: len }, { strokeDasharray: `${len} ${len}`, strokeDashoffset: 0 }],
                    { duration: T.line, easing: 'cubic-bezier(.45,0,.25,1)' });
            }
            o.animate([{ opacity: 1 }, { opacity: 0 }], { duration: T.fade, easing: 'ease-out', fill: 'forwards' });
            this.lineTimers.push(window.setTimeout(() => { this.lineSet = { keep: links, add: [], old: [] }; this.drawLine(); o.getAnimations().forEach(a => a.cancel()); }, Math.max(T.line, T.fade) + 30));
        } else {
            this.lineSet = { keep: links, add: [], old: [] };
            this.drawLine();
        }
        this.prevLinks = now;
        this.camera(pan);
        this.slide(!pan);
        if (snap) {
            requestAnimationFrame(() => requestAnimationFrame(() => g.classList.remove('zsnap')));
        }
        this.fade();
        this.h.setTitle('Atlas View', f.path);
        this.drawMinimap();
        this.h.afterFocus();
    }

    /** A soft fade toward the top and bottom of the focused column, centred on the focus: a veil that only moves. */
    protected fade(): void {
        const it = this.ZI[this.zf], col = it && this.cols[it.d];
        if (!col) {
            return;
        }
        let v = this.veil;
        const moveIn = !v || v.parentNode !== col.el;
        if (!v) {
            v = this.veil = document.createElement('div');
            v.className = 'zfade';
            v.setAttribute('aria-hidden', 'true');
        }
        if (v.parentNode !== col.el) {
            col.el.appendChild(v);
        }
        const Ht = this.h.stage.clientHeight || 800;
        v.style.transition = moveIn ? 'none' : '';
        if (moveIn && !this.h.calm()) {
            v.animate([{ opacity: 0 }, { opacity: 1 }], { duration: T.move, easing: 'ease-out' });
        }
        Object.assign(v.style, { left: it.x - 14 + 'px', width: S.w + 28 + 'px', height: 2 * Ht + 'px', transform: `translateY(${Math.round(it.y + S.h / 2 - Ht)}px)` });
    }

    camera(animated: boolean): void {
        const Wd = this.h.stage.clientWidth, Ht = this.h.stage.clientHeight, it = this.ZI[this.zf];
        if (!it || !Wd) {
            return;
        }
        const tx = Wd * FOCUS.x - it.x - S.w / 2, ty = Ht / 2 - this.cl();
        const g = this.h.graph;
        g.style.transition = !animated || this.h.calm() ? 'none'
            : this.snapMove ? `transform ${T.step}ms cubic-bezier(.3,.1,.2,1)` : `transform ${T.move}ms cubic-bezier(.45,0,.25,1)`;
        g.style.transform = `translate(${tx}px,${ty}px) scale(1)`;
        if (!animated) {
            void g.offsetWidth;
        }
        this.cam = { s: 1, tx, ty };
        this.ensureCols();
    }

    // ------------------------------------------------------------------ keys

    /** j/k = previous/next item in the same column (across folders), h = parent, l = child. */
    key(k: string): string | undefined {
        const ZI = this.ZI, it = ZI[this.zf];
        if (!it) {
            return undefined;
        }
        const col = this.ZD[it.d];
        if (k === 'j' && it.di > 0) {
            this.zf = col[it.di - 1];
        } else if (k === 'k' && it.di < col.length - 1) {
            this.zf = col[it.di + 1];
        } else if (k === 'h' && it.pi >= 0) {
            this.zf = it.pi;
        } else if (k === 'l') {
            if (it.file) {
                return 'D Folder View · F File View';
            }
            if (!it.kids.length) {
                return `${it.e.name} is empty`;
            }
            const m = this.memo.get(it.path);
            this.zf = it.kids.find(q => ZI[q].path === m) ?? it.kids[0];
        } else {
            return undefined;
        }
        this.focus();
        return undefined;
    }

    clickAt(el: HTMLElement): void {
        const b = el.closest('.znode') as HTMLElement | null;
        if (b) {
            this.zf = +b.dataset.z!;
            this.focus();
        }
    }

    // ------------------------------------------------------------------ minimap

    drawMinimap(): void {
        const main = this.h.host;
        let cv = this.mini;
        if (!cv || !cv.isConnected) {
            cv = this.mini = document.createElement('canvas');
            cv.className = 'sm-minimap';
            cv.setAttribute('aria-hidden', 'true');
            main.appendChild(cv);
            this.miniBase = undefined;
        }
        if (!this.vig || !this.vig.isConnected) {
            /* the right side of the Atlas sinks into the dark, so the minimap stands out */
            this.vig = document.createElement('div');
            this.vig.className = 'sm-atlas-vig';
            this.h.stage.appendChild(this.vig);
        }
        const ZI = this.ZI;
        if (!ZI.length) {
            return;
        }
        const W2 = 130, H2 = Math.min((this.h.stage.clientHeight || 600) - 40, 620), dpr = devicePixelRatio || 1;
        if (cv.width !== W2 * dpr || cv.height !== H2 * dpr) {
            cv.width = W2 * dpr; cv.height = H2 * dpr;
            cv.style.width = W2 + 'px'; cv.style.height = H2 + 'px';
            this.miniBase = undefined;
        }
        const g = cv.getContext('2d')!;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        /* every project fills the same area: the map's height to the minimap's height; columns no wider than a big project's */
        /* nodes stacked tight as on a big project (a 4 px step at most); a small map is short, centred in the area */
        const n = Math.max(1, this.ZD.length), sy = Math.min((H2 - 8) / Math.max(1, this.GH), 4 / (S.h + S.gap)), cw = Math.min(26, (W2 - 12) / n);
        const y0 = this.my0 = Math.max(4, (H2 - this.GH * sy) / 2);
        const x0 = this.mx0 = (W2 - n * cw) / 2;
        /* a node is as tall as it is on the map, scaled: thin lines that merge into bars on big projects, short bars on small ones */
        const nh = Math.max(1, S.h * sy * 0.85);
        if (!this.miniBase) {
            const b = this.miniBase = document.createElement('canvas');
            b.width = cv.width; b.height = cv.height;
            const x = b.getContext('2d')!;
            x.scale(dpr, dpr);
            x.fillStyle = 'rgba(255,255,255,0.16)';
            for (const it of ZI) {
                x.fillRect(x0 + it.d * cw, y0 + it.y * sy - nh / 2, Math.max(2, cw - 3), nh);
            }
        }
        g.clearRect(0, 0, W2, H2);
        g.globalAlpha = 0.55;
        for (let c = 0; c < this.ZD.length; c++) {
            const x = x0 + c * cw, dy = (this.off[c] || 0) * sy;
            g.drawImage(this.miniBase, x * dpr, 0, cw * dpr, this.miniBase.height, x, dy, cw, H2);
        }
        g.globalAlpha = 1;
        g.fillStyle = '#0a84ff';
        for (let i = this.zf; i >= 0; i = ZI[i].pi) {
            g.fillRect(x0 + ZI[i].d * cw, y0 + this.zy(ZI[i]) * sy - Math.max(1, nh / 2), Math.max(2, cw - 3), Math.max(2, nh));
        }
        this.minimapDots(g, cw, sy);
        const f0 = ZI[this.zf];
        if (f0) {
            g.fillStyle = '#f5f5f7';
            g.beginPath();
            g.arc(x0 + f0.d * cw + cw / 2, y0 + this.zy(f0) * sy, 3, 0, 7);
            g.fill();
        }
    }

    /** marked nodes: a small rounded dot in each of their markers' colors, side by side */
    protected miniDots: { ver: number; zi: ZItem[]; n: number; list: [number, string[]][] } | undefined;
    protected minimapDots(g: CanvasRenderingContext2D, cw: number, sy: number): void {
        const store = this.h.markers;
        let d = this.miniDots;
        if (!d || d.ver !== store.version || d.zi !== this.ZI || d.n !== this.ZI.length) {
            const list: [number, string[]][] = [];
            for (const [p, k] of store.all()) {
                const i = this.indexOf(p);
                if (i >= 0 && k.mask) {
                    list.push([i, store.markers.filter(m => k.mask & (1 << m.slot)).map(m => m.color)]);
                }
            }
            d = this.miniDots = { ver: store.version, zi: this.ZI, n: this.ZI.length, list };
        }
        if (!d.list.length) {
            return;
        }
        g.lineWidth = 1;
        g.strokeStyle = '#111113';
        for (const [i, colors] of d.list) {
            const it = this.ZI[i], x0 = this.mx0 + it.d * cw, y = this.my0 + this.zy(it) * sy;
            colors.forEach((c, k) => {
                g.fillStyle = c;
                g.beginPath();
                g.roundRect(x0 + k * 5, y - 2, 4, 4, 1);
                g.fill();
                g.stroke();
            });
        }
    }

    hideMinimap(): void {
        this.mini?.remove();
        this.mini = undefined;
        this.vig?.remove();
        this.vig = undefined;
    }

    stop(): void {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        this.lineTimers.forEach(t => window.clearTimeout(t));
        this.hideMinimap();
    }

    /** Where the focused node is on screen, relative to the stage. */
    focusRect(): DOMRect | undefined {
        return this.cols[this.ZI[this.zf]?.d]?.els.get(this.zf)?.getBoundingClientRect();
    }

    /** Off-screen columns: how far each column is slid (for ghosts). */
    offset(c: number): number { return this.off[c] || 0; }
}
