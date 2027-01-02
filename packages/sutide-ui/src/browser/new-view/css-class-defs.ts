// *****************************************************************************
// gd on a CSS class name: no language server links a class in the markup or the
// script (className="card", class="card", clsx('card'), styles.card) to the rule
// that styles it, so SutIDE finds it: a ripgrep search of the project's CSS, SCSS,
// Sass and Less files for the selector (git-ignored files, packages and build output left out), and for BEM
// names also the nested `&__title` under `.card`. A CSS module (styles.card) looks
// only in the file it imports.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { SearchInWorkspaceService } from '@theia/search-in-workspace/lib/browser/search-in-workspace-service';
import { SearchInWorkspaceResult, LinePreview } from '@theia/search-in-workspace/lib/common/search-in-workspace-interface';

/** the bits of Monaco's text model this needs */
export interface ClassModel {
    uri: { toString(): string };
    getLanguageId(): string;
    getLineCount(): number;
    getLineContent(line: number): string;
}

export interface ClassTarget { uri: string; line: number; column: number; text: string }

export interface ClassAt {
    name: string;
    /** true: surely a class (go straight to the stylesheets); false: a string that may be one (after the language server) */
    sure: boolean;
    /** a CSS module's stylesheet: look only there */
    module?: string;
    /** the place itself, when gd was pressed in a stylesheet */
    self?: { uri: string; line: number };
}

const STYLE_LANGS = new Set(['css', 'scss', 'sass', 'less']);
const STYLE_FILE = /\.(css|scss|sass|less)$/i;
const GLOBS = ['*.css', '*.scss', '*.sass', '*.less'];
/** never the source of a rule: installed packages, build output, caches, minified copies (even when git keeps them) */
const SKIP = ['node_modules', 'bower_components', 'jspm_packages', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.svelte-kit',
    '.angular', '.output', '.cache', '.parcel-cache', '.turbo', '.vercel', '.yarn', 'storybook-static', '*.min.css', '*.bundle.css', '*.css.map'];
/** words before a string that make it a list of classes */
const CLASS_HINT = /(\bclass(Name|List|es)?\b|\bclsx\b|\bclassnames\b|\bcn\b|\bcx\b|\bcva\b|\btw\b|\bngClass\b|:class\b|class:)[^;{}]*$/i;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

@injectable()
export class CssClassDefs {

    @inject(SearchInWorkspaceService) protected readonly search: SearchInWorkspaceService;
    @inject(FileService) protected readonly files: FileService;

