// *****************************************************************************
// Copyright (C) 2026 SutIDE contributors.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Notes on folders, files and lines, kept as plain Markdown in the project:
//   .sutide/notes/<file path>.md         the file's note, then a "## Line N" section per line
//   .sutide/notes/<folder path>/_folder.md   a folder's note (the project root: .sutide/notes/_folder.md)
// The layout is a proposal; everything about it lives in this file so it is easy to change.

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';

export const NOTES_DIR = '.sutide/notes';
const FOLDER_FILE = '_folder.md';
const LINE_HEAD = /^## Line (\d+)\s*$/;

export interface FileNotes {
    /** the note on the file itself */
    note?: string;
    /** line number (1-based) → note */
    lines: Map<number, string>;
}

@injectable()
export class NotesStore {

    @inject(FileService) protected readonly fileService: FileService;
    @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService;

    protected root: URI | undefined;
    protected folders = new Map<string, string>();
    protected files = new Map<string, FileNotes>();
    protected gen = 0;

    protected readonly onDidChangeEmitter = new Emitter<string>();
    /** fires with the path of the folder or file whose notes changed ('' for a reload) */
    readonly onDidChange: Event<string> = this.onDidChangeEmitter.event;

    /** Reads every note of the project (the notes folder is small: one file per noted file or folder). */
    async load(root: URI | undefined): Promise<void> {
        const gen = ++this.gen;
        this.root = root;
        this.folders.clear();
        this.files.clear();
        if (!root) {
            return;
        }
        const base = root.resolve(NOTES_DIR);
        const todo: URI[] = [base];
        while (todo.length) {
            const dir = todo.shift()!;
            let stat;
            try {
                stat = await this.fileService.resolve(dir);
            } catch {
                continue;
            }
            for (const c of stat.children ?? []) {
                if (c.isDirectory) {
                    todo.push(c.resource);
                } else if (c.name.endsWith('.md')) {
                    try {
                        const text = (await this.fileService.read(c.resource)).value;
                        if (gen !== this.gen) {
                            return;
                        }
                        const rel = base.relative(c.resource)?.toString() ?? '';
                        this.accept(rel, text);
                    } catch { /* unreadable note: skip */ }
                }
            }
        }
        if (gen === this.gen) {
            this.onDidChangeEmitter.fire('');
        }
    }

    protected accept(rel: string, text: string): void {
        if (rel === FOLDER_FILE || rel.endsWith('/' + FOLDER_FILE)) {
            const t = text.trim();
            if (t) {
                this.folders.set(rel.slice(0, -FOLDER_FILE.length).replace(/\/$/, ''), t);
            }
            return;
        }
        const n = parse(text);
        if (n.note || n.lines.size) {
            this.files.set(rel.slice(0, -3), n);
        }
    }

    /** whether a folder or file (or one of its lines) has a note */
    has(path: string): boolean {
        return this.folders.has(path) || this.files.has(path);
    }

    get(path: string, isDir: boolean): string {
        return (isDir ? this.folders.get(path) : this.files.get(path)?.note) ?? '';
    }

    lines(path: string): Map<number, string> {
        return this.files.get(path)?.lines ?? new Map();
    }

    /** Sets (or with empty text deletes) the note on a folder or file. */
    async set(path: string, isDir: boolean, text: string): Promise<void> {
        text = text.trim();
        if (isDir) {
            if (text) {
                this.folders.set(path, text);
            } else {
                this.folders.delete(path);
            }
            await this.write(path ? `${path}/${FOLDER_FILE}` : FOLDER_FILE, text);
        } else {
            const n: FileNotes = this.files.get(path) ?? { lines: new Map() };
            n.note = text || undefined;
            await this.putFile(path, n);
        }
        this.onDidChangeEmitter.fire(path);
    }

    /** Sets (or with empty text deletes) the note on one line of a file. */
    async setLine(path: string, line: number, text: string): Promise<void> {
        text = text.trim();
        const n: FileNotes = this.files.get(path) ?? { lines: new Map() };
        if (text) {
            n.lines.set(line, text);
        } else {
            n.lines.delete(line);
        }
        await this.putFile(path, n);
        this.onDidChangeEmitter.fire(path);
    }

    /** All of a file's line notes at once, after the code moved them. */
    async moveLines(path: string, lines: Map<number, string>): Promise<void> {
        const n = this.files.get(path);
        if (!n) {
            return;
        }
        n.lines = lines;
        await this.putFile(path, n);
        this.onDidChangeEmitter.fire(path);
    }

    protected async putFile(path: string, n: FileNotes): Promise<void> {
        if (n.note || n.lines.size) {
            this.files.set(path, n);
        } else {
            this.files.delete(path);
        }
        await this.write(`${path}.md`, n.note || n.lines.size ? format(n) : '');
    }

    /** Writes a notes file; an empty one is deleted. */
    protected async write(rel: string, text: string): Promise<void> {
        if (!this.root) {
            return;
        }
        const uri = this.root.resolve(NOTES_DIR).resolve(rel);
        if (text) {
            await this.fileService.writeFile(uri, BinaryBuffer.fromString(text.endsWith('\n') ? text : text + '\n'));
        } else if (await this.fileService.exists(uri)) {
            await this.fileService.delete(uri);
        }
    }
}

function parse(text: string): FileNotes {
    const lines = new Map<number, string>();
    const head: string[] = [];
    let cur: { n: number; body: string[] } | undefined;
    const flush = () => {
        if (cur) {
            const t = cur.body.join('\n').trim();
            if (t) {
                lines.set(cur.n, t);
            }
        }
    };
    for (const l of text.split(/\r?\n/)) {
        const m = LINE_HEAD.exec(l);
        if (m) {
            flush();
            cur = { n: +m[1], body: [] };
        } else if (cur) {
            cur.body.push(l);
        } else {
            head.push(l);
        }
    }
    flush();
    const note = head.join('\n').trim();
    return { note: note || undefined, lines };
}

function format(n: FileNotes): string {
    const parts: string[] = [];
    if (n.note) {
        parts.push(n.note);
    }
    for (const [line, t] of [...n.lines].sort((a, b) => a[0] - b[0])) {
        parts.push(`## Line ${line}\n\n${t}`);
    }
    return parts.join('\n\n') + '\n';
}
