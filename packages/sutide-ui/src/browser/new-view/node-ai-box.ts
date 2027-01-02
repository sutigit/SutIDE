// *****************************************************************************
// ⌘I on a node: a small AI chat beside the focused folder or file, in the Atlas,
// the Folder View and the File View tree. It looks like the ⌘L chat in small and
// shares its parts (the folder and file details, the answer's Markdown).
//
// ⌘I opens and closes it (it never sends), Esc does nothing, and while it is open
// it takes every key: Enter sends, Shift+Enter is a new line, Tab switches Code /
// Ask, ⌘N starts a new chat on the node. Opening moves the focus spot to the left
// first (Atlas, Folder View), then the box fades in; closing does the reverse.
//
// It is separate from the ⌘I prompt inside the code, which works as before. The
// work itself runs in NodeJobs, so closing the box never stops it.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { isOSX } from '@theia/core/lib/common/os';
import { ChatDrawer } from './chat-drawer.js';
import { md } from './markdown.js';
import { FolderMapView } from './folder-map-view.js';
import { NodeChat, NodeJobs, NodeMsg } from './node-jobs.js';
import { NodeAiMode } from '../../common/sutide-node-ai-protocol.js';
import '../../../src/browser/new-view/node-ai.css';
import { followTop, scrollKey } from './answer-scroll.js';

const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const FOLDER = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h7l2 2h9v11H3z"/></svg>';
const FILE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
const SEND = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
const STOP = '<svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg>';

/** the box's look and motion (prototype, 30 Dec) */
const BOX = { w: 460, gap: 28, pad: 12, share: 0.62, minH: 320, maxH: 560, fadeIn: 140, fadeOut: 100, focusX: 0.3 };

const isCmd = (e: KeyboardEvent) => isOSX ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;

@injectable()
export class NodeAiBox {

    @inject(NodeJobs) protected readonly jobs: NodeJobs;
    @inject(ChatDrawer) protected readonly chat: ChatDrawer;
    @inject(FolderMapView) protected readonly view: FolderMapView;

    protected el: HTMLElement | undefined;
    protected q: HTMLTextAreaElement;
    protected at: { path: string; file: boolean; mode: NodeAiMode; gone: boolean } | undefined;
    protected timer = 0;
    protected raf = 0;
    protected mounted = false;

    get isOpen(): boolean { return !!this.at; }

    protected mount(): void {
        if (this.mounted) {
            return;
        }
        this.mounted = true;
        this.q = document.createElement('textarea');
        this.q.className = 'nk-q';
        this.q.rows = 2;
        this.q.spellcheck = false;
        this.q.setAttribute('aria-label', 'Message');
        this.q.addEventListener('input', () => this.grow());
        this.jobs.toast = msg => this.view.flash(msg);
        this.jobs.settings = () => ({ model: this.chat.modelId, askEffort: this.chat.thinking ? 'high' : 'low' });
        this.jobs.onDidChange(path => {
            if (this.at && this.at.path === path && this.el) {
                cancelAnimationFrame(this.raf);
                this.raf = requestAnimationFrame(() => this.update());
            }
        });
    }

    // ------------------------------------------------------------------ keys

