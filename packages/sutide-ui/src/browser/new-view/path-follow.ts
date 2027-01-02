// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Notes and markers belong to paths. This tells their stores when a file or folder
// that carries some moved, so they can follow it:
//   - moved or renamed in SutIDE: at once;
//   - moved or renamed outside (git mv, Finder, a branch switch): guessed from the file
//     changes, only for the few removed paths that carry notes or marks, so it stays cheap in
//     huge repositories. A removed path whose twin can't be told apart keeps its notes and marks;
//     they come back if the file does. Copies are not followed: a copy starts clean (Ben, 2 Jan).

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileChangeType, FileOperation } from '@theia/filesystem/lib/common/files';
import { baseOf, parentOf } from './paths.js';

export interface PathMove {
    /** paths from the project root */
    readonly from: string;
    readonly to: string;
}

@injectable()
export class PathFollow {

    @inject(FileService) protected readonly fileService: FileService;

    protected root: URI | undefined;
    protected listening = false;
    /** each store's paths that carry its data */
    protected readonly owners: (() => Iterable<string>)[] = [];
    protected removed = new Set<string>();
    protected added = new Set<string>();
    protected timer = 0;

    protected readonly onDidMoveEmitter = new Emitter<PathMove>();
    readonly onDidMove: Event<PathMove> = this.onDidMoveEmitter.event;

    setRoot(root: URI | undefined): void {
        this.root = root;
        this.removed.clear();
        this.added.clear();
        this.listen();
    }

    owns(paths: () => Iterable<string>): void {
        this.owners.push(paths);
    }

    /** Which of these paths carry data, or hold something that does. One look at the data, however many paths. */
    protected carrying(paths: Set<string>): Set<string> {
        const hit = new Set<string>();
        for (const owned of paths.size ? this.owners : []) {
            for (const own of owned()) {
                for (let p = own; p; p = parentOf(p)) {
                    if (paths.has(p)) {
                        hit.add(p);
                    }
                }
            }
        }
        return hit;
    }

    protected rel(uri: URI): string | undefined {
        const p = this.root?.relative(uri)?.toString();
        return p && !p.startsWith('.sutide/') && p !== '.sutide' && !p.startsWith('.git/') ? p : undefined;
    }

    protected listen(): void {
        if (this.listening) {
            return;
        }
        this.listening = true;
        this.fileService.onDidRunOperation(e => {
            if (!e.isOperation(FileOperation.MOVE)) {
                return;
            }
            const from = this.rel(e.resource);
            const to = e.target && this.rel(e.target.resource);
            if (from && to && from !== to && this.carrying(new Set([from])).size) {
                this.onDidMoveEmitter.fire({ from, to });
            }
        });
        this.fileService.onDidFilesChange(e => {
            const deleted = new Set<string>();
            for (const c of e.changes) {
                const p = this.rel(c.resource);
                if (!p) {
                    continue;
                }
                if (c.type === FileChangeType.DELETED) {
                    deleted.add(p);
                } else if (c.type === FileChangeType.ADDED) {
                    this.added.add(p);
                }
            }
            const carrying = this.carrying(deleted);
            deleted.forEach(p => carrying.has(p) && this.removed.add(p));
            if (this.removed.size || this.added.size) {
                /* one batch per burst of changes (a branch switch is many) */
                window.clearTimeout(this.timer);
                this.timer = window.setTimeout(() => this.settle(), 600);
            }
        });
    }

    /** A removed path that carries data, and one added path that is clearly the same file: it moved. */
    protected async settle(): Promise<void> {
        const removed = [...this.removed].sort((a, b) => a.length - b.length);
        const added = [...this.added];
        this.removed.clear();
        this.added.clear();
        const root = this.root;
        if (!root || !removed.length || !added.length) {
            return;
        }
        const done: string[] = [];
        const used = new Set<string>();
        for (const from of removed) {
            if (done.some(d => from.startsWith(d + '/')) || await this.fileService.exists(root.resolve(from))) {
                continue;
            }
            const free = added.filter(a => !used.has(a) && !done.some(d => a.startsWith(d + '/')));
            /* moved: the only new path with the same name; renamed: the only new path in the same folder */
            let twins = free.filter(a => baseOf(a) === baseOf(from));
            if (twins.length !== 1) {
                const inDir = free.filter(a => parentOf(a) === parentOf(from));
                const goneInDir = removed.filter(r => parentOf(r) === parentOf(from));
                twins = inDir.length === 1 && goneInDir.length === 1 ? inDir : [];
            }
            const to = twins[0];
            if (to && await this.fileService.exists(root.resolve(to))) {
                used.add(to);
                done.push(from);
                this.onDidMoveEmitter.fire({ from, to });
            }
        }
    }
}
