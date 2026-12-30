// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Markers: up to seven named colors that group folders and files across the project.
// One plain Markdown file per marker in use, so it reads well and can be shared in git:
//   .sutide/markers/<marker name>.md
//     # Marker · <name>
//     color: <hex>
//     ## Marked nodes (N)
//     - <path>        (folders end in /)
// Renaming a marker renames its file, deleting one deletes it. Marks follow files and
// folders moved or renamed in SutIDE, and changes from outside (a git pull) are read back in.
// Everything about the format lives in this file, so it is easy to change.

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileOperation } from '@theia/filesystem/lib/common/files';

export const MARKERS_DIR = '.sutide/markers';
/** the seven marker colors, in the order they are offered */
export const PALETTE = ['#e5484d', '#0090ff', '#30a46c', '#ffb224', '#8e4ec6', '#12a594', '#f76b15'];
const NAME_MAX = 40;

export interface Marker {
    /** 0..6, the place in PALETTE */
    readonly slot: number;
    readonly color: string;
    /** unset while the color is free ("New marker") */
    name?: string;
}

interface Mark {
    /** one bit per marker slot */
    mask: number;
    dir: boolean;
}

/** A marker name made safe as a file name. */
export function markerFileName(name: string): string {
    return (name.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '-').replace(/^[.\s]+/, '').trim() || 'Marker') + '.md';
}

@injectable()
export class MarkersStore {

    @inject(FileService) protected readonly fileService: FileService;

    readonly markers: Marker[] = PALETTE.map((color, slot) => ({ slot, color }));
    /** the path index: path -> its markers */
    protected marks = new Map<string, Mark>();
    /** the file each marker was last written to */
    protected written: (string | undefined)[] = [];
    protected root: URI | undefined;
    protected gen = 0;
    protected dirty = new Set<number>();
    protected flushTimer = 0;
    protected reloadTimer = 0;
    protected writing: Promise<void> = Promise.resolve();
    /** writes in flight: a reload waits for them (our own writes come back as file changes; reading them back changes nothing) */
    protected inFlight = 0;
    protected listening = false;

    /** bumps on every change; views cache against it */
    version = 0;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    protected get dir(): URI | undefined {
        return this.root?.resolve(MARKERS_DIR);
    }

    // ------------------------------------------------------------------ reading

    async load(root: URI | undefined): Promise<void> {
        this.listen();
        const gen = ++this.gen;
        this.root = root;
        const markers: Marker[] = PALETTE.map((color, slot) => ({ slot, color }));
        const marks = new Map<string, Mark>();
        const written: (string | undefined)[] = [];
        const dir = this.dir;
        if (dir) {
            let children: { name: string; resource: URI; isDirectory: boolean }[] = [];
            try {
                children = (await this.fileService.resolve(dir)).children ?? [];
            } catch { /* no markers yet */ }
            const loose: { name: string; color: string; paths: string[]; file: string }[] = [];
            for (const c of children) {
                if (c.isDirectory || !c.name.endsWith('.md')) {
                    continue;
                }
                try {
                    const text = (await this.fileService.read(c.resource)).value;
                    if (gen !== this.gen) {
                        return;
                    }
                    loose.push({ ...parse(text, c.name.slice(0, -3)), file: c.name });
                } catch { /* unreadable: skip */ }
            }
            /* each file takes its own color; a second file with a color already taken gets a free one */
            loose.sort((a, b) => a.file.localeCompare(b.file));
            const later: typeof loose = [];
            for (const l of loose) {
                const slot = PALETTE.indexOf(l.color.toLowerCase());
                if (slot >= 0 && !markers[slot].name) {
                    this.adopt(markers, marks, written, slot, l);
                } else {
                    later.push(l);
                }
            }
            for (const l of later) {
                const free = markers.find(m => !m.name);
                if (free) {
                    this.adopt(markers, marks, written, free.slot, l);
                }
            }
        }
        if (gen !== this.gen) {
            return;
        }
        const before = this.signature();
        markers.forEach((m, i) => this.markers[i].name = m.name);
        this.marks = marks;
        this.written = written;
        /* reading back our own writes changes nothing: no redraw then */
        if (this.signature() !== before || !this.version) {
            this.changed();
        }
    }

