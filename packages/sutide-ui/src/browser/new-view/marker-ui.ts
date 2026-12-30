// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The marker picker (⌘M on a node) and the legend (⇧⌘M), both keyboard first.
//   Picker: j k move, Space marks or unmarks; Space on "New marker" names a free color.
//           The name field starts with a name made from the node's name; the AI's
//           suggestion replaces it when it arrives, unless you've typed. Tab keeps the name;
//           once you've typed your own, Enter saves it too.
//   Legend: the markers in use with their counts, bottom left. ⇧⌘M steps in:
//           j k move, Enter renames, x twice deletes the marker everywhere.

import { isOSX } from '@theia/core/lib/common/os';
import { Marker, MarkersStore } from './markers-store.js';

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const mod = (e: KeyboardEvent) => isOSX ? e.metaKey : e.ctrlKey;
/** ⌘M (no Shift) */
export const isPickKey = (e: KeyboardEvent) => mod(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'm';
/** ⇧⌘M */
export const isLegendKey = (e: KeyboardEvent) => mod(e) && !e.altKey && e.shiftKey && e.key.toLowerCase() === 'm';

export interface PickTarget {
    path: string;
    dir: boolean;
    /** the node's name, shown in the head */
    label: string;
    /** where the node is on screen */
    rect?: DOMRect;
}

/** A name made from the node's own name: the field's first value, and the name when the AI has none. */
export function nameFromPath(path: string, root: string): string {
    const n = (path ? path.split('/').pop()! : root).replace(/^\./, '').replace(/\.[a-z0-9]+$/i, '')
        .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_.]+/g, ' ').trim().toLowerCase();
    return n ? n[0].toUpperCase() + n.slice(1) : 'Marker';
}

export interface PickerHost {
    readonly jUp: boolean;
    /** the AI's suggested name; undefined when it has none */
    suggest(t: PickTarget): Promise<string | undefined>;
    fallbackName(t: PickTarget): string;
    closed(): void;
}

export class MarkerPicker {

    readonly el: HTMLElement;
    protected list: HTMLElement;
    protected foot: HTMLElement;
    protected t: PickTarget | undefined;
    protected i = 0;
    protected naming: { m: Marker; input?: HTMLInputElement; touched: boolean; waiting: boolean; req: number } | undefined;
    protected req = 0;

    constructor(parent: HTMLElement, protected readonly store: MarkersStore, protected readonly host: PickerHost) {
        this.el = document.createElement('div');
        this.el.className = 'mk-pick';
        this.el.setAttribute('role', 'dialog');
        this.el.setAttribute('aria-label', 'Marker picker');
        this.el.innerHTML = '<div class="sn-head"><span class="sn-tag">MARKERS</span><span class="sn-what"></span></div><div class="mk-list"></div><div class="sn-foot"></div>';
        parent.appendChild(this.el);
        this.list = this.el.querySelector('.mk-list')!;
        this.foot = this.el.querySelector('.sn-foot')!;
        this.el.addEventListener('mousedown', e => e.stopPropagation());
        this.list.addEventListener('click', e => {
            const row = (e.target as HTMLElement).closest<HTMLElement>('.mk-row');
            if (row && !this.naming) {
                this.i = +row.dataset.i!;
                this.space();
            }
        });
        document.addEventListener('mousedown', e => this.isOpen && !this.el.contains(e.target as Node) && this.close(), true);
        store.onDidChange(() => this.isOpen && !this.naming && this.render());
    }

    get isOpen(): boolean {
        return !!this.t;
    }

    open(t: PickTarget): void {
        this.t = t;
        this.i = 0;
        this.naming = undefined;
        (this.el.querySelector('.sn-what') as HTMLElement).textContent = t.label;
        this.el.classList.add('open');
        this.render();
        this.place(t.rect);
    }

    close(): void {
        if (!this.t) {
            return;
        }
        this.t = undefined;
        this.naming = undefined;
        this.el.classList.remove('open');
        this.host.closed();
    }

