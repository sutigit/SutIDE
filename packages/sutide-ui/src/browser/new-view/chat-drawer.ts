// *****************************************************************************
// The AI chat (⌘L): a drawer from the right, beside the three views.
//
// The views shift beside it (in the File View only the editor narrows). A fresh
// chat shows the focused item's details, read from disk and git in the
// background; then the conversation, with the model's steps (thinking, tools,
// permission cards) visible in it. History is an extension behind the clock.
// Behaviour follows the approved prototype; the look is SutIDE's own.
//
// The chat explains and inspects. It never edits code: its agent only has
// tools that read (see sutide-chat-server.ts).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { isOSX } from '@theia/core/lib/common/os';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { ChatEvent, GitDetails, PlanItem, StatDetails, SutideChatClient, SutideChatServer, TallyDetails } from '../../common/sutide-chat-protocol.js';
import { SUTIDE_AI_PROVIDER } from '../sutide-preferences.js';
import { FolderMapModel } from './folder-map-model.js';
import { FolderMapView } from './folder-map-view.js';
import { GitState } from './git-state.js';
import { languageOf } from '../../common/languages.js';
import '../../../src/browser/new-view/chat.css';

@injectable()
export class SutideChatClientImpl implements SutideChatClient {
    protected readonly emitter = new Emitter<{ chatId: string; event: ChatEvent }>();
    readonly onEvent: Event<{ chatId: string; event: ChatEvent }> = this.emitter.event;
    onChatEvent(chatId: string, event: ChatEvent): void {
        this.emitter.fire({ chatId, event });
    }
}

// ---------------------------------------------------------------------- data

interface Att { name: string; size: number; kind: 'image' | 'video' | 'file'; url?: string; data?: string; mediaType?: string; text?: string }
interface ThinkStep { k: 'think'; live: boolean; t0: number; ms: number; text?: string }
interface PlanStep { k: 'plan'; items: PlanItem[]; live?: boolean }
interface ToolStep { k: 'tool'; id: string; name: string; arg: string; res?: string; err?: boolean; live: boolean; ask?: string }
type Step = ThinkStep | PlanStep | ToolStep;
interface Msg {
    me: boolean;
    text: string;
    atts?: { name: string; size: number; kind: Att['kind'] }[];
    alts?: string[];
    v?: number;
    branches?: (Msg[] | null)[];
    open?: boolean;
    editing?: boolean;
    steps?: Step[];
    model?: string;
    stopped?: boolean;
    error?: string;
    fb?: number;
}
interface Chat {
    id: string;
    title: string;
    at: number;
    pin: boolean;
    msgs: Msg[];
    /** Claude Code's session for this chat */
    session?: string;
    /** the session no longer matches the messages (edit, retry, duplicate): the next turn starts over with the transcript */
    stale?: boolean;
    renaming?: boolean;
}
interface Details { stat?: StatDetails | null; tally?: TallyDetails | null; git?: GitDetails | null; gitAt?: number }

const MODELS: [string, string][] = [['Opus 5.6', 'claude-opus-5-6'], ['Sonnet 5.6', 'claude-sonnet-5-6'], ['Haiku 5.5', 'claude-haiku-5-5']];
const HIST_W = 248, CHAT_MIN = 340, VIEW_MIN = 520, ROW_TIMEOUT = 10000;
const PH: Record<string, string[]> = {
    folder: ['What does this do?', 'What does this folder do?', 'Where is this used from?', 'What are the main entry points here?', 'How is this folder organised?', 'What depends on this?', 'What changed here recently?', 'Where would I start reading?', 'What looks risky or fragile here?', 'Which parts are legacy?'],
    file: ['What does this do?', 'Explain this file', 'Who calls into this?', 'What are the side effects here?', 'Walk me through the main function', 'What could break if I change this?', 'Why is this written this way?', 'What changed here recently?', 'Is anything unused here?', 'What does this depend on?'],
    more: ['Go deeper on that', 'Show me where that happens', 'What else uses this?', 'Any edge cases?', 'Explain it more simply', 'What would you read next?']
};
const CMDS: [string, string][] = [['/new', 'Start a new chat'], ['/clear', 'Clear this chat'], ['/model', 'Switch the model'], ['/think', 'Thinking on / off'], ['/attach', 'Attach files'], ['/history', 'Show / hide the history'], ['/help', 'Keys and commands']];

const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const svg = (d: string, w = 16) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    send: svg('<path d="M12 19V5M6 11l6-6 6 6"/>'),
    stop: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg>',
    down: svg('<path d="M12 5v14M6 13l6 6 6-6"/>'),
    edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>', 15),
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>', 15),
    retry: svg('<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/>', 15),
    up: svg('<path d="M7 11v9H4v-9z"/><path d="M7 11l4-7c1.5 0 2.5 1 2.5 2.5V10H19a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 17.8 20H7"/>', 15),
    dn: svg('<path d="M7 13V4H4v9z"/><path d="M7 13l4 7c1.5 0 2.5-1 2.5-2.5V14H19a2 2 0 0 0 2-2.3l-1.2-6A2 2 0 0 0 17.8 4H7"/>', 15),
    more: svg('<circle cx="6" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="18" cy="12" r="1"/>', 15),
    pin: svg('<path d="M9 4h6l-1 5 3 3H7l3-3z"/><path d="M12 15v5"/>', 12),
    chev: svg('<path d="M9 6l6 6-6 6"/>', 12),
    check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 12),
    file: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>', 20),
    folder: svg('<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>', 20),
    at: svg('<circle cx="12" cy="12" r="3.5"/><circle cx="12" cy="12" r="8.5"/>', 12)
};