    protected adopt(markers: Marker[], marks: Map<string, Mark>, written: (string | undefined)[], slot: number,
        l: { name: string; paths: string[]; file: string }): void {
        markers[slot].name = l.name;
        written[slot] = l.file;
        for (const raw of l.paths) {
            const dir = raw.endsWith('/'), p = dir ? raw.slice(0, -1) : raw;
            const m = marks.get(p) ?? { mask: 0, dir };
            m.mask |= 1 << slot;
            marks.set(p, m);
        }
    }

    /** Follows moves and renames done in SutIDE, and reads back changes made outside (a git pull). */
    protected listen(): void {
        if (this.listening) {
            return;
        }
        this.listening = true;
        this.fileService.onDidRunOperation(e => {
            const root = this.root;
            if (!root) {
                return;
            }
            const from = root.relative(e.resource)?.toString();
            if (from === undefined || from === '' || from.startsWith('.sutide/')) {
                return;
            }
            if (e.isOperation(FileOperation.MOVE)) {
                const to = root.relative(e.target.resource)?.toString();
                this.move(from, to);
            } else if (e.isOperation(FileOperation.DELETE)) {
                this.move(from, undefined);
            }
        });
        this.fileService.onDidFilesChange(e => {
            const dir = this.dir;
            if (!dir) {
                return;
            }
            if (e.changes.some(c => dir.isEqualOrParent(c.resource) || c.resource.isEqualOrParent(dir))) {
                window.clearTimeout(this.reloadTimer);
                this.reloadTimer = window.setTimeout(() => {
                    this.reloadWhenIdle();
                }, 300);
            }
        });
    }

    protected reloadWhenIdle(): void {
        if (this.dirty.size || this.inFlight) {
            this.reloadTimer = window.setTimeout(() => this.reloadWhenIdle(), 300);
            return;
        }
        this.load(this.root);
    }

    /** A file or folder moved (to = undefined: deleted): its marks, and those inside it, follow. */
    protected move(from: string, to: string | undefined): void {
        const pre = from + '/';
        let mask = 0;
        for (const [p, m] of [...this.marks]) {
            if (p !== from && !p.startsWith(pre)) {
                continue;
            }
            this.marks.delete(p);
            if (to !== undefined) {
                this.marks.set(to + p.slice(from.length), m);
            }
            mask |= m.mask;
        }
        if (mask) {
            this.markers.forEach(m => mask & (1 << m.slot) && this.dirty.add(m.slot));
            this.changed();
            this.schedule();
        }
    }

    // ------------------------------------------------------------------ asking

    /** the markers with a name, in palette order */
    inUse(): Marker[] {
        return this.markers.filter(m => m.name);
    }

    /** the picker's order: in use first, then the free colors */
    pickOrder(): Marker[] {
        return [...this.inUse(), ...this.markers.filter(m => !m.name)];
    }

    mask(path: string): number {
        return this.marks.get(path)?.mask ?? 0;
    }

    /** a node's markers, in palette order */
    of(path: string): Marker[] {
        const mask = this.mask(path);
        return mask ? this.markers.filter(m => mask & (1 << m.slot)) : [];
    }

    count(m: Marker): number {
        let n = 0;
        const bit = 1 << m.slot;
        this.marks.forEach(k => k.mask & bit && n++);
        return n;
    }

    /** every marked path and its mask */
    all(): ReadonlyMap<string, { readonly mask: number }> {
        return this.marks;
    }

    // ------------------------------------------------------------------ changing

    /** Puts a marker on a node, or takes it off. */
    toggle(path: string, dir: boolean, m: Marker): void {
        if (!m.name) {
            return;
        }
        const k = this.marks.get(path) ?? { mask: 0, dir };
        k.mask ^= 1 << m.slot;
        if (k.mask) {
            this.marks.set(path, k);
        } else {
            this.marks.delete(path);
        }
        this.dirty.add(m.slot);
        this.changed();
        this.schedule();
    }

