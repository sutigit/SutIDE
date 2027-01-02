// *****************************************************************************
// Folder map data: reads the open project's folders from the real file system,
// one directory listing at a time, caches them, keeps them fresh when files
// change on disk, and marks ignored entries (files.exclude and every .gitignore that applies).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { parse, ParsedExpression } from '@theia/core/lib/common/glob';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileChangesEvent, FileChangeType } from '@theia/filesystem/lib/common/files';
import { FileSystemPreferences } from '@theia/filesystem/lib/common/filesystem-preferences';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import ignore from 'ignore';
import { SutideTreeServer, TreeListing } from '../../common/sutide-tree-protocol.js';
import { GitState } from './git-state.js';
import { baseOf, parentOf } from './paths.js';

export interface MapEntry {
    /** Path relative to the project root, '' for the root itself. */
    readonly path: string;
    readonly name: string;
    readonly uri: URI;
    readonly isDir: boolean;
    ignored: boolean;
    /** removed since the last commit (git): not on disk, shown in its old place */
    ghost?: boolean;
}

/** An entry inside a folder. Its URI is made when it is asked for: a big project has far more entries than are ever opened. */
class ChildEntry implements MapEntry {
    readonly path: string;
    ignored = false;
    protected _uri: URI | undefined;

    constructor(protected readonly dir: MapEntry, readonly name: string, readonly isDir: boolean, readonly ghost?: boolean) {
        this.path = dir.path ? `${dir.path}/${name}` : name;
    }

    get uri(): URI {
        return this._uri ??= this.dir.uri.resolve(this.name);
    }
}

export interface FolderCounts {
    folders: number;
    files: number;
}

type IgnoreMatcher = ReturnType<typeof ignore.default>;

const LOAD_CONCURRENCY = 24;
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** folders first, then by name */
const sorted = (list: MapEntry[]) => list.sort((a, b) => (a.isDir === b.isDir ? COLLATOR.compare(a.name, b.name) : a.isDir ? -1 : 1));

/** Is the path one of these folders, or inside one ('' is the whole project)? */
const within = (path: string, dirs: Set<string>): boolean => {
    for (let p = path; p; p = parentOf(p)) {
        if (dirs.has(p)) {
            return true;
        }
    }
    return dirs.has('');
};

@injectable()
export class FolderMapModel {

    @inject(FileService) protected readonly fileService: FileService;
    @inject(WorkspaceService) protected readonly workspaceService: WorkspaceService;
    @inject(FileSystemPreferences) protected readonly fsPreferences: FileSystemPreferences;
    @inject(SutideTreeServer) protected readonly treeServer: SutideTreeServer;
    @inject(GitState) protected readonly git: GitState;

    /** Structure changed (files added/removed, ignore rules, root): re-lay out. */
    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    /** More listings arrived (counts and badges can be filled in): redraw only. */
    protected readonly onDidLoadEmitter = new Emitter<void>();
    readonly onDidLoad: Event<void> = this.onDidLoadEmitter.event;

    protected _root: MapEntry | undefined;
    protected _ready = false;
    protected _showIgnored = false;
    protected generation = 0;

    protected readonly listings = new Map<string, MapEntry[]>();
    /** each listing without its ignored entries, made once: a listing is replaced, never changed */
    protected visible = new WeakMap<MapEntry[], MapEntry[]>();
    protected readonly pending = new Map<string, Promise<MapEntry[]>>();
    protected excludes: ParsedExpression | undefined;
    /** .gitignore files of the root and its parents up to the git repository root, with the root's path inside each. */
    protected gitignores: { matcher: IgnoreMatcher; prefix: string }[] = [];
    /** .gitignore files inside the project, by the folder that holds them. */
    protected readonly nestedGitignores = new Map<string, IgnoreMatcher>();

    protected changeTimer: number | undefined;
    protected loadTimer: number | undefined;

    get root(): MapEntry | undefined { return this._root; }
    /** True once the workspace roots are known (with or without a project). */
    get ready(): boolean { return this._ready; }

    get showIgnored(): boolean { return this._showIgnored; }
    set showIgnored(show: boolean) {
        if (show !== this._showIgnored) {
            this._showIgnored = show;
            this.fireChange(true);
        }
    }

    @postConstruct()
    protected init(): void {
        this.updateExcludes();
        this.workspaceService.roots.then(roots => this.setRoot(roots[0]?.resource));
        this.workspaceService.onWorkspaceChanged(roots => this.setRoot(roots[0]?.resource));
        this.fileService.onDidFilesChange(event => this.onFilesChanged(event));
        this.git.onDidChange(() => this.applyGhosts());
        this.fsPreferences.onPreferenceChanged(event => {
            if (event.preferenceName === 'files.exclude') {
                this.updateExcludes();
                this.reflagAll();
                this.fireChange(true);
            }
        });
    }