/** Markdown for answers: fenced code (with Copy), headings, lists, bold, italic, inline code. Unclosed fences render as code while streaming. */
export function md(t: string): string {
    const out: string[] = [];
    const inl = (x: string) => esc(x).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>');
    const LI = /^\s*([-*+]|\d+[.)])\s+/;
    const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    const lines = t.split('\n');
    let para: string[] = [], list: { ol: boolean; items: string[] } | undefined;
    const flush = () => {
        if (para.length) {
            out.push(`<p>${inl(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
            para = [];
        }
        if (list) {
            out.push(`<${list.ol ? 'ol' : 'ul'}>${list.items.map(x => `<li>${inl(x)}</li>`).join('')}</${list.ol ? 'ol' : 'ul'}>`);
            list = undefined;
        }
    };
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const fence = /^(\s*)(```+|~~~+)/.exec(l);
        if (fence) {
            /* a code block, also one indented inside a list */
            flush();
            const code: string[] = [], pad = fence[1].length;
            for (i++; i < lines.length && !new RegExp(`^\\s*${fence[2][0]}{${fence[2].length},}\\s*$`).test(lines[i]); i++) {
                code.push(lines[i].slice(Math.min(pad, /^\s*/.exec(lines[i])![0].length)));
            }
            out.push(`<pre><button class="ch-cpy" type="button" data-a="copycode">Copy</button><code>${esc(code.join('\n'))}</code></pre>`);
            continue;
        }
        if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
            flush();
            const head = cells(l), rows: string[][] = [];
            for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
                rows.push(cells(lines[i]));
            }
            i--;
            out.push(`<div class="ch-tbl"><table><thead><tr>${head.map(c => `<th>${inl(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inl(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
            continue;
        }
        if (!l.trim()) {
            flush();
        } else if (/^#{1,6}\s/.test(l)) {
            flush();
            out.push(`<p class="ch-h">${inl(l.replace(/^#+\s*/, ''))}</p>`);
        } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
            flush();
            out.push('<hr>');
        } else if (LI.test(l)) {
            if (para.length) {
                flush();
            }
            const ol = /^\s*\d/.test(l);
            if (list && list.ol !== ol && !/^\s{2,}/.test(l)) {
                flush();
            }
            list ??= { ol, items: [] };
            list.items.push(l.replace(LI, ''));
        } else if (list && /^\s+\S/.test(l)) {
            list.items[list.items.length - 1] += ' ' + l.trim();
        } else {
            if (list) {
                flush();
            }
            para.push(l.replace(/^>\s?/, ''));
        }
    }
    flush();
    return out.join('');
}

function ago(ms: number): string {
    const s = (Date.now() - ms) / 1000;
    if (s < 60) { return 'just now'; }
    const m = s / 60, h = m / 60, d = h / 24;
    if (m < 60) { return `${Math.floor(m)} minute${m < 2 ? '' : 's'} ago`; }
    if (h < 24) { return `${Math.floor(h)} hour${h < 2 ? '' : 's'} ago`; }
    if (d < 2) { return 'yesterday'; }
    if (d < 14) { return `${Math.floor(d)} days ago`; }
    if (d < 60) { return `${Math.floor(d / 7)} weeks ago`; }
    if (d < 730) { return `${Math.floor(d / 30)} months ago`; }
    return `${Math.floor(d / 365)} years ago`;
}
const fmtSize = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? (n / 1e3).toFixed(1) + ' KB' : n + ' bytes';
const num = (n: number) => n.toLocaleString('en-US');

@injectable()
export class ChatDrawer {

    @inject(SutideChatServer) protected readonly server: SutideChatServer;
    @inject(SutideChatClientImpl) protected readonly client: SutideChatClientImpl;
    @inject(FolderMapView) protected readonly view: FolderMapView;
    @inject(FolderMapModel) protected readonly model: FolderMapModel;
    @inject(StorageService) protected readonly storage: StorageService;
    @inject(PreferenceService) protected readonly preferences: PreferenceService;
    @inject(FileService) protected readonly fileService: FileService;
    @inject(GitState) protected readonly gitState: GitState;

    protected el: HTMLElement;
    protected map: HTMLElement;
    protected q: HTMLTextAreaElement;
    protected conv: HTMLElement;
    protected col: HTMLElement;

    protected isOpen = false;
    protected side = false;
    protected chatW = 0;
    protected chats: Chat[] = [];
    protected cur: Chat | undefined;
    protected gen: { chat: Chat; m: Msg; stopped?: boolean } | undefined;
    protected readonly always = new Map<string, Set<string>>();
    protected readonly queued: string[] = [];
    protected readonly pending: Att[] = [];
    protected model0 = MODELS[0][1];
    protected think = true;
    protected viewCtx = true;
    protected phKey = '';
    protected focusKey = '';
    protected focusTimer = 0;
    protected detailsTimer = 0;
    protected readonly details = new Map<string, Details>();
    protected storeKey = '';
    protected saveTimer = 0;
    protected renderRaf = 0;
    protected pop: { kind: 'cmd' | 'file'; items: [string, string][]; i: number; at?: number } | undefined;
    protected fileList: { at: number; list: string[] } | undefined;
    /** where the focus was before it came into the chat (the view, or the code) */
    protected back: HTMLElement | undefined;

    get open(): boolean { return this.isOpen; }

    mount(map: HTMLElement): void {
        this.map = map;
        const el = this.el = document.createElement('aside');
        el.className = 'sm-chat';
        el.setAttribute('aria-hidden', 'true');
        el.setAttribute('aria-label', 'AI chat');
        el.innerHTML = `
            <div class="ch-grip" title="Drag to resize (double-click resets)"></div>
            <section class="ch-main">
              <div class="ch-top"><b class="ch-title">New chat</b><span class="ch-tools">
                <button class="ch-ib" type="button" data-a="new" title="New chat">${I.plus}</button>
                <button class="ch-ib" type="button" data-a="side" title="History">${I.clock}</button>
                <button class="ch-ib" type="button" data-a="close" title="Close (${isOSX ? '⌘L' : 'Ctrl+L'})">${I.close}</button></span></div>
              <div class="ch-conv"><div class="ch-col"></div></div>
              <button class="ch-down" type="button" data-a="down" title="Scroll to the latest">${I.down}</button>
              <div class="ch-queued"></div>
              <div class="ch-inbox">
                <div class="ch-ctx"></div>
                <textarea class="ch-q" rows="1" placeholder="What does this do?" aria-label="Message" spellcheck="false"></textarea>
                <div class="ch-bar">
                  <button class="ch-ib" type="button" data-a="attach" title="Attach images or files (or drop / paste them)">${I.plus}</button>
                  <button class="ch-sel" type="button" data-a="model" title="Model"></button>
                  <button class="ch-send" type="button" data-a="send" title="Send (Enter)" disabled>${I.send}</button>
                </div>
                <input class="ch-file" type="file" multiple hidden>
              </div>
              <div class="ch-toast" role="status"></div>
            </section>
            <div class="ch-hist" role="complementary" aria-label="Chat history"><div class="ch-hbody"></div></div>`;
        map.appendChild(el);
        this.q = el.querySelector('.ch-q')!;
        this.conv = el.querySelector('.ch-conv')!;
        this.col = el.querySelector('.ch-col')!;
        this.wire();
        this.client.onEvent(({ chatId, event }) => this.onEvent(chatId, event));
        this.fileService.onDidFilesChange(e => {
            const root = this.model.root?.uri.toString();
            if (!root || !this.details.size) {
                return;
            }
            for (const c of e.changes) {
                const u = c.resource.toString();
                if (!u.startsWith(root)) {
                    continue;
                }
                /* the changed item and every folder above it */
                for (let p = u.slice(root.length).replace(/^\//, ''); ; p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') {
                    this.details.delete(p);
                    if (!p) {
                        break;
                    }
                }
            }
        });
        this.model.onDidLoad(() => this.fileList = undefined);
        this.load();
        this.model.onDidChange(() => this.load());
        window.addEventListener('resize', () => this.isOpen && this.size());
        this.setModel(this.model0);
    }

    // ------------------------------------------------------------------ open / close / size

    toggle(on = !this.isOpen, focus = true): void {
        if (on === this.isOpen) {
            if (on && focus) {
                this.q.focus();
            }
            return;
        }
        this.isOpen = on;
        if (on) {
            this.chatW = this.chatW || this.defaultW();
            this.size();
            this.focusKey = '';
            this.trackFocus();
            this.renderHist();
            this.renderConv();
            this.pickPh(true);
        } else {
            this.closeMenu();
            this.closePop();
            window.clearInterval(this.focusTimer);
        }
        this.el.classList.toggle('on', on);
        this.el.setAttribute('aria-hidden', on ? 'false' : 'true');
        this.map.classList.toggle('chat-open', on);
        document.body.classList.toggle('sutide-chat-open', on);
        if (on && focus) {
            window.setTimeout(() => this.q.focus(), 0);
        } else if (!on && this.el.contains(document.activeElement)) {
            this.toView();
        }
    }

    /** ⌘L: opens the chat, or moves focus into it from the view; in the chat it closes it. */
    key(event: KeyboardEvent): boolean {
        const L = (isOSX ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'l';
        if (!L) {
            return false;
        }
        if (this.isOpen && !this.el.contains(document.activeElement)) {
            this.q.focus();
        } else {
            this.toggle();
        }
        return true;
    }

    protected defaultW(): number {
        return Math.round(this.map.clientWidth * 0.38) - (this.side ? HIST_W : 0);
    }

    protected size(): void {
        const W = this.map.clientWidth || window.innerWidth, h = this.side ? HIST_W : 0;
        this.chatW = Math.max(CHAT_MIN, Math.min(this.chatW, W - VIEW_MIN - h));
        const total = this.chatW + h;
        this.map.style.setProperty('--m-chat', total + 'px');
        this.map.style.setProperty('--m-chat-main', this.chatW + 'px');
        document.documentElement.style.setProperty('--sutide-chat-w', total + 'px');
    }

    // ------------------------------------------------------------------ storage

    protected async load(): Promise<void> {
        const root = this.model.root?.uri.toString() ?? '';
        const key = 'sutide.chat.v1:' + root;
        if (key === this.storeKey) {
            return;
        }
        this.save(true);
        this.storeKey = key;
        this.stopGen();
        this.cur = undefined;
        this.details.clear();
        const data = await this.storage.getData<{ chats: Chat[]; model?: string }>(key);
        if (this.storeKey !== key) {
            return;
        }
        this.chats = (data?.chats ?? []).filter(c => c && Array.isArray(c.msgs));
        for (const c of this.chats) {
            for (const m of c.msgs) {
                delete m.editing;
                for (const s of m.steps ?? []) {
                    s.live = false;
                    if (s.k === 'tool') {
                        delete s.ask;
                    }
                }
            }
        }
        const g = await this.storage.getData<{ model?: string; think?: boolean }>('sutide.chat.prefs');
        if (g?.model && MODELS.some(m => m[1] === g.model)) {
            this.setModel(g.model);
        }
        if (typeof g?.think === 'boolean') {
            this.think = g.think;
        }
        if (this.isOpen) {
            this.renderHist();
            this.renderConv();
        }
    }

    protected save(now = false): void {
        window.clearTimeout(this.saveTimer);
        const key = this.storeKey;
        if (!key) {
            return;
        }
        const write = () => this.storage.setData(key, {
            chats: this.chats.filter(c => c.msgs.length).map(c => ({ ...c, renaming: undefined, msgs: c.msgs.map(m => ({ ...m, editing: undefined })) }))
        });
        if (now) {
            write();
        } else {
            this.saveTimer = window.setTimeout(write, 400);
        }
    }

    protected savePrefs(): void {
        this.storage.setData('sutide.chat.prefs', { model: this.model0, think: this.think });
    }

    // ------------------------------------------------------------------ focus and the fresh chat's details

    protected trackFocus(): void {
        window.clearInterval(this.focusTimer);
        const tick = () => {
            const f = this.view.focusInfo(), k = f ? `${f.file ? 'f' : 'd'}:${f.path}` : '';
            if (k === this.focusKey) {
                return;
            }
            this.focusKey = k;
            this.renderCtx();
            if (!this.cur || !this.cur.msgs.length) {
                this.renderFresh();
            }
        };
        tick();
        this.focusTimer = window.setInterval(tick, 150);
    }

    protected focus(): { path: string; file: boolean; name: string } | undefined {
        const f = this.view.focusInfo(), root = this.model.root;
        if (!f || !root) {
            return undefined;
        }
        return { ...f, name: f.path ? f.path.slice(f.path.lastIndexOf('/') + 1) : root.name };
    }

    protected renderFresh(): void {
        const f = this.focus(), root = this.model.root;
        if (!f || !root) {
            this.col.innerHTML = '<div class="ch-empty"><p class="ch-hint">Ask about any folder, file or line.</p></div>';
            return;
        }
        this.col.innerHTML = this.emptyHTML(f.path, f.file, f.name);
        this.fillRows(true, this.col.querySelector<HTMLElement>('.ch-empty[data-p]') ?? undefined);
        /* only the newest focus is computed; moving on quickly costs nothing */
        window.clearTimeout(this.detailsTimer);
        this.detailsTimer = window.setTimeout(() => this.fetchDetails(f.path, f.file), 120);
    }

    protected emptyHTML(path: string, file: boolean, name: string): string {
        const parts = [this.model.root?.name ?? '', ...(path ? path.split('/') : [])];
        return `<div class="ch-empty" data-p="${esc(path)}" data-file="${file ? 1 : 0}"><div class="ch-ename">${file ? I.file : I.folder}<span>${esc(name)}</span></div>`
            + `${parts.length > 1 ? `<div class="ch-epath">in ${esc(parts.slice(0, -1).join(' / '))}</div>` : ''}<dl></dl></div>`;
    }

    /** The same details for any node, in another place (the box of ⌘I on a node): same rows, loading and cache. */
    renderDetails(host: HTMLElement, path: string, file: boolean): void {
        const root = this.model.root;
        if (!root) {
            host.innerHTML = '';
            return;
        }
        host.innerHTML = this.emptyHTML(path, file, path ? path.slice(path.lastIndexOf('/') + 1) : root.name);
        this.fillRows(true, host.querySelector<HTMLElement>('.ch-empty[data-p]') ?? undefined);
        this.fetchDetails(path, file);
    }

    /** The model the chat uses, and whether it thinks harder (the node's AI follows them). */
    get modelId(): string { return this.model0; }
    get thinking(): boolean { return this.think; }

    protected fetchDetails(path: string, file: boolean): void {
        const root = this.model.root?.uri.path.fsPath();
        if (!root) {
            return;
        }
        const d = this.details.get(path) ?? {};
        this.details.set(path, d);
        if (d.gitAt && Date.now() - d.gitAt > 60000) {
            d.git = undefined;
        }
        const get = <K extends 'stat' | 'tally' | 'git'>(k: K, p: Promise<Details[K]>) => {
            if (d[k] !== undefined) {
                return;
            }
            const t = window.setTimeout(() => done(null), ROW_TIMEOUT);
            const done = (v: Details[K] | null) => {
                window.clearTimeout(t);
                if (d[k] !== undefined) {
                    return;
                }
                if (v === undefined && k === 'tally') {
                    /* cancelled by a newer focus: try again when it comes back */
                    return;
                }
                d[k] = (v ?? null) as Details[K];
                if (k === 'git') {
                    d.gitAt = Date.now();
                }
                this.fillRows(false);
            };
            p.then(v => done(v ?? null), () => done(null));
        };
        if (this.gitState.mark(path) === 'gone') {
            /* removed since the last commit: what it had there */
            if (file) {
                get('stat', this.gitState.head(path).then(h => 'text' in h
                    ? { file: true, size: new TextEncoder().encode(h.text).length, mtime: 0, language: languageOf(path) } : undefined));
            } else {
                get('stat', Promise.resolve(undefined));
                get('tally', this.gitState.headList(path).then(l => ({ files: l.filter(x => !x[1]).length, folders: l.filter(x => x[1]).length, languages: [] })));
            }
        } else {
            get('stat', this.server.stat(root, path));
            if (!file) {
                get('tally', this.server.tally(root, path, 'chat'));
            }
        }
        get('git', this.server.git(root, path, file));
    }

    /** label → html, undefined while loading, null when the row is left out */
    protected rows(path: string, file: boolean): [string, string | undefined | null][] {
        const d = this.details.get(path) ?? {};
        const st = d.stat, g = d.git, ta = d.tally;
        const last = (): string | undefined | null => {
            if (g === undefined || (st === undefined && !(g && g.last))) {
                return undefined;
            }
            if (g && g.last) {
                return esc(`${ago(g.last.when)}${g.last.who ? ' · ' + g.last.who : ''}`);
            }
            if (!st) {
                return null;
            }
            return esc(ago(st.mtime)) + (g && g.repo && !g.tracked && file ? ' · <span class="ch-dim">not committed</span>' : '');
        };
        let activity = (): string | undefined | null => g === undefined ? undefined : g?.activity && g.tracked ? this.spark(g.activity) : null;
        /* new since the last commit: no history yet (the node already says "new", so no status row) */
        const fresh = this.gitState.mark(path) === 'new';
        const last0 = last;
        if (fresh) {
            activity = () => null;
        }
        const lastRow = fresh ? () => null : last0;
        if (file) {
            return [
                ['Size', st === undefined ? undefined : st ? esc(fmtSize(st.size)) : null],
                ['Language', st === undefined ? undefined : st ? esc(st.language || 'Plain text') : null],
                ['Last change', lastRow()],
                ['Activity', activity()]
            ];
        }
        const empty = ta && !ta.files && !ta.folders;
        return [
            ['Contains', ta === undefined ? undefined : !ta ? null : empty ? 'empty'
                : esc([ta.folders ? `${num(ta.folders)} folder${ta.folders > 1 ? 's' : ''}` : '', `${num(ta.files)} file${ta.files === 1 ? '' : 's'}`].filter(Boolean).join(', '))],
            ['Languages', ta === undefined ? undefined : !ta || !ta.files || !ta.languages.length ? null : this.langs(ta)],
            ['Last change', lastRow()],
            ['Activity', activity()]
        ];
    }

    protected langs(ta: TallyDetails): string {
        const tot = ta.files || 1, top = ta.languages.filter(l => l[0] !== 'Other').slice(0, 3);
        const rest = tot - top.reduce((a, x) => a + x[1], 0);
        const segs = [...top, ...(rest > 0 ? [['Other', rest] as [string, number]] : [])];
        const pc = (n: number) => Math.max(1, Math.round((n / tot) * 100));
        return `<div class="ch-lbar">${segs.map((x, i) => `<i class="s${x[0] === 'Other' ? 3 : i}" style="width:${(x[1] / tot) * 100}%"></i>`).join('')}</div>`
            + `<div class="ch-lleg">${segs.slice(0, 3).map(x => `<b>${esc(x[0])}</b> ${pc(x[1])}%`).join(' · ')}</div>`;
    }

    protected spark(a: number[]): string {
        const max = Math.max(1, ...a), sum = a.reduce((x, y) => x + y, 0);
        const bars = a.map((n, i) => {
            const h = n ? Math.max(2, (n / max) * 14) : 1;
            return `<rect class="${n ? 'on' : ''}" x="${i * 4}" y="${14 - h}" width="2.5" height="${h}" rx=".5"/>`;
        }).join('');
        return `<div class="ch-spark"><svg width="120" height="14" viewBox="0 0 120 14" aria-hidden="true">${bars}</svg><span>${num(sum)} commit${sum === 1 ? '' : 's'} · 30 d</span></div>`;
    }

    /** Rows keep their place with a quiet bar and fade in when their data arrives; rows without data fade out. */
    protected fillRows(first: boolean, only?: HTMLElement): void {
        const boxes = only ? [only] : first ? [] : [...document.querySelectorAll<HTMLElement>('.ch-empty[data-p]')];
        for (const box of boxes) {
            this.fillBox(box, first);
        }
    }

    protected fillBox(box: HTMLElement, first: boolean): void {
        const path = box.dataset.p!, file = box.dataset.file === '1', dl = box.querySelector('dl')!;
        for (const [label, v] of this.rows(path, file)) {
            let dd = dl.querySelector<HTMLElement>(`dd[data-k="${label}"]`);
            if (!dd) {
                if (!first || v === null) {
                    continue;
                }
                dl.insertAdjacentHTML('beforeend', `<dt data-k="${label}">${label}</dt><dd data-k="${label}" class="ld"><span class="v"></span></dd>`);
                dd = dl.querySelector<HTMLElement>(`dd[data-k="${label}"]`)!;
            }
            if (v === null) {
                if (!dd.classList.contains('gone')) {
                    const dt = dl.querySelector<HTMLElement>(`dt[data-k="${label}"]`);
                    dd.classList.add('gone');
                    dt?.classList.add('gone');
                    window.setTimeout(() => { dd!.remove(); dt?.remove(); }, first ? 0 : 280);
                }
            } else if (v !== undefined && dd.classList.contains('ld')) {
                dd.querySelector('.v')!.innerHTML = v;
                if (first) {
                    dd.classList.add('now');
                }
                dd.classList.remove('ld');
            }
        }
    }

    // ------------------------------------------------------------------ context chip and placeholder

    protected pickPh(force = false): void {
        const f = this.focus();
        const kind = this.cur && this.cur.msgs.length ? 'more' : f?.file ? 'file' : 'folder';
        const key = kind + '|' + (f?.path ?? '');
        if (!force && key === this.phKey) {
            return;
        }
        this.phKey = key;
        const list = PH[kind];
        let next: string;
        do {
            next = list[Math.floor(Math.random() * list.length)];
        } while (list.length > 1 && next === this.q.placeholder);
        this.q.placeholder = next;
    }

    protected renderCtx(): void {
        this.pickPh();
        const f = this.focus();
        const ctx = this.el.querySelector('.ch-ctx')!;
        ctx.innerHTML = (f ? `<button class="ch-chip view${this.viewCtx ? '' : ' off'}" type="button" data-a="view" title="${this.viewCtx ? 'The chat knows where you are. Click to leave it out' : 'Left out. Click to include where you are'}">${I.at}<span class="cn">${esc(f.name)}</span></button>` : '')
            + this.pending.map((a, i) => this.chipHTML(a, i, true)).join('');
        this.updSend();
    }

    protected chipHTML(a: { name: string; size: number; kind: Att['kind']; url?: string }, i: number, removable: boolean): string {
        const x = removable ? `<button class="x" type="button" data-rm="${i}" title="Remove">${I.close}</button>` : '';
        if (a.url && a.kind === 'image') {
            return `<span class="ch-chip img" title="${esc(a.name)}"><img src="${a.url}" alt="${esc(a.name)}">${x}</span>`;
        }
        if (a.url && a.kind === 'video') {
            return `<span class="ch-chip img" title="${esc(a.name)}"><video src="${a.url}" muted></video>${x}</span>`;
        }
        return `<span class="ch-chip" title="${esc(a.name)}"><span class="cn">${esc(a.name)}</span><span class="cs">${a.size ? fmtSize(a.size) : ''}</span>${x}</span>`;
    }

    protected async addFiles(files: File[]): Promise<void> {
        for (const f of files) {
            const kind: Att['kind'] = f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : 'file';
            const a: Att = { name: f.name, size: f.size, kind, url: kind === 'file' ? undefined : URL.createObjectURL(f) };
            if (kind === 'image' && /^image\/(png|jpeg|gif|webp)$/.test(f.type) && f.size < 5e6) {
                const url = await new Promise<string>(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.readAsDataURL(f); });
                a.mediaType = f.type;
                a.data = url.slice(url.indexOf(',') + 1);
            } else if (kind === 'file' && f.size < 400e3) {
                a.text = await f.text();
            }
            this.pending.push(a);
        }
        this.renderCtx();
        this.q.focus();
    }

    // ------------------------------------------------------------------ history

    protected group(c: Chat): string {
        if (c.pin) {
            return 'Pinned';
        }
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        return c.at >= today.getTime() ? 'Today' : c.at >= today.getTime() - 86400e3 ? 'Yesterday' : 'Earlier';
    }

    protected renderHist(): void {
        const list = [...this.chats].filter(c => c.msgs.length || c === this.cur).sort((a, b) => b.at - a.at);
        let html = '';
        for (const g of ['Pinned', 'Today', 'Yesterday', 'Earlier']) {
            const items = list.filter(c => this.group(c) === g);
            if (!items.length) {
                continue;
            }
            html += `<div class="ch-hsec">${g}</div>` + items.map(c => `<div class="ch-hit${this.cur?.id === c.id ? ' cur' : ''}" data-id="${c.id}" role="button" tabindex="-1">`
                + (c.renaming ? `<input value="${esc(c.title)}" aria-label="Rename chat">`
                    : `<span class="ht">${esc(c.title)}</span>${c.pin ? `<span class="pin" title="Pinned">${I.pin}</span>` : ''}<button class="more" type="button" data-a="more" title="Pin, rename, delete">${I.more}</button>`)
                + '</div>').join('');
        }
        const body = this.el.querySelector('.ch-hbody')!;
        body.innerHTML = html || '<div class="ch-hsec">No chats yet</div>';
        const inp = body.querySelector<HTMLInputElement>('.ch-hit input');
        if (inp) {
            inp.focus();
            inp.select();
        }
    }

    protected closeMenu(): void {
        this.el.querySelector('.ch-menu')?.remove();
    }

    protected showMenu(html: string, at: DOMRect, above = false): HTMLElement {
        this.closeMenu();
        const m = document.createElement('div');
        m.className = 'ch-menu';
        m.innerHTML = html;
        this.el.appendChild(m);
        const box = this.el.getBoundingClientRect();
        const left = Math.min(at.left - box.left, box.width - m.offsetWidth - 8);
        Object.assign(m.style, { left: Math.max(8, left) + 'px', top: (above ? at.top - box.top - m.offsetHeight - 6 : at.bottom - box.top + 4) + 'px' });
        return m;
    }

    protected toast(msg: string, undo?: () => void, end?: () => void): void {
        const t = this.el.querySelector<HTMLElement>('.ch-toast')!;
        const prev = (t as unknown as { _end?: () => void })._end;
        (t as unknown as { _end?: () => void })._end = undefined;
        prev?.();
        window.clearTimeout(Number(t.dataset.h));
        t.innerHTML = esc(msg) + (undo ? ' <button type="button">Undo</button>' : '');
        t.classList.add('show');
        if (undo) {
            (t as unknown as { _end?: () => void })._end = end;
            t.querySelector('button')!.onclick = () => {
                (t as unknown as { _end?: () => void })._end = undefined;
                undo();
                t.classList.remove('show');
            };
        }
        t.dataset.h = String(window.setTimeout(() => {
            t.classList.remove('show');
            const e = (t as unknown as { _end?: () => void })._end;
            (t as unknown as { _end?: () => void })._end = undefined;
            e?.();
        }, undo ? 4000 : 1600));
    }

    protected menuDo(c: Chat, k: string): void {
        this.closeMenu();
        if (k === 'pin') {
            c.pin = !c.pin;
            this.toast(c.pin ? 'Pinned' : 'Unpinned');
        } else if (k === 'rename') {
            c.renaming = true;
        } else if (k === 'md') {
            navigator.clipboard?.writeText(this.markdown(c));
            this.toast('Chat copied as Markdown');
        } else if (k === 'dup') {
            const d: Chat = JSON.parse(JSON.stringify({ ...c, renaming: undefined }));
            d.id = this.newId();
            d.title += ' (copy)';
            d.pin = false;
            d.at = Date.now();
            d.stale = true;
            d.session = undefined;
            this.chats.push(d);
            this.select(d);
        } else if (k === 'del') {
            const i = this.chats.indexOf(c), was = this.cur === c;
            if (this.gen?.chat === c) {
                this.stop();
            }
            this.chats.splice(i, 1);
            if (was) {
                this.cur = undefined;
                this.renderConv();
            }
            this.toast('Chat deleted', () => {
                this.chats.splice(i, 0, c);
                if (was) {
                    this.select(c);
                }
                this.renderHist();
                this.save();
            }, () => this.server.forget(c.id));
        }
        this.renderHist();
        this.save();
    }

    protected markdown(c: Chat): string {
        return `# ${c.title}\n\n` + c.msgs.map(m => (m.me ? '**You:** ' : '**Claude:** ') + m.text).join('\n\n');
    }

    protected finishRename(inp: HTMLInputElement, keep: boolean): void {
        const c = this.chats.find(x => x.id === inp.closest<HTMLElement>('.ch-hit')?.dataset.id);
        if (!c) {
            return;
        }
        if (keep && inp.value.trim()) {
            c.title = inp.value.trim();
        }
        delete c.renaming;
        this.renderHist();
        this.save();
        if (this.cur === c) {
            this.el.querySelector('.ch-title')!.textContent = c.title;
        }
        this.q.focus();
    }

    protected select(c: Chat | undefined): void {
        this.cur = c;
        this.renderHist();
        this.renderConv();
        this.pickPh(true);
        this.q.focus();
    }

    protected newId(): string {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    }

    // ------------------------------------------------------------------ conversation

    protected stepsHTML(m: Msg): string {
        let h = '';
        for (const s of m.steps ?? []) {
            if (s.k === 'think') {
                const sec = Math.max(1, Math.round(s.ms / 1000));
                const head = s.live ? '<span class="ch-spin"></span><b>Thinking…</b>' : `<span class="ok">${I.check}</span>Thought for ${sec}s`;
                h += s.text?.trim()
                    ? `<details class="ch-step think"><summary>${head}<span class="chev">${I.chev}</span></summary><div class="body prose">${esc(s.text.trim())}</div></details>`
                    : `<div class="ch-step think">${head}</div>`;
                continue;
            }
            if (s.k === 'plan') {
                h += `<div class="ch-plan">${s.items.map(p => `<div class="it ${p.state}">${p.state === 'doing' ? '<span class="ch-spin"></span>' : `<span class="ok">${p.state === 'done' ? I.check : ''}</span>`}<span>${esc(p.text)}</span></div>`).join('')}</div>`;
                continue;
            }
            if (s.ask) {
                h += `<div class="ch-perm" data-req="${esc(s.ask)}"><p>Allow the chat to ${s.name === 'Bash' ? 'run' : 'use ' + esc(s.name) + ' on'} <code>${esc(s.arg)}</code>? It only reads; nothing is changed.</p>`
                    + `<div class="row"><button class="ch-btn pri" type="button" data-a="allow1">Allow once</button><button class="ch-btn" type="button" data-a="allowA">Always allow ${s.name === 'Bash' ? 'commands' : esc(s.name)} in this chat</button><button class="ch-btn" type="button" data-a="deny">Deny</button></div></div>`;
                continue;
            }
            h += `<details class="ch-step tool${s.err ? ' err' : ''}"><summary>${s.live ? '<span class="ch-spin"></span>' : `<span class="ok">${s.err ? I.close : I.check}</span>`}<b>${esc(s.name)}</b><span class="arg">${esc(s.arg)}</span><span class="chev">${I.chev}</span></summary>`
                + `<div class="body">${s.live ? 'running…' : esc(s.res ?? '')}</div></details>`;
        }
        return h ? `<div class="ch-steps">${h}</div>` : '';
    }

    protected msgHTML(m: Msg, i: number, last: boolean): string {
        if (m.me) {
            if (m.editing) {
                return `<div class="ch-msg me" data-i="${i}"><div class="ch-edit"><textarea aria-label="Edit message">${esc(m.text)}</textarea><div class="row"><button class="ch-btn" type="button" data-a="editcancel">Cancel</button><button class="ch-btn pri" type="button" data-a="editsend">Send</button></div></div></div>`;
            }
            const long = m.text.length > 420 || m.text.split('\n').length > 6;
            const ver = m.alts && m.alts.length > 1 ? `<span class="ver"><button type="button" data-a="vprev" title="Previous version">‹</button>${(m.v ?? 0) + 1} / ${m.alts.length}<button type="button" data-a="vnext" title="Next version">›</button></span>` : '';
            return `<div class="ch-msg me${last ? ' last' : ''}" data-i="${i}">${m.atts?.length ? `<div class="ch-atts">${m.atts.map((a, k) => this.chipHTML(a, k, false)).join('')}</div>` : ''}`
                + `<div class="ch-bub${long && !m.open ? ' clamp' : ''}">${esc(m.text)}</div>${long ? `<button class="ch-smore" type="button" data-a="smore">${m.open ? 'Show less' : 'Show more'}</button>` : ''}`
                + `<div class="ch-acts">${ver}<button type="button" data-a="edit" title="Edit and resend">${I.edit}</button><button type="button" data-a="copy" title="Copy">${I.copy}</button></div></div>`;
        }
        const busy = this.gen?.m === m;
        const live = busy && !(m.steps ?? []).some(s => s.live || (s.k === 'tool' && s.ask));
        const body = m.text ? md(m.text) : live ? '<span class="ch-dots"><span></span><span></span><span></span></span>' : '';
        const label = MODELS.find(x => x[1] === m.model)?.[0] ?? m.model ?? '';
        return `<div class="ch-msg ai${last ? ' last' : ''}" data-i="${i}">${this.stepsHTML(m)}`
            + (body || m.stopped || m.error ? `<div class="ch-bub">${body}${m.stopped ? '<div class="ch-stopped">Stopped</div>' : ''}${m.error ? `<div class="ch-err">${esc(m.error)}</div>` : ''}</div>` : '')
            + (busy ? '' : `<div class="ch-acts"><button type="button" data-a="copy" title="Copy">${I.copy}</button><button type="button" data-a="retry" title="Answer again">${I.retry}</button>`
                + `<button type="button" data-a="up" class="${m.fb === 1 ? 'on' : ''}" title="Good answer">${I.up}</button><button type="button" data-a="dn" class="${m.fb === -1 ? 'on' : ''}" title="Bad answer">${I.dn}</button><span class="mlab">${esc(label)}</span></div>`)
            + '</div>';
    }

    protected setFresh(): void {
        this.el.querySelector('.ch-main')!.classList.toggle('fresh', !this.cur || !this.cur.msgs.length);
    }

    protected renderConv(stick = true): void {
        const atEnd = this.conv.scrollHeight - this.conv.scrollTop - this.conv.clientHeight < 40;
        this.el.querySelector('.ch-title')!.textContent = this.cur?.msgs.length ? this.cur.title : 'New chat';
        this.setFresh();
        if (!this.cur || !this.cur.msgs.length) {
            this.renderFresh();
        } else {
            const ms = this.cur.msgs;
            this.col.innerHTML = ms.map((m, i) => this.msgHTML(m, i, i === ms.length - 1)).join('');
        }
        if (stick && (atEnd || this.gen)) {
            this.conv.scrollTop = this.conv.scrollHeight;
        }
        this.updDown();
        const ed = this.col.querySelector<HTMLTextAreaElement>('.ch-edit textarea');
        if (ed && document.activeElement !== ed) {
            ed.focus();
            ed.setSelectionRange(ed.value.length, ed.value.length);
        }
        this.updSend();
    }

    /** While an answer streams, only its message is redrawn, at most once a frame. */
    protected renderLive(): void {
        if (this.renderRaf) {
            return;
        }
        this.renderRaf = requestAnimationFrame(() => {
            this.renderRaf = 0;
            const g = this.gen, c = this.cur;
            if (!g || g.chat !== c || !c) {
                return;
            }
            const i = c.msgs.indexOf(g.m), el = this.col.querySelector(`.ch-msg[data-i="${i}"]`);
            if (!el) {
                this.renderConv();
                return;
            }
            const atEnd = this.conv.scrollHeight - this.conv.scrollTop - this.conv.clientHeight < 60;
            const open = [...el.querySelectorAll('details')].map(d => d.open);
            el.outerHTML = this.msgHTML(g.m, i, i === c.msgs.length - 1);
            const nel = this.col.querySelector(`.ch-msg[data-i="${i}"]`);
            nel?.querySelectorAll('details').forEach((d, k) => d.open = !!open[k]);
            if (atEnd) {
                this.conv.scrollTop = this.conv.scrollHeight;
            }
            this.updDown();
        });
    }

    protected updDown(): void {
        this.el.querySelector('.ch-down')!.classList.toggle('on', this.conv.scrollHeight - this.conv.scrollTop - this.conv.clientHeight > 80);
    }

    protected updSend(): void {
        const s = this.el.querySelector<HTMLButtonElement>('.ch-send')!, has = !!this.q.value.trim() || this.pending.length > 0;
        const busy = !!this.gen && this.gen.chat === this.cur;
        s.classList.toggle('stop', busy);
        s.innerHTML = busy ? I.stop : I.send;
        s.title = busy ? (has ? 'Stop (Esc). Enter queues your message' : 'Stop (Esc)') : 'Send (Enter)';
        s.disabled = !busy && !has;
        this.el.querySelector('.ch-queued')!.innerHTML = this.queued.map((t, i) => `<div><i>Queued</i><span>${esc(t)}</span><button class="ch-ib" type="button" data-a="unq" data-q="${i}" title="Remove from the queue">${I.close}</button></div>`).join('');
    }

    protected setModel(id: string): void {
        this.model0 = id;
        this.el.querySelector('.ch-sel')!.innerHTML = `${esc(MODELS.find(m => m[1] === id)?.[0] ?? id)}<span class="car">${I.chev}</span>`;
    }

    // ------------------------------------------------------------------ sending and answers

    protected title(q: string): string {
        const t = q.replace(/\s+/g, ' ').trim();
        return t.length > 42 ? t.slice(0, 40) + '…' : t || 'Attachment';
    }

    protected send(text: string, atts: Att[]): void {
        if (this.gen) {
            return;
        }
        if (!this.cur) {
            this.cur = { id: this.newId(), title: this.title(text), at: Date.now(), pin: false, msgs: [] };
            this.chats.push(this.cur);
        }
        const c = this.cur;
        if (!c.msgs.length) {
            c.title = this.title(text);
        }
        c.at = Date.now();
        c.msgs.push({ me: true, text, atts: atts.map(a => ({ name: a.name, size: a.size, kind: a.kind })), alts: [text], v: 0 });
        this.respond(c, atts);
    }

    /** Asks for an answer to the chat's last message. */
    protected respond(c: Chat, atts: Att[] = []): void {
        const me = c.msgs[c.msgs.length - 1];
        const m: Msg = { me: false, text: '', steps: [], model: this.model0 };
        c.msgs.push(m);
        this.gen = { chat: c, m };
        this.renderHist();
        this.renderConv();
        const f = this.focus(), root = this.model.root;
        let text = me.text;
        for (const a of atts) {
            if (a.text !== undefined) {
                text += `\n\nAttached file ${a.name}:\n\`\`\`\n${a.text}\n\`\`\``;
            } else if (!a.data) {
                text += `\n\n(Attached ${a.kind} ${a.name}, which can't be read here.)`;
            }
        }
        if (c.stale || !c.session) {
            const before = c.msgs.slice(0, -2).filter(x => x.text);
            if (before.length) {
                text = 'Earlier in this conversation:\n\n' + before.map(x => (x.me ? 'User: ' : 'You: ') + x.text).join('\n\n') + '\n\n---\n\n' + text;
            }
            c.session = undefined;
            c.stale = false;
        }
        if (this.viewCtx && f) {
            text = `[I am at: ${f.file ? 'file' : 'folder'} ${f.path || root?.name || ''}]\n${text}`;
        }
        const images = atts.filter(a => a.data).map(a => ({ mediaType: a.mediaType!, data: a.data! }));
        this.server.send({
            chatId: c.id, provider: this.preferences.get<string>(SUTIDE_AI_PROVIDER) === 'fake' ? 'fake' : 'claude-code',
            model: this.model0, effort: this.think ? 'high' : 'low', cwd: root?.uri.path.fsPath() ?? '', session: c.session, text, images
        }).catch(e => this.onEvent(c.id, { t: 'done', error: String((e as Error)?.message ?? e) }));
        this.save();
    }

    protected onEvent(chatId: string, e: ChatEvent): void {
        const g = this.gen;
        if (e.t === 'session') {
            const c = this.chats.find(x => x.id === chatId);
            if (c && !c.stale) {
                c.session = e.id;
            }
            return;
        }
        if (!g || g.chat.id !== chatId) {
            return;
        }
        const m = g.m, steps = m.steps!;
        switch (e.t) {
            case 'think': {
                let s = steps.find((x): x is ThinkStep => x.k === 'think');
                if (e.on) {
                    if (!s) {
                        s = { k: 'think', live: true, t0: Date.now(), ms: 0 };
                        steps.unshift(s);
                    }
                    s.live = true;
                    s.t0 = Date.now();
                } else if (s?.live) {
                    s.live = false;
                    s.ms += Date.now() - s.t0;
                }
                break;
            }
            case 'thought': {
                const s = steps.find((x): x is ThinkStep => x.k === 'think');
                if (s) {
                    s.text = (s.text ?? '') + e.text;
                }
                break;
            }
            case 'plan': {
                let s = steps.find((x): x is PlanStep => x.k === 'plan');
                if (!s) {
                    s = { k: 'plan', items: [] };
                    const at = steps.findIndex(x => x.k === 'think');
                    steps.splice(at + 1, 0, s);
                }
                s.items = e.items;
                if (!e.items.length) {
                    steps.splice(steps.indexOf(s), 1);
                }
                break;
            }
            case 'text':
                m.text += e.text;
                break;
            case 'tool':
                if (!steps.some(s => s.k === 'tool' && s.id === e.id)) {
                    steps.push({ k: 'tool', id: e.id, name: e.name, arg: e.arg, live: true });
                }
                break;
            case 'toolResult': {
                const s = steps.find((x): x is ToolStep => x.k === 'tool' && x.id === e.id);
                if (s) {
                    s.live = false;
                    s.res = e.text;
                    s.err = e.error;
                    delete s.ask;
                }
                break;
            }
            case 'ask': {
                let s = steps.find((x): x is ToolStep => x.k === 'tool' && x.id === e.id);
                if (!s) {
                    s = { k: 'tool', id: e.id || e.req, name: e.name, arg: e.arg, live: true };
                    steps.push(s);
                }
                if (this.always.get(chatId)?.has(e.name)) {
                    this.server.answer(chatId, e.req, true);
                } else {
                    s.ask = e.req;
                }
                break;
            }
            case 'done': {
                for (const s of steps) {
                    if (s.live) {
                        s.live = false;
                        if (s.k === 'think') {
                            s.ms += Date.now() - s.t0;
                        }
                    }
                    if (s.k === 'tool') {
                        delete s.ask;
                    }
                    if (s.k === 'plan') {
                        s.items = s.items.map(p => p.state === 'doing' ? { ...p, state: 'todo' } : p);
                    }
                }
                if (g.stopped) {
                    m.stopped = true;
                } else if (e.error) {
                    m.error = e.error;
                }
                this.gen = undefined;
                this.save();
                if (this.cur === g.chat) {
                    this.renderConv();
                }
                this.afterAnswer();
                return;
            }
        }
        if (this.cur === g.chat) {
            this.renderLive();
        }
    }

    protected afterAnswer(): void {
        this.pickPh(true);
        this.updSend();
        if (this.queued.length) {
            const t = this.queued.shift()!;
            window.setTimeout(() => this.send(t, []), 300);
        }
    }

    protected stop(): void {
        const g = this.gen;
        if (!g) {
            return;
        }
        g.stopped = true;
        this.server.stop(g.chat.id);
        /* an interrupt hands queued messages back to the input */
        if (this.queued.length) {
            this.q.value = this.queued.splice(0).join('\n') + (this.q.value ? '\n' + this.q.value : '');
            this.grow();
        }
        this.toast('Stopped');
    }

    /** Leaves an answer that belongs to another project or a closed chat without waiting for it. */
    protected stopGen(): void {
        if (this.gen) {
            this.server.stop(this.gen.chat.id);
            this.gen = undefined;
        }
    }

    protected submit(fromKey: boolean): void {
        if (this.gen && this.gen.chat === this.cur) {
            const t = this.q.value.trim();
            if (fromKey && t) {
                this.queued.push(t);
                this.q.value = '';
                this.grow();
                this.toast('Queued: sent when this answer ends');
                return;
            }
            if (!fromKey) {
                this.stop();
            }
            return;
        }
        if (this.gen) {
            /* another chat is still answering */
            this.toast('Another chat is answering. Stop it first');
            return;
        }
        const text = this.q.value.trim();
        if (!text && !this.pending.length) {
            return;
        }
        const atts = this.pending.splice(0);
        this.send(text, atts);
        this.q.value = '';
        this.grow();
        this.renderCtx();
    }

    protected grow(): void {
        this.q.style.height = 'auto';
        this.q.style.height = Math.min(200, this.q.scrollHeight) + 'px';
        this.updSend();
    }

    // ------------------------------------------------------------------ / commands and @ files

    protected files(): string[] {
        if (this.fileList && Date.now() - this.fileList.at < 5000) {
            return this.fileList.list;
        }
        const list: string[] = [], stack = [''];
        while (stack.length && list.length < 50000) {
            const p = stack.pop()!;
            for (const k of this.model.children(p) ?? []) {
                if (k.isDir) {
                    stack.push(k.path);
                } else {
                    list.push(k.path);
                }
            }
        }
        list.sort();
        this.fileList = { at: Date.now(), list };
        return list;
    }

    protected popFor(): ChatDrawer['pop'] {
        const v = this.q.value, before = v.slice(0, this.q.selectionStart);
        if (/^\/\S*$/.test(before)) {
            const f = before.slice(1).toLowerCase();
            return { kind: 'cmd', items: CMDS.filter(c => c[0].slice(1).startsWith(f)), i: 0 };
        }
        const at = before.match(/(^|\s)@(\S*)$/);
        if (at) {
            const f = at[2].toLowerCase(), scored: [number, string][] = [];
            for (const p of this.files()) {
                const s = fuzzy(p.toLowerCase(), f);
                if (s >= 0) {
                    scored.push([s, p]);
                }
            }
            scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length);
            return { kind: 'file', at: this.q.selectionStart - at[2].length - 1, items: scored.slice(0, 8).map(([, p]) => [p.slice(p.lastIndexOf('/') + 1), p]), i: 0 };
        }
        return undefined;
    }

    protected renderPop(): void {
        const p = this.popFor();
        this.el.querySelector('.ch-pop')?.remove();
        if (!p || !p.items.length) {
            this.pop = undefined;
            return;
        }
        p.i = this.pop && this.pop.kind === p.kind ? Math.min(this.pop.i, p.items.length - 1) : 0;
        this.pop = p;
        const el = document.createElement('div');
        el.className = 'ch-pop';
        el.innerHTML = p.items.map((it, i) => `<button type="button" data-pk="${i}" class="${i === p.i ? 'sel' : ''}"><b class="${p.kind}">${esc(it[0])}</b><span>${esc(it[1])}</span></button>`).join('');
        this.el.querySelector('.ch-inbox')!.appendChild(el);
    }

    protected closePop(): void {
        this.pop = undefined;
        this.el.querySelector('.ch-pop')?.remove();
    }

    protected pickPop(i: number): void {
        const p = this.pop, it = p?.items[i];
        if (!p || !it) {
            return;
        }
        if (p.kind === 'file') {
            const v = this.q.value, end = this.q.selectionStart;
            this.q.value = v.slice(0, p.at) + '@' + it[1] + ' ' + v.slice(end);
            const pos = p.at! + it[1].length + 2;
            this.q.setSelectionRange(pos, pos);
        } else {
            this.q.value = '';
            this.runCmd(it[0]);
        }
        this.closePop();
        this.grow();
        this.q.focus();
    }

    protected runCmd(c: string): void {
        const click = (a: string) => this.el.querySelector<HTMLElement>(`[data-a="${a}"]`)?.click();
        switch (c) {
            case '/new': return click('new');
            case '/clear':
                if (this.cur) {
                    if (this.gen?.chat === this.cur) {
                        this.stop();
                    }
                    this.cur.msgs = [];
                    this.cur.stale = true;
                    this.renderConv();
                    this.toast('Chat cleared');
                    this.save();
                }
                return;
            case '/model': return click('model');
            case '/think':
                this.think = !this.think;
                this.savePrefs();
                return this.toast(this.think ? 'Thinking on' : 'Thinking off');
            case '/attach': return click('attach');
            case '/history': return click('side');
            case '/help': return this.toast(`Enter send · ⇧Enter new line · Esc stop · ↑ edit last · Tab takes the hint · / commands · @ files · ${isOSX ? '⌘L' : 'Ctrl+L'} close`);
        }
    }

    protected popKeys(e: KeyboardEvent): boolean {
        const p = this.pop;
        if (!p) {
            return false;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            p.i = (p.i + (e.key === 'ArrowDown' ? 1 : -1) + p.items.length) % p.items.length;
            this.el.querySelectorAll('.ch-pop button').forEach((b, i) => b.classList.toggle('sel', i === p.i));
            return true;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
            this.pickPop(p.i);
            return true;
        }
        if (e.key === 'Escape') {
            this.closePop();
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ events

    protected wire(): void {
        const el = this.el, q = this.q;
        const grip = el.querySelector<HTMLElement>('.ch-grip')!;
        grip.addEventListener('pointerdown', e => {
            e.preventDefault();
            grip.setPointerCapture(e.pointerId);
            this.map.classList.add('chat-drag');
            const x0 = e.clientX, w0 = this.chatW;
            const mv = (ev: PointerEvent) => { this.chatW = w0 + (x0 - ev.clientX); this.size(); };
            const up = () => { grip.removeEventListener('pointermove', mv); this.map.classList.remove('chat-drag'); };
            grip.addEventListener('pointermove', mv);
            grip.addEventListener('pointerup', up, { once: true });
            grip.addEventListener('pointercancel', up, { once: true });
        });
        grip.addEventListener('dblclick', () => { this.chatW = this.defaultW(); this.size(); });

        q.addEventListener('input', () => { this.grow(); this.renderPop(); });
        q.addEventListener('click', () => this.renderPop());
        q.addEventListener('blur', () => window.setTimeout(() => !el.contains(document.activeElement) && this.closePop(), 150));
        q.addEventListener('paste', e => {
            const f = [...(e.clipboardData?.files ?? [])];
            if (f.length) {
                e.preventDefault();
                this.addFiles(f);
            }
        });
        const box = el.querySelector<HTMLElement>('.ch-inbox')!;
        box.addEventListener('dragover', e => { e.preventDefault(); box.classList.add('drag'); });
        box.addEventListener('dragleave', () => box.classList.remove('drag'));
        box.addEventListener('drop', e => { e.preventDefault(); box.classList.remove('drag'); this.addFiles([...(e.dataTransfer?.files ?? [])]); });
        const fileIn = el.querySelector<HTMLInputElement>('.ch-file')!;
        fileIn.addEventListener('change', () => { this.addFiles([...(fileIn.files ?? [])]); fileIn.value = ''; });
        this.conv.addEventListener('scroll', () => this.updDown());

        el.addEventListener('mousedown', e => {
            /* clicks in the chat keep the focus in the chat (not in the view behind) */
            const t = e.target as HTMLElement;
            if (!t.closest('textarea, input, button, summary, a, .ch-bub, .ch-step .body, pre, .ch-empty')) {
                e.preventDefault();
                q.focus();
            }
        });
        el.addEventListener('click', e => this.onClick(e));
        el.addEventListener('keydown', e => this.onKey(e));
        el.addEventListener('focusin', e => {
            const from = e.relatedTarget as HTMLElement | null;
            if (from && !el.contains(from)) {
                this.back = from;
            }
        });
        el.addEventListener('focusout', e => {
            const t = e.target as HTMLElement;
            if (t.tagName === 'INPUT' && t.closest('.ch-hit')) {
                window.setTimeout(() => t.isConnected && this.finishRename(t as HTMLInputElement, true));
            }
        });
    }

    protected onKey(e: KeyboardEvent): void {
        const t = e.target as HTMLElement, q = this.q;
        const handled = () => { e.preventDefault(); e.stopPropagation(); };
        if (t.tagName === 'INPUT' && t.closest('.ch-hit')) {
            if (e.key === 'Enter') { handled(); this.finishRename(t as HTMLInputElement, true); }
            if (e.key === 'Escape') { handled(); this.finishRename(t as HTMLInputElement, false); }
            return;
        }
        if (t.closest('.ch-edit')) {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { handled(); this.el.querySelector<HTMLElement>('[data-a="editsend"]')!.click(); }
            if (e.key === 'Escape') { handled(); this.el.querySelector<HTMLElement>('[data-a="editcancel"]')!.click(); }
            return;
        }
        if (t === q && this.popKeys(e)) {
            handled();
            return;
        }
        if (t === q && e.key === 'Tab' && !e.shiftKey && !q.value) {
            /* Tab takes the placeholder's question */
            handled();
            q.value = q.placeholder;
            this.grow();
            return;
        }
        if (t === q && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            handled();
            this.submit(true);
            return;
        }
        if (t === q && e.key === 'ArrowUp' && !q.value && this.cur) {
            const last = [...this.cur.msgs].reverse().find(m => m.me);
            if (last) {
                handled();
                if (this.gen?.chat === this.cur) {
                    this.stop();
                }
                last.editing = true;
                this.renderConv(false);
            }
            return;
        }
        if (e.key === 'Escape') {
            handled();
            if (this.el.querySelector('.ch-menu')) {
                this.closeMenu();
            } else if (this.gen && this.gen.chat === this.cur) {
                this.stop();
            } else {
                this.toView();
            }
        }
    }

    /** Back to where you were: the code if you came from it, else the view. */
    protected toView(): void {
        const b = this.back;
        if (b?.isConnected && b.getClientRects().length && !this.el.contains(b)) {
            b.focus({ preventScroll: true });
        }
        if (!b || document.activeElement !== b) {
            this.view.focusHost();
        }
    }

    protected onClick(e: MouseEvent): void {
        const target = e.target as HTMLElement;
        const pk = target.closest<HTMLElement>('[data-pk]');
        if (pk) {
            this.pickPop(+pk.dataset.pk!);
            return;
        }
        if (!target.closest('.ch-menu') && !target.closest('[data-a="more"]') && !target.closest('[data-a="model"]')) {
            this.closeMenu();
        }
        const t = target.closest<HTMLElement>('[data-a],[data-m],[data-rm],.ch-hit');
        if (!t) {
            return;
        }
        const c = this.cur, msgEl = t.closest<HTMLElement>('.ch-msg'), m = msgEl && c ? c.msgs[+msgEl.dataset.i!] : undefined;
        if (t.dataset.m) {
            const [k, v] = t.dataset.m.split(':');
            if (k === 'model') {
                this.setModel(v);
                this.savePrefs();
                this.closeMenu();
                this.q.focus();
            } else {
                const chat = this.chats.find(x => x.id === v);
                if (chat) {
                    this.menuDo(chat, k);
                }
            }
            return;
        }
        if (t.dataset.rm !== undefined) {
            const [a] = this.pending.splice(+t.dataset.rm, 1);
            if (a?.url) {
                URL.revokeObjectURL(a.url);
            }
            this.renderCtx();
            return;
        }
        const a = t.dataset.a;
        if (!a && t.classList.contains('ch-hit')) {
            if (target.tagName === 'INPUT') {
                return;
            }
            this.select(this.chats.find(x => x.id === t.dataset.id));
            return;
        }
        switch (a) {
            case 'close': return this.toggle(false);
            case 'new': this.select(undefined); return;
            case 'side':
                this.side = !this.side;
                this.el.classList.toggle('hist-on', this.side);
                t.classList.toggle('on', this.side);
                t.title = this.side ? 'Hide the history' : 'History';
                this.size();
                return;
            case 'more': {
                const id = t.closest<HTMLElement>('.ch-hit')!.dataset.id!, chat = this.chats.find(x => x.id === id)!;
                if (this.el.querySelector(`.ch-menu[data-for="${id}"]`)) {
                    return this.closeMenu();
                }
                const mn = this.showMenu(`<button data-m="pin:${id}">${chat.pin ? 'Unpin' : 'Pin'}</button><button data-m="rename:${id}">Rename</button><button data-m="dup:${id}">Duplicate</button><button data-m="md:${id}">Copy as Markdown</button><hr><button data-m="del:${id}" class="danger">Delete</button>`, t.getBoundingClientRect());
                mn.dataset.for = id;
                return;
            }
            case 'attach': this.el.querySelector<HTMLInputElement>('.ch-file')!.click(); return;
            case 'model':
                if (this.el.querySelector('.ch-menu')) {
                    return this.closeMenu();
                }
                this.showMenu(MODELS.map(([n, id]) => `<button data-m="model:${id}">${id === this.model0 ? `<span class="tick">${I.check}</span>` : '<span class="tick"></span>'}${n}</button>`).join(''), t.getBoundingClientRect(), true);
                return;
            case 'view': this.viewCtx = !this.viewCtx; this.renderCtx(); this.q.focus(); return;
            case 'send': return this.submit(false);
            case 'down': this.conv.scrollTop = this.conv.scrollHeight; return;
            case 'copycode':
                navigator.clipboard?.writeText(t.nextElementSibling?.textContent ?? '');
                return this.toast('Code copied');
            case 'unq': this.queued.splice(+t.dataset.q!, 1); this.updSend(); return;
        }
        if (!c || !m) {
            return;
        }
        const i = c.msgs.indexOf(m);
        switch (a) {
            case 'copy': navigator.clipboard?.writeText(m.text); this.toast('Copied'); return;
            case 'up': case 'dn': {
                const v = a === 'up' ? 1 : -1;
                m.fb = m.fb === v ? 0 : v;
                this.renderConv(false);
                this.save();
                if (m.fb) {
                    this.toast('Thanks for the feedback');
                }
                return;
            }
            case 'retry':
                if (this.gen) {
                    return;
                }
                c.msgs.splice(i);
                c.stale = true;
                this.respond(c);
                return;
            case 'allow1': case 'allowA': case 'deny': {
                const req = t.closest<HTMLElement>('.ch-perm')?.dataset.req, s = m.steps?.find((x): x is ToolStep => x.k === 'tool' && x.ask === req);
                if (!req || !s) {
                    return;
                }
                if (a === 'allowA') {
                    const set = this.always.get(c.id) ?? new Set<string>();
                    set.add(s.name);
                    this.always.set(c.id, set);
                    this.toast(`${s.name === 'Bash' ? 'Reading commands are' : s.name + ' is'} always allowed in this chat`);
                    /* the questions already waiting for the same tool are answered too */
                    for (const o of m.steps ?? []) {
                        if (o !== s && o.k === 'tool' && o.ask && o.name === s.name) {
                            this.server.answer(c.id, o.ask, true);
                            delete o.ask;
                        }
                    }
                }
                delete s.ask;
                if (a === 'deny') {
                    s.live = false;
                    s.err = true;
                    s.res = 'Denied by you';
                }
                this.server.answer(c.id, req, a !== 'deny');
                this.renderLive();
                this.q.focus();
                return;
            }
            case 'smore': m.open = !m.open; this.renderConv(false); return;
            case 'edit':
                if (this.gen?.chat === c) {
                    this.stop();
                }
                m.editing = true;
                this.renderConv(false);
                return;
            case 'editcancel': delete m.editing; this.renderConv(false); this.q.focus(); return;
            case 'editsend': {
                const v = this.el.querySelector<HTMLTextAreaElement>('.ch-edit textarea')!.value.trim();
                if (!v || this.gen) {
                    return;
                }
                m.alts = m.alts ?? [m.text];
                m.branches = m.branches ?? [];
                m.branches[m.v ?? 0] = c.msgs.slice(i + 1);
                m.alts.push(v);
                m.v = m.alts.length - 1;
                m.text = v;
                delete m.editing;
                c.msgs.splice(i + 1);
                c.stale = true;
                this.respond(c);
                return;
            }
            case 'vprev': case 'vnext': {
                if (this.gen || !m.alts) {
                    return;
                }
                const nv = (m.v ?? 0) + (a === 'vnext' ? 1 : -1);
                if (nv < 0 || nv >= m.alts.length) {
                    return;
                }
                m.branches = m.branches ?? [];
                m.branches[m.v ?? 0] = c.msgs.slice(i + 1);
                m.v = nv;
                m.text = m.alts[nv];
                c.msgs.splice(i + 1, Infinity, ...(m.branches[nv] ?? []));
                c.stale = true;
                this.renderConv(false);
                this.save();
                return;
            }
        }
    }
}

/** Subsequence match; lower is better (gaps, and matches in the file name count more), -1 for no match. */
function fuzzy(s: string, f: string): number {
    if (!f) {
        return 0;
    }
    const base = s.lastIndexOf('/') + 1;
    if (s.slice(base).startsWith(f)) {
        return 0;
    }
    if (s.slice(base).includes(f)) {
        return 1;
    }
    if (s.includes(f)) {
        return 2;
    }
    let j = 0, gaps = 0, last = -1;
    for (let i = 0; i < s.length && j < f.length; i++) {
        if (s[i] === f[j]) {
            if (last >= 0 && i > last + 1) {
                gaps++;
            }
            last = i;
            j++;
        }
    }
    return j === f.length ? 3 + gaps : -1;
}