    /** Names a free color and puts it on the node. */
    create(m: Marker, name: string, path: string, dir: boolean): void {
        m.name = this.unique(name, m);
        this.toggle(path, dir, m);
    }

    rename(m: Marker, name: string): void {
        const n = this.unique(name, m);
        if (!m.name || n === m.name) {
            return;
        }
        m.name = n;
        this.dirty.add(m.slot);
        this.changed();
        this.schedule();
    }

    /** Takes the marker off every node; its color is free again. */
    remove(m: Marker): void {
        const bit = 1 << m.slot;
        for (const [p, k] of [...this.marks]) {
            k.mask &= ~bit;
            if (!k.mask) {
                this.marks.delete(p);
            }
        }
        m.name = undefined;
        this.dirty.add(m.slot);
        this.changed();
        this.schedule();
    }

    /** Trimmed, at most NAME_MAX long, and not the same file as another marker's. */
    protected unique(name: string, self: Marker): string {
        const base = name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) || 'Marker';
        const taken = new Set(this.inUse().filter(m => m !== self).map(m => markerFileName(m.name!).toLowerCase()));
        let n = base;
        for (let i = 2; taken.has(markerFileName(n).toLowerCase()); i++) {
            n = `${base} ${i}`;
        }
        return n;
    }

    protected signature(): string {
        return JSON.stringify([this.markers.map(m => m.name ?? ''), [...this.marks].map(([p, k]) => p + ':' + k.mask).sort()]);
    }

    protected changed(): void {
        this.version++;
        this.onDidChangeEmitter.fire();
    }

    // ------------------------------------------------------------------ writing

    protected schedule(): void {
        window.clearTimeout(this.flushTimer);
        this.flushTimer = window.setTimeout(() => this.flush(), 200);
    }

    /** Writes the changed markers' files; a marker taken out of use, or renamed, loses its old file. */
    flush(): Promise<void> {
        window.clearTimeout(this.flushTimer);
        const slots = [...this.dirty];
        this.dirty.clear();
        const dir = this.dir;
        if (!dir || !slots.length) {
            return this.writing;
        }
        this.inFlight++;
        this.writing = this.writing.then(async () => {
            for (const slot of slots) {
                const m = this.markers[slot], old = this.written[slot];
                const file = m.name ? markerFileName(m.name) : undefined;
                try {
                    if (old && old !== file) {
                        const u = dir.resolve(old);
                        if (await this.fileService.exists(u)) {
                            await this.fileService.delete(u);
                        }
                    }
                    if (file) {
                        await this.fileService.writeFile(dir.resolve(file), BinaryBuffer.fromString(this.format(m)));
                    }
                    this.written[slot] = file;
                } catch (e) {
                    console.warn('[sutide] could not save marker', m.name ?? old, e);
                }
            }
        }).finally(() => this.inFlight--);
        return this.writing;
    }

    protected format(m: Marker): string {
        const bit = 1 << m.slot;
        const paths = [...this.marks].filter(([, k]) => k.mask & bit).map(([p, k]) => p + (k.dir && p ? '/' : '')).sort();
        return [`# Marker · ${m.name}`, '', `color: ${m.color}`, '', `## Marked nodes (${paths.length})`, '', ...paths.map(p => `- ${p || '/'}`), ''].join('\n');
    }
}

function parse(text: string, fallback: string): { name: string; color: string; paths: string[] } {
    let name = fallback, color = '';
    const paths: string[] = [];
    for (const l of text.split(/\r?\n/)) {
        let m: RegExpExecArray | null;
        if ((m = /^#\s+Marker\s*·\s*(.+?)\s*$/.exec(l))) {
            name = m[1];
        } else if ((m = /^color:\s*(#[0-9a-fA-F]{6})\s*$/.exec(l))) {
            color = m[1];
        } else if ((m = /^-\s+(.+?)\s*$/.exec(l))) {
            /* the project root is written as "/" */
            paths.push(m[1] === '/' ? '/' : m[1].replace(/^\.?\//, ''));
        }
    }
    return { name: name.slice(0, NAME_MAX), color, paths: paths.map(p => p === '/' ? '' : p) };
}