    protected async setRoot(uri: URI | undefined): Promise<void> {
        if (this._ready && uri?.toString() === this._root?.uri.toString()) {
            return;
        }
        this.generation++;
        this.listings.clear();
        this.pending.clear();
        this.nestedGitignores.clear();
        this._root = uri ? { path: '', name: uri.path.base || uri.path.toString(), uri, isDir: true, ignored: false } : undefined;
        await this.loadGitignore();
        this._ready = true;
        this.fireChange(true);
    }

    // ---------------------------------------------------------------- queries

    /** Visible entries of a loaded folder, folders first, or undefined while not loaded. The same list until something in it changes. */
    children(path: string): readonly MapEntry[] | undefined {
        const all = this.listings.get(path);
        if (!all || this._showIgnored) {
            return all;
        }
        let list = this.visible.get(all);
        if (!list) {
            list = all.some(e => e.ignored) ? all.filter(e => !e.ignored) : all;
            this.visible.set(all, list);
        }
        return list;
    }

    counts(path: string): FolderCounts | undefined {
        const kids = this.children(path);
        if (!kids) {
            return undefined;
        }
        const folders = kids.filter(k => k.isDir).length;
        return { folders, files: kids.length - folders };
    }

    /** The entry at `path`, if its parent folder is loaded ('' is the root). */
    entry(path: string): MapEntry | undefined {
        if (path === '') {
            return this._root;
        }
        const parent = parentOf(path);
        return this.listings.get(parent)?.find(e => e.path === path);
    }

    /** Whether a folder's listing has been read. */
    isLoaded(path: string): boolean {
        return this.listings.has(path);
    }

    isFolder(path: string): boolean {
        if (path === '') {
            return !!this._root;
        }
        const parent = parentOf(path);
        const name = baseOf(path);
        return !!this.children(parent)?.some(e => e.isDir && e.name === name);
    }

    // ---------------------------------------------------------------- loading

    protected treeLoading: Promise<void> | undefined;
    protected treeAgain = false;

    /**
     * Reads every visible folder of the project, a whole depth level per round trip
     * (the Atlas View shows the whole project). Folders already read are kept.
     * Ignored folders are only read while ignored files are shown.
     */
    loadTree(): Promise<void> {
        if (this.treeLoading) {
            this.treeAgain = true;
            return this.treeLoading;
        }
        const run = async (): Promise<void> => {
            do {
                this.treeAgain = false;
                await this.loadTreeOnce();
            } while (this.treeAgain);
        };
        this.treeLoading = run().finally(() => this.treeLoading = undefined);
        return this.treeLoading;
    }

    protected async loadTreeOnce(): Promise<void> {
        const root = this._root;
        if (!root) {
            return;
        }
        const generation = this.generation;
        const fileScheme = root.uri.scheme === 'file';
        let level: MapEntry[] = [root];
        for (let depth = 0; level.length && depth < 64; depth++) {
            const missing = level.filter(e => !this.listings.has(e.path));
            if (fileScheme) {
                for (let i = 0; i < missing.length; i += 4000) {
                    const chunk = missing.slice(i, i + 4000);
                    let lists: TreeListing[];
                    try {
                        lists = await this.treeServer.list(chunk.map(e => e.uri.path.fsPath()));
                    } catch {
                        await this.loadAll(chunk);
                        continue;
                    }
                    if (generation !== this.generation) {
                        return;
                    }
                    let t = performance.now();
                    for (let k = 0; k < chunk.length; k++) {
                        await this.accept(chunk[k], lists[k]);
                        /* keep frames short: give the screen a turn every few milliseconds */
                        if (performance.now() - t > 6) {
                            await new Promise(r => setTimeout(r, 0));
                            t = performance.now();
                            if (generation !== this.generation) {
                                return;
                            }
                        }
                    }
                    this.fireLoad();
                }
            } else {
                await this.loadAll(missing);
            }
            if (generation !== this.generation) {
                return;
            }
            level = level.flatMap(e => (this.listings.get(e.path) ?? []).filter(c => c.isDir && (this._showIgnored || !c.ignored)));
        }
    }