    /** ⌘I on a node opens the box; while it's open every key comes here. */
    key(e: KeyboardEvent): boolean {
        const k = e.key.toLowerCase();
        if (!this.at) {
            if (!isCmd(e) || e.shiftKey || e.altKey || k !== 'i' || this.view.nodeAiBlocked) {
                return false;
            }
            this.open();
            return true;
        }
        const c = this.jobs.chat(this.at.path);
        if (isCmd(e) && !e.shiftKey && !e.altKey && k === 'i') {
            this.close();
            return true;
        }
        if (isCmd(e) && !e.shiftKey && !e.altKey && k === 'n') {
            this.newChat();
            return true;
        }
        if (e.key === 'Escape') {
            return true;
        }
        if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
            if (!this.at.gone) {
                this.setMode(this.at.mode === 'ask' ? 'code' : 'ask');
            }
            return true;
        }
        if (scrollKey(e, this.el?.querySelector<HTMLElement>('.nk-conv'))) {
            return true;
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.metaKey && !e.ctrlKey) {
            this.send();
            return true;
        }
        void c;
        if (document.activeElement !== this.q) {
            /* the box takes every key: bring them back into its text box */
            this.q.focus({ preventScroll: true });
            if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
                this.q.setRangeText(e.key, this.q.selectionStart, this.q.selectionEnd, 'end');
                this.grow();
            }
            return true;
        }
        /* editing keys type into the box; other shortcuts are held while it is open */
        if ((e.metaKey || e.ctrlKey) && !['a', 'c', 'v', 'x', 'z', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'backspace', 'delete'].includes(k)) {
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ open / close

    open(): void {
        this.mount();
        const t = this.view.nodeTarget();
        if (!t) {
            this.view.flash('Nothing here to ask about');
            return;
        }
        window.clearTimeout(this.timer);
        this.el?.remove();
        this.el = undefined;
        /* removed since the last commit: Ask only (it reads the last commit); Code has nothing on disk to change */
        const gone = this.view.git.mark(t.path) === 'gone';
        this.at = { path: t.path, file: !t.dir, mode: gone ? 'ask' : 'code', gone };
        this.q.value = '';
        this.jobs.shownPath = t.path;
        this.jobs.seen(t.path);
        this.view.host.classList.add('naskon');
        /* the nodes move first, then the box appears beside them */
        const ms = this.view.shiftFocus(BOX.focusX);
        this.timer = window.setTimeout(() => this.draw(true), ms);
        this.watchFocus();
    }

    protected focusWatch = 0;

    /** The box belongs to its node: it closes when the node loses focus or the view changes (the chat is kept). */
    protected watchFocus(): void {
        window.clearInterval(this.focusWatch);
        const view = this.view.host.querySelector('.sm-lvl span')?.textContent;
        this.focusWatch = window.setInterval(() => {
            if (!this.at) {
                window.clearInterval(this.focusWatch);
                return;
            }
            const now = this.view.host.querySelector('.sm-lvl span')?.textContent;
            if (this.view.nodeAiBlocked || this.view.nodeTarget()?.path !== this.at.path || now !== view) {
                this.close();
            }
        }, 150);
    }

    close(): void {
        if (!this.at) {
            return;
        }
        window.clearTimeout(this.timer);
        this.at = undefined;
        this.jobs.shownPath = undefined;
        this.view.host.classList.remove('naskon');
        const el = this.el;
        this.el = undefined;
        const back = () => {
            el?.remove();
            this.view.shiftFocus(0.5);
        };
        if (el && !this.view.calm()) {
            el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: BOX.fadeOut, easing: 'ease-in', fill: 'forwards' });
            this.timer = window.setTimeout(back, BOX.fadeOut);
        } else {
            back();
        }
        this.view.focusHost();
    }

    // ------------------------------------------------------------------ drawing

    protected height(): number {
        const h = this.view.mainArea.clientHeight;
        return Math.round(Math.min(BOX.maxH, Math.max(BOX.minH, h * BOX.share)));
    }

    /** The whole box: placed beside the node, the text box level with the node's middle. */
    protected draw(fresh: boolean): void {
        const at = this.at;
        if (!at) {
            return;
        }
        const main = this.view.mainArea, H = this.height();
        const el = this.el ?? document.createElement('div');
        if (!this.el) {
            el.className = 'sm-nask';
            el.setAttribute('role', 'dialog');
            el.setAttribute('aria-label', 'AI on this node');
            el.addEventListener('mousedown', e => this.click(e));
            main.appendChild(el);
            this.el = el;
        }
        el.style.height = H + 'px';
        el.innerHTML = '<div class="nk-conv"><div class="nk-col"></div></div><div class="nk-foot"><div class="nk-queue"></div><div class="nk-inbox"><div class="nk-bar"></div></div></div>';
        el.querySelector('.nk-inbox')!.prepend(this.q);
        this.update(false);
        this.place();
        if (fresh) {
            if (!this.view.calm()) {
                el.animate([{ opacity: 0, transform: 'translateX(-6px)' }, { opacity: 1, transform: 'none' }], { duration: BOX.fadeIn, easing: 'ease-out' });
            }
            this.q.focus({ preventScroll: true });
        }
        this.grow();
    }

    /** Grows down from a node high up, up from one at the middle or lower, so the text box stays level with the node. */
    protected place(): void {
        const el = this.el;
        if (!el) {
            return;
        }
        const main = this.view.mainArea, p = main.getBoundingClientRect(), r = this.view.nodeTarget()?.rect;
        const bw = el.offsetWidth, bh = el.offsetHeight, inbox = el.querySelector<HTMLElement>('.nk-foot')!;
        let left = (p.width - bw) / 2, top = (p.height - bh) / 2, up = true;
        if (r && r.width) {
            const mid = r.top - p.top + r.height / 2;
            up = mid - inbox.offsetHeight / 2 + bh > p.height - BOX.pad;
            el.classList.toggle('up', up);
            left = r.right - p.left + BOX.gap;
            if (left + bw > p.width - BOX.pad) {
                left = r.left - p.left - bw - BOX.gap;
            }
            top = mid - (inbox.offsetTop + inbox.offsetHeight / 2);
        }
        el.classList.toggle('up', up);
        el.style.left = `${Math.round(Math.max(BOX.pad, Math.min(left, p.width - bw - BOX.pad)))}px`;
        el.style.top = `${Math.round(Math.max(BOX.pad, Math.min(top, p.height - bh - BOX.pad)))}px`;
    }

    /** The conversation, the queue and the bar, from the node's chat (the text box keeps what you type). */
    protected update(keepPlace = true): void {
        const at = this.at, el = this.el;
        if (!at || !el) {
            return;
        }
        const c = this.jobs.chat(at.path), has = !!c && c.msgs.length > 0, busy = !!c?.busy, ask = at.mode === 'ask';
        const t = at.file ? 'file' : 'folder';
        const wasHas = el.classList.contains('has');
        el.classList.toggle('has', has);
        el.classList.toggle('ask', ask);
        const conv = el.querySelector<HTMLElement>('.nk-conv')!, col = conv.querySelector<HTMLElement>('.nk-col')!;
        const end = conv.scrollTop + conv.clientHeight >= conv.scrollHeight - 8;
        if (!has) {
            if (!col.querySelector('.ch-empty') || wasHas) {
                this.chat.renderDetails(col, at.path, at.file);
            }
        } else {
            col.innerHTML = c!.msgs.map((m, i) => this.msgHTML(c!, m, i === c!.msgs.length - 1)).join('');
            if (!wasHas) {
                conv.scrollTop = conv.scrollHeight;
            } else if (end) {
                /* follow the answer down, until its start reaches the top */
                conv.scrollTop = Math.max(conv.scrollTop, followTop(conv, col.querySelector('.nk-msg.ai:last-child')));
            }
        }
        el.querySelector('.nk-queue')!.innerHTML = (c?.queue ?? []).map((x, i) =>
            `<div><i>Queued</i><span>${esc(x.q)}</span><b data-q="${i}" title="Remove from the queue">×</b></div>`).join('');
        this.q.placeholder = at.gone ? `Ask about this removed ${t} (as it was in the last commit)…` : ask ? `Ask anything about this ${t}…` : `How should this ${t} change?`;
        const cmd = isOSX ? '⌘' : 'Ctrl+';
        el.querySelector('.nk-bar')!.innerHTML = `<span class="nk-modes${at.gone ? ' askonly' : ''}" title="${at.gone ? 'Removed: Ask only. Nothing on disk to change' : 'Tab switches'}"><span data-m="code" class="${ask ? '' : 'on'}">Code</span><span data-m="ask" class="${ask ? 'on' : ''}">Ask</span></span>`
            + `${has && !busy ? `<span class="nk-new" data-a="new" title="New chat on this node"><kbd>${cmd}N</kbd> New chat</span>` : ''}`
            + `<span class="nk-hint">${cmd}I close</span>`
            + (busy ? `<button class="nk-send stop" type="button" data-a="stop" title="Stop · Enter queues your message">${STOP}</button>`
                : `<button class="nk-send${this.q.value.trim() ? '' : ' off'}" type="button" data-a="send" title="Send (Enter)">${SEND}</button>`);
        if (keepPlace && has !== wasHas) {
            this.place();
        }
    }

    protected msgHTML(c: NodeChat, m: NodeMsg, last: boolean): string {
        let ai = '';
        if (m.mode === 'code' && m.files && (m.files.length || m.done)) {
            const files = m.files.filter(f => !f.folder), dirs = m.files.length - files.length;
            const n = files.filter(f => f.state === 'done').length, all = m.files.length;
            const s = (k: number) => `${k} file${k === 1 ? '' : 's'}`;
            const made = dirs ? `made ${dirs} folder${dirs === 1 ? '' : 's'}` : '';
            const did = (verb: string, k: number) => [files.length ? `${verb} ${s(k)}` : '', made].filter(Boolean).join(' · ').replace(/^m/, 'M');
            const head = !m.done ? (all ? did('Changing', files.length) : '') : all ? did('Changed', n) : (m.a.trim() || m.err || m.stopped ? '' : 'Changed nothing');
            ai += head ? `<p class="nk-sum">${head}</p>` : '';
            if (all) {
                ai += `<div class="nk-files">${m.files.map(f => `<div class="${f.state === 'done' ? '' : 'wait'}">${f.folder ? FOLDER : FILE}<span><bdi>${esc(f.path)}${f.folder ? '/' : ''}</bdi></span>`
                    + (f.folder ? '<span class="diff">new</span>' : f.state === 'done' ? `<span class="diff"><b>+${f.add}</b><s>−${f.del}</s></span>` : '<span class="ch-spin"></span>') + '</div>').join('')}</div>`;
            }
        }
        if (m.a.trim()) {
            ai += `<div class="ch-bub">${md(m.a)}</div>`;
        }
        if (m.waiting) {
            const ahead = this.jobs.waitingAhead(c.path), running = this.jobs.runningCount;
            ai += `<div class="nk-work wait"><span class="nk-ring"></span><span>Waiting for a turn · ${running} node${running === 1 ? ' is' : 's are'} working${ahead > 0 ? ` · ${ahead} ahead` : ''}</span></div>`;
        } else if (!m.done) {
            ai += `<div class="nk-work"><span class="ch-spin"></span><span class="nk-shine">${m.mode === 'ask' ? 'Thinking' : 'Writing'}</span></div>`;
        }
        if (m.stopped) {
            ai += '<div class="nk-stop">Stopped</div>';
        }
        if (m.err) {
            ai += `<div class="nk-err"><div>${md(m.err)}</div>${last && !c.busy ? '<button type="button" class="nk-retry" data-a="retry">Retry</button>' : ''}</div>`;
        }
        return `<div class="nk-msg me"><span class="nk-ml">${m.mode === 'ask' ? 'Ask' : 'Code'}</span><div class="nk-bub">${esc(m.q)}</div></div><div class="nk-msg ai">${ai}</div>`;
    }

    protected grow(): void {
        this.q.style.height = 'auto';
        this.q.style.height = Math.min(140, Math.max(44, this.q.scrollHeight)) + 'px';
        this.el?.querySelector('.nk-send:not(.stop)')?.classList.toggle('off', !this.q.value.trim());
    }

    // ------------------------------------------------------------------ actions

    protected setMode(mode: NodeAiMode): void {
        if (this.at && this.at.mode !== mode && !this.at.gone) {
            this.at.mode = mode;
            this.update();
        }
    }

    protected send(): void {
        const at = this.at, q = this.q.value.trim();
        if (!at || !q) {
            return;
        }
        this.q.value = '';
        this.grow();
        this.jobs.send(at.path, at.file, at.mode, q);
    }

    protected stop(): void {
        if (!this.at) {
            return;
        }
        const back = this.jobs.stop(this.at.path);
        if (back.length) {
            /* as in the ⌘L chat: a stop hands queued messages back to the text box */
            this.q.value = back.join('\n') + (this.q.value ? '\n' + this.q.value : '');
            this.grow();
        }
    }

    protected newChat(): void {
        if (!this.at) {
            return;
        }
        if (!this.jobs.newChat(this.at.path)) {
            this.view.flash('Still working · stop it first');
            return;
        }
        this.q.value = '';
        this.update();
        this.grow();
    }

    /** Clickable like the ⌘L chat: the switch, send / stop, New chat, Retry and the queue's ×. */
    protected click(e: MouseEvent): void {
        const t = e.target as HTMLElement, at = this.at;
        if (!at) {
            return;
        }
        if (t !== this.q) {
            e.preventDefault();
            this.q.focus({ preventScroll: true });
        }
        const m = t.closest<HTMLElement>('[data-m]'), a = t.closest<HTMLElement>('[data-a]'), q = t.closest<HTMLElement>('[data-q]');
        if (m) {
            this.setMode(m.dataset.m as NodeAiMode);
        } else if (q) {
            this.jobs.removeQueued(at.path, +q.dataset.q!);
        } else if (a?.dataset.a === 'send') {
            this.send();
        } else if (a?.dataset.a === 'stop') {
            this.stop();
        } else if (a?.dataset.a === 'new') {
            this.newChat();
        } else if (a?.dataset.a === 'retry') {
            this.jobs.retry(at.path);
        }
    }
}