    /** The class name under the cursor, if it looks like one. */
    classAt(model: ClassModel, line: number, column: number): ClassAt | undefined {
        const text = model.getLineContent(line);
        let a = column - 1, b = column - 1;
        const w = /[\w-]/;
        while (a > 0 && w.test(text[a - 1])) { a--; }
        while (b < text.length && w.test(text[b])) { b++; }
        const name = text.slice(a, b);
        if (!/^-?[A-Za-z_][\w-]*$/.test(name)) {
            return undefined;
        }
        const before = text.slice(0, a);
        if (STYLE_LANGS.has(model.getLanguageId())) {
            return before.endsWith('.') ? { name, sure: true, self: { uri: model.uri.toString(), line } } : undefined;
        }
        /* a CSS module: styles.card or styles['card'] with styles imported from a stylesheet */
        const obj = /(\w+)(?:\.|\?\.|\[\s*['"`])$/.exec(before)?.[1];
        const module = obj && this.moduleOf(model, obj);
        if (module) {
            return { name, sure: true, module };
        }
        /* in a string: a class when what comes before it says so (className=, class=, clsx( ...) */
        const quote = this.openQuote(before);
        if (quote < 0) {
            return undefined;
        }
        let lead = text.slice(0, quote);
        for (let l = line - 1; l > 0 && l >= line - 3 && lead.length < 300; l--) {
            lead = model.getLineContent(l) + '\n' + lead;
        }
        return { name, sure: CLASS_HINT.test(lead) };
    }

    /** Where the class is styled, the likeliest first. */
    async find(model: ClassModel, at: ClassAt): Promise<ClassTarget[]> {
        const here = model.uri.toString();
        const names = [at.name];
        if (at.module && /[a-z][A-Z]/.test(at.name)) {
            /* CSS modules' camelCase: styles.cardTitle is .card-title */
            names.push(at.name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase());
        }
        let found = await this.grep(`\\.(${names.map(esc).join('|')})([^\\w-]|$)`, at.module);
        if (!found.length) {
            found = await this.nested(names[names.length - 1], at.module);
        }
        if (at.self) {
            found = found.filter(t => t.uri !== at.self!.uri || t.line !== at.self!.line);
        }
        const dir = here.slice(0, here.lastIndexOf('/') + 1);
        const near = (u: string) => { let i = 0; while (i < u.length && u[i] === dir[i]) { i++; } return i; };
        /* the plain rule (.card {) first, then rules that start with it, then the rest */
        const starts = (t: ClassTarget) => names.some(n => new RegExp(`^\\.${esc(n)}\\s*(\\{.*)?$`).test(t.text)) ? 0
            : names.some(n => new RegExp(`^\\.${esc(n)}([^\\w-]|$)`).test(t.text)) ? 1 : 2;
        return found.sort((x, y) => starts(x) - starts(y) || near(y.uri) - near(x.uri) || (x.uri < y.uri ? -1 : x.uri > y.uri ? 1 : x.line - y.line));
    }

    /** BEM in SCSS / Less: .card { &__title { } } styles card__title */
    protected async nested(name: string, only?: string): Promise<ClassTarget[]> {
        const splits: { prefix: string; suffix: string }[] = [];
        for (let i = 1; i < name.length; i++) {
            if ((name[i] === '-' || name[i] === '_') && /[\w]/.test(name[i - 1])) {
                splits.push({ prefix: name.slice(0, i), suffix: name.slice(i) });
            }
        }
        if (!splits.length) {
            return [];
        }
        const hits = await this.grep(`&(${splits.map(s => esc(s.suffix)).join('|')})([^\\w-]|$)`, only);
        const out: ClassTarget[] = [];
        const texts = new Map<string, string[] | undefined>();
        for (const h of hits) {
            if (!texts.has(h.uri)) {
                texts.set(h.uri, await this.files.read(new URI(h.uri)).then(c => c.value.split('\n'), () => undefined));
            }
            const lines = texts.get(h.uri);
            const s = splits.find(x => new RegExp(`&${esc(x.suffix)}([^\\w-]|$)`).test(h.text));
            if (!lines || !s) {
                continue;
            }
            /* the parent rule: .card above it in the same file */
            const parent = new RegExp(`\\.${esc(s.prefix)}([^\\w-]|$)`);
            if (lines.slice(0, h.line - 1).some(l => parent.test(l))) {
                out.push(h);
            }
        }
        return out;
    }

    protected async grep(regex: string, only?: string): Promise<ClassTarget[]> {
        const out: ClassTarget[] = [];
        const include = only ? [only.slice(only.lastIndexOf('/') + 1)] : GLOBS;
        const same = (u: string) => new URI(u).toString() === only;
        return new Promise<ClassTarget[]>(resolve => {
            let id = -1, done = false;
            const finish = () => { if (!done) { done = true; resolve(out); } };
            const timer = window.setTimeout(() => { if (id >= 0) { this.search.cancel(id); } finish(); }, 8000);
            this.search.search(regex, {
                onResult: (_id: number, r: SearchInWorkspaceResult) => {
                    if (only && !same(r.fileUri)) {
                        return;
                    }
                    for (const m of r.matches) {
                        const text = typeof m.lineText === 'string' ? m.lineText : (m.lineText as LinePreview).text;
                        out.push({ uri: r.fileUri, line: m.line, column: m.character, text: text.trim() });
                    }
                },
                onDone: () => { window.clearTimeout(timer); finish(); }
            }, { useRegExp: true, matchCase: true, include, exclude: only ? undefined : SKIP, maxResults: 200 }).then(n => { id = n; }, () => { window.clearTimeout(timer); finish(); });
        });
    }

    /** The stylesheet a CSS module name is imported from (import styles from './x.module.scss'), if any. */
    protected moduleOf(model: ClassModel, obj: string): string | undefined {
        const o = esc(obj);
        const re = new RegExp(`(?:import\\s+(?:\\*\\s+as\\s+)?${o}\\s+from\\s*|(?:const|let|var)\\s+${o}\\s*=\\s*require\\(\\s*)['"]([^'"]+)['"]`);
        const n = Math.min(model.getLineCount(), 300);
        for (let l = 1; l <= n; l++) {
            const m = re.exec(model.getLineContent(l));
            if (m && STYLE_FILE.test(m[1]) && m[1].startsWith('.')) {
                return new URI(model.uri.toString()).parent.resolve(m[1]).normalizePath().toString();
            }
        }
        return undefined;
    }

    /** Where the string the cursor is in starts on this line (-1: not in a string). */
    protected openQuote(before: string): number {
        let q = '', at = -1;
        for (let i = 0; i < before.length; i++) {
            const c = before[i];
            if (c === '\\') {
                i++;
            } else if (q) {
                if (c === q) { q = ''; at = -1; }
            } else if (c === '"' || c === '\'' || c === '`') {
                q = c; at = i;
            }
        }
        return at;
    }
}