    /** Stores a listing read by the tree server, with the same rules as `read`. */
    protected async accept(entry: MapEntry, raw: TreeListing): Promise<void> {
        if (this.listings.has(entry.path)) {
            return;
        }
        if (entry.ghost) {
            const list = await this.read(entry);
            if (!this.listings.has(entry.path)) {
                this.pending.delete(entry.path);
                this.listings.set(entry.path, list);
            }
            return;
        }
        this.nestedGitignores.delete(entry.path);
        if (raw && entry.path !== '' && raw.some(([n, d]) => n === '.gitignore' && !d)) {
            try {
                const content = await this.fileService.read(entry.uri.resolve('.gitignore'));
                this.nestedGitignores.set(entry.path, ignore.default().add(content.value));
            } catch {
                // unreadable: no rules
            }
        }
        const list = (raw ?? []).map(([name, isDir]) => this.child(entry, name, isDir));
        this.pending.delete(entry.path);
        this.listings.set(entry.path, this.withGhosts(entry, list));
    }

    /** An entry read from disk, with the ignore rules as they are now. */
    protected child(dir: MapEntry, name: string, isDir: boolean): MapEntry {
        const e = new ChildEntry(dir, name, isDir);
        e.ignored = this.isIgnored(e);
        return e;
    }

    async ensureFolder(entry: MapEntry): Promise<readonly MapEntry[]> {
        await this.load(entry);
        return this.children(entry.path) ?? [];
    }

    protected async loadAll(entries: MapEntry[]): Promise<void> {
        let next = 0;
        const worker = async () => {
            while (next < entries.length) {
                await this.load(entries[next++]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(LOAD_CONCURRENCY, entries.length) }, worker));
    }

    protected load(entry: MapEntry): Promise<MapEntry[]> {
        const cached = this.listings.get(entry.path);
        if (cached) {
            return Promise.resolve(cached);
        }
        let pending = this.pending.get(entry.path);
        if (!pending) {
            const generation = this.generation;
            pending = this.read(entry).then(list => {
                if (generation === this.generation && this.pending.get(entry.path) === pending) {
                    this.listings.set(entry.path, list);
                    this.pending.delete(entry.path);
                    this.fireLoad();
                }
                return list;
            });
            this.pending.set(entry.path, pending);
        }
        return pending;
    }

    protected async read(entry: MapEntry): Promise<MapEntry[]> {
        if (entry.ghost) {
            /* a removed folder: what it held in the last commit */
            const raw = await this.git.headList(entry.path);
            return sorted(raw.map(([name, isDir]) => new ChildEntry(entry, name, isDir, true)));
        }
        try {
            const stat = await this.fileService.resolve(entry.uri);
            /* a folder's own .gitignore applies to everything below it */
            this.nestedGitignores.delete(entry.path);
            if (entry.path !== '' && stat.children?.some(c => c.name === '.gitignore' && c.isFile)) {
                try {
                    const content = await this.fileService.read(entry.uri.resolve('.gitignore'));
                    this.nestedGitignores.set(entry.path, ignore.default().add(content.value));
                } catch {
                    // unreadable: no rules
                }
            }
            return this.withGhosts(entry, (stat.children ?? []).map(child => this.child(entry, child.name, child.isDirectory)));
        } catch {
            return this.withGhosts(entry, []);
        }
    }

    // ---------------------------------------------------------------- ignore rules

    protected updateExcludes(): void {
        const expression = this.fsPreferences['files.exclude'] ?? {};
        this.excludes = parse(expression);
    }

    protected async loadGitignore(): Promise<void> {
        this.gitignores = [];
        if (!this._root) {
            return;
        }
        let dir = this._root.uri;
        let prefix = '';
        for (let i = 0; i < 12; i++) {
            try {
                const content = await this.fileService.read(dir.resolve('.gitignore'));
                this.gitignores.push({ matcher: ignore.default().add(content.value), prefix });
            } catch {
                // no .gitignore here
            }
            const isRepoRoot = await this.fileService.exists(dir.resolve('.git'));
            const parent = dir.parent;
            if (isRepoRoot || parent.toString() === dir.toString()) {
                break;
            }
            prefix = `${dir.path.base}/${prefix}`;
            dir = parent;
        }
    }

    protected isIgnored(entry: MapEntry): boolean {
        if (this.excludes && this.excludes(entry.path, entry.name)) {
            return true;
        }
        try {
            const rel = entry.isDir ? `${entry.path}/` : entry.path;
            if (this.gitignores.some(g => g.matcher.ignores(g.prefix + rel))) {
                return true;
            }
            if (this.nestedGitignores.size) {
                /* the folders the entry is in, outermost first */
                for (let i = entry.path.indexOf('/'); i > 0; i = entry.path.indexOf('/', i + 1)) {
                    if (this.nestedGitignores.get(entry.path.slice(0, i))?.ignores(rel.slice(i + 1))) {
                        return true;
                    }
                }
            }
            return false;
        } catch {
            return false;
        }
    }