    /** While open, the picker takes every key (but other ⌘ shortcuts). */
    key(e: KeyboardEvent): boolean {
        if (!this.t) {
            return false;
        }
        const nm = this.naming;
        if (nm) {
            /* Tab keeps the name as it is (the suggestion, or what you typed); Enter saves only a name you typed */
            if (e.key === 'Tab' && !e.shiftKey) {
                this.keepName();
                return true;
            }
            if (e.key === 'Enter') {
                if (nm.touched) {
                    this.keepName();
                }
                return true;
            }
            if (e.key === 'Escape') {
                this.naming = undefined;
                this.render();
                return true;
            }
            return e.key === 'Tab';
        }
        if (isPickKey(e) || e.key === 'Escape') {
            this.close();
            return true;
        }
        if (mod(e) || e.altKey) {
            return false;
        }
        const k = e.key;
        if (k === 'j' || k === 'k') {
            const up = (k === 'j') === this.host.jUp;
            this.i = Math.max(0, Math.min(this.store.markers.length - 1, this.i + (up ? -1 : 1)));
            this.render();
        } else if (k === ' ') {
            this.space();
        }
        return true;
    }

    protected space(): void {
        const t = this.t, m = this.store.pickOrder()[this.i];
        if (!t || !m) {
            return;
        }
        if (m.name) {
            this.store.toggle(t.path, t.dir, m);
            return;
        }
        /* a free color: name it first. The field starts with a name from the node; the AI's replaces it unless you've typed */
        const req = ++this.req;
        this.naming = { m, touched: false, waiting: true, req };
        this.render();
        this.host.suggest(t).then(name => {
            const nm = this.naming;
            if (!nm || nm.req !== req) {
                return;
            }
            nm.waiting = false;
            this.el.classList.remove('mk-wait');
            if (name && !nm.touched && nm.input) {
                nm.input.value = name;
                nm.input.select();
            }
        }, () => {
            if (this.naming?.req === req) {
                this.naming.waiting = false;
                this.el.classList.remove('mk-wait');
            }
        });
    }

    protected keepName(): void {
        const nm = this.naming, t = this.t;
        if (!nm || !t) {
            return;
        }
        const name = nm.input?.value.trim() || this.host.fallbackName(t);
        this.naming = undefined;
        this.store.create(nm.m, name, t.path, t.dir);
        this.i = Math.max(0, this.store.pickOrder().indexOf(nm.m));
        this.render();
    }

    protected render(): void {
        const t = this.t;
        if (!t) {
            return;
        }
        const has = this.store.mask(t.path), nm = this.naming;
        this.list.innerHTML = this.store.pickOrder().map((m, i) => {
            const sel = !!(has & (1 << m.slot));
            const label = nm && nm.m === m
                ? `<input class="mk-name" spellcheck="false" aria-label="Marker name" maxlength="40"><em class="mk-ai">AI</em>`
                : `<span>${m.name ? esc(m.name) : 'New marker'}</span>`;
            return `<div class="mk-row${i === this.i ? ' on' : ''}${m.name ? '' : ' free'}${sel ? ' sel' : ''}" data-i="${i}"><i style="background:${m.color}"></i>${label}<b>${sel ? '✓' : ''}</b></div>`;
        }).join('');
        this.el.classList.toggle('mk-wait', !!nm?.waiting);
        this.foot.innerHTML = nm
            ? (nm.touched ? '<kbd>Enter</kbd> save · <kbd>Esc</kbd> cancel' : '<kbd>Tab</kbd> keep the name · <kbd>Esc</kbd> cancel')
            : '<kbd>j</kbd> <kbd>k</kbd> move · <kbd>Space</kbd> mark · <kbd>⌘M</kbd> close';
        const input = this.list.querySelector<HTMLInputElement>('.mk-name');
        if (input && nm) {
            nm.input = input;
            input.value = this.host.fallbackName(t);
            input.addEventListener('input', () => {
                if (!nm.touched) {
                    nm.touched = true;
                    this.foot.innerHTML = '<kbd>Enter</kbd> save · <kbd>Esc</kbd> cancel';
                }
            });
            input.addEventListener('blur', () => setTimeout(() => {
                if (this.naming === nm && this.isOpen && !this.el.contains(document.activeElement)) {
                    input.focus();
                }
            }, 0));
            requestAnimationFrame(() => {
                input.focus();
                input.select();
            });
        }
    }

    /** Beside the node: to its right, or to its left when there is no room; always fully in view. */
    protected place(r: DOMRect | undefined): void {
        const p = this.el.parentElement!.getBoundingClientRect(), pad = 12;
        const bw = this.el.offsetWidth, bh = this.el.offsetHeight;
        let left = (p.width - bw) / 2, top = (p.height - bh) / 2;
        if (r) {
            left = r.right - p.left + 14;
            if (left + bw > p.width - pad) {
                left = r.left - p.left - bw - 14;
            }
            top = r.top - p.top + r.height / 2 - bh / 2;
        }
        this.el.style.left = `${Math.max(pad, Math.min(left, p.width - bw - pad))}px`;
        this.el.style.top = `${Math.max(pad, Math.min(top, p.height - bh - pad))}px`;
    }
}