    protected reflagAll(): void {
        this.visible = new WeakMap();
        for (const list of this.listings.values()) {
            for (const e of list) {
                e.ignored = this.isIgnored(e);
            }
        }
    }

    // ---------------------------------------------------------------- removed files and folders (git)

    /** removed files and folders by the folder that held them, as git last said */
    protected ghostMap = new Map<string, [string, boolean][]>();

    /** A folder's entries from disk with its removed ones put back in place, sorted. */
    protected withGhosts(dir: MapEntry, list: MapEntry[]): MapEntry[] {
        const g = this.ghostMap.get(dir.path);
        if (g) {
            const have = new Set(list.map(e => e.name));
            for (const [name, isDir] of g) {
                if (!have.has(name)) {
                    list.push(new ChildEntry(dir, name, isDir, true));
                }
            }
        }
        return sorted(list);
    }

    /** Git changed: the folders that gain or lose removed entries are put together again. */
    protected applyGhosts(): void {
        const next = this.git.ghosts(), was = this.ghostMap;
        this.ghostMap = next;
        let changed = false;
        for (const dir of new Set([...was.keys(), ...next.keys()])) {
            const list = this.listings.get(dir), e = this.entry(dir);
            if (!list || !e) {
                continue;
            }
            const before = list.filter(x => x.ghost).map(x => x.name).join('/');
            const merged = this.withGhosts(e, list.filter(x => !x.ghost || e.ghost));
            if (merged.filter(x => x.ghost).map(x => x.name).join('/') !== before) {
                this.listings.set(dir, merged);
                changed = true;
                /* a folder that came back (a checkout): forget what was read of it from git */
                for (const x of list) {
                    if (x.ghost && x.isDir && !merged.includes(x)) {
                        for (const key of [...this.listings.keys()]) {
                            if (key === x.path || key.startsWith(x.path + '/')) {
                                this.listings.delete(key);
                            }
                        }
                    }
                }
            }
        }
        if (changed) {
            this.fireChange(false);
        }
    }

    // ---------------------------------------------------------------- live updates

    protected onFilesChanged(event: FileChangesEvent): void {
        const root = this._root;
        if (!root) {
            return;
        }
        /* folders whose listing goes, with everything below them: taken out in one pass, however many were removed */
        const gone = new Set<string>();
        const reread = new Set<string>();
        for (const change of event.changes) {
            const rel = root.uri.relative(change.resource)?.toString();
            if (rel === undefined) {
                continue;
            }
            if (rel === '.gitignore') {
                this.loadGitignore().then(() => {
                    this.reflagAll();
                    this.fireChange(true);
                });
            }
            const parent = parentOf(rel);
            if (rel.endsWith('/.gitignore')) {
                /* a nested .gitignore changed: re-read that folder and everything below it */
                gone.add(parent);
            }
            /* something added or removed: read the folder again, keeping what is shown until the new listing is in */
            if (rel !== '' && change.type !== FileChangeType.UPDATED && this.listings.has(parent) && !within(parent, gone)) {
                reread.add(parent);
            }
            if (change.type === FileChangeType.DELETED) {
                gone.add(rel);
            }
        }
        if (gone.size) {
            let changed = false;
            for (const key of [...this.listings.keys()]) {
                if (within(key, gone)) {
                    this.listings.delete(key);
                    changed = true;
                }
            }
            if (changed) {
                this.fireChange(false);
            }
        }
        for (const path of reread) {
            this.reread(path);
        }
    }

    protected async reread(path: string): Promise<void> {
        const entry = this.entry(path);
        if (!entry) {
            return;
        }
        const generation = this.generation;
        this.pending.delete(path);
        const list = await this.read(entry);
        if (generation !== this.generation || !this.listings.has(path)) {
            return;
        }
        this.listings.set(path, list);
        /* the whole tree stays loaded: new folders get their listings too */
        await this.loadAll(list.filter(e => e.isDir && !e.ignored && !this.listings.has(e.path)));
        this.fireChange(false);
    }

    protected fireChange(now: boolean): void {
        window.clearTimeout(this.changeTimer);
        if (now) {
            this.onDidChangeEmitter.fire();
        } else {
            this.changeTimer = window.setTimeout(() => this.onDidChangeEmitter.fire(), 150);
        }
    }

    protected fireLoad(): void {
        if (this.loadTimer === undefined) {
            this.loadTimer = window.setTimeout(() => {
                this.loadTimer = undefined;
                this.onDidLoadEmitter.fire();
            }, 60);
        }
    }
}