export class MarkerLegend {

    readonly el: HTMLElement;
    protected active = false;
    protected i = 0;
    protected del: Marker | undefined;
    protected naming: { m: Marker; input?: HTMLInputElement } | undefined;

    constructor(parent: HTMLElement, protected readonly store: MarkersStore, protected readonly host: { readonly jUp: boolean; flash(m: string): void; closed(): void }) {
        this.el = document.createElement('div');
        this.el.className = 'mk-legend';
        this.el.setAttribute('aria-label', 'Markers legend');
        parent.appendChild(this.el);
        this.el.addEventListener('mousedown', e => e.stopPropagation());
        document.addEventListener('mousedown', e => this.active && !this.el.contains(e.target as Node) && this.leave());
        store.onDidChange(() => this.render());
        this.render();
    }

    get isActive(): boolean {
        return this.active;
    }

    enter(): boolean {
        if (!this.store.inUse().length) {
            return false;
        }
        this.active = true;
        this.i = 0;
        this.del = undefined;
        this.render();
        return true;
    }

    leave(): void {
        if (!this.active) {
            return;
        }
        this.active = false;
        this.naming = undefined;
        this.del = undefined;
        this.render();
        this.host.closed();
    }

    key(e: KeyboardEvent): boolean {
        if (!this.active) {
            return false;
        }
        const ms = this.store.inUse(), m = ms[this.i], nm = this.naming;
        if (nm) {
            if (e.key === 'Enter') {
                const v = nm.input?.value.trim();
                this.naming = undefined;
                if (v && v !== nm.m.name) {
                    this.store.rename(nm.m, v);
                } else {
                    this.render();
                }
                return true;
            }
            if (e.key === 'Escape') {
                this.naming = undefined;
                this.render();
                return true;
            }
            return false;
        }
        if (isLegendKey(e) || e.key === 'Escape') {
            this.leave();
            return true;
        }
        if (mod(e) || e.altKey) {
            return false;
        }
        const k = e.key;
        if (k === 'j' || k === 'k') {
            const up = (k === 'j') === this.host.jUp;
            this.del = undefined;
            this.i = Math.max(0, Math.min(ms.length - 1, this.i + (up ? -1 : 1)));
            this.render();
        } else if (k === 'Enter' && m) {
            this.del = undefined;
            this.naming = { m };
            this.render();
        } else if (k === 'x' && m) {
            if (this.del !== m) {
                this.del = m;
                this.render();
            } else {
                this.del = undefined;
                this.store.remove(m);
                this.host.flash('Marker deleted');
                if (!this.store.inUse().length) {
                    this.leave();
                }
            }
        } else if (this.del) {
            this.del = undefined;
            this.render();
        }
        return true;
    }

    protected render(): void {
        const ms = this.store.inUse();
        this.el.classList.toggle('show', !!ms.length);
        this.el.classList.toggle('on', this.active);
        if (!ms.length) {
            this.el.innerHTML = '';
            return;
        }
        this.i = Math.min(this.i, ms.length - 1);
        const nm = this.naming;
        this.el.innerHTML = `<div class="mk-lhd"><b>LEGEND</b><kbd>${isOSX ? '⇧⌘M' : 'Ctrl+Shift+M'}</kbd></div>`
            + ms.map((m, i) => {
                const on = this.active && i === this.i, del = this.del === m;
                const label = nm && nm.m === m
                    ? '<input class="mk-name" spellcheck="false" aria-label="Marker name" maxlength="40">'
                    : `<span>${del ? 'x again to delete' : esc(m.name!)}</span>`;
                return `<div class="mk-lrow${on ? ' on' : ''}${del ? ' del' : ''}"><i style="background:${m.color}"></i>${label}<small>${this.store.count(m)}</small></div>`;
            }).join('')
            + (this.active ? `<div class="sn-foot">${nm ? '<kbd>Enter</kbd> rename · <kbd>Esc</kbd> cancel' : '<kbd>j</kbd> <kbd>k</kbd> move · <kbd>Enter</kbd> rename · <kbd>x</kbd> delete'}</div>` : '');
        const input = this.el.querySelector<HTMLInputElement>('.mk-name');
        if (input && nm) {
            nm.input = input;
            input.value = nm.m.name ?? '';
            requestAnimationFrame(() => {
                input.focus();
                input.select();
            });
        }
    }
}
