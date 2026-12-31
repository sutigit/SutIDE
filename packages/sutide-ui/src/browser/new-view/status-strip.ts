// *****************************************************************************
// The status strip (rock 11): one floating strip centred at the bottom, the
// sidebar's twin. Only what matters (Ben, 31 Dec: "simplify the footer"): the
// repository, the branch as the one pill (* = uncommitted changes), sync (to pull
// ↓, to push ↑), problems as the nodes' health dots with counts, and the bell.
//
// The branch pill opens Theia's own source control view until the Source Control
// page (rock 25). Problems count files with errors and files with warnings across
// the project, from Theia's problem markers until the Health rock (21) defines them.
// The bell will collect finished AI jobs (not designed yet).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { DiagnosticSeverity } from '@theia/core/shared/vscode-languageserver-protocol';
import { GitState } from './git-state.js';
import { FolderMapModel } from './folder-map-model.js';
import { BRANCH_ICON, Sidebar } from './sidebar.js';

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const svg = (d: string) => `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const REPO = '<ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/>';
const SYNC = '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 3.5V8h4.5"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20.5V16h-4.5"/>';
const BELL = '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>';

@injectable()
export class StatusStrip {

    @inject(GitState) protected readonly git: GitState;
    @inject(ProblemManager) protected readonly problems: ProblemManager;
    @inject(FolderMapModel) protected readonly model: FolderMapModel;
    @inject(Sidebar) protected readonly sidebar: Sidebar;

    protected el: HTMLElement;
    protected counts: [number, number] = [0, 0];
    protected countTimer = 0;
    protected last = '';

    mount(host: HTMLElement): void {
        this.el = document.createElement('footer');
        this.el.className = 'sm-strip';
        this.el.setAttribute('aria-label', 'Status');
        host.appendChild(this.el);
        this.el.addEventListener('mousedown', e => {
            if ((e.target as HTMLElement).closest('[data-go="scm"]')) {
                e.preventDefault();
                this.sidebar.openSourceControl();
            }
        });
        this.git.onDidChange(() => this.draw());
        this.model.onDidChange(() => this.draw());
        this.problems.onDidChangeMarkers(() => {
            /* language servers report in bursts: count at most a few times a second */
            if (!this.countTimer) {
                this.countTimer = window.setTimeout(() => {
                    this.countTimer = 0;
                    this.count();
                }, 300);
            }
        });
        this.count();
    }

    /** Files with errors and files with warnings, inside the project. */
    protected count(): void {
        const root = this.model.root?.uri.toString();
        let e = 0, w = 0;
        if (root) {
            for (const [uri, coll] of this.problems.getMarkersByUri()) {
                if (!uri.startsWith(root + '/')) {
                    continue;
                }
                let worst = 0;
                for (const m of coll.findMarkers({})) {
                    const s = m.data.severity;
                    if (s === DiagnosticSeverity.Error) {
                        worst = 2;
                        break;
                    }
                    if (s === DiagnosticSeverity.Warning) {
                        worst = 1;
                    }
                }
                if (worst === 2) {
                    e++;
                } else if (worst === 1) {
                    w++;
                }
            }
        }
        if (e !== this.counts[0] || w !== this.counts[1]) {
            this.counts = [e, w];
            this.draw();
        }
    }

    protected draw(): void {
        const root = this.model.root;
        this.el.hidden = !root;
        if (!root) {
            return;
        }
        const s = this.git.snap, items: string[] = [];
        items.push(`<span title="${s?.repo ? 'Repository' : 'Project (not a git repository)'}">${svg(REPO)}${esc(s?.repo ? s.name : root.name)}</span>`);
        if (s?.repo) {
            const name = (s.branch || 'no branch') + (s.dirty ? '*' : '');
            items.push(`<span class="click br" data-go="scm" title="${s.detached ? 'No branch: a commit is checked out' : 'Branch'}${s.dirty ? ' · * uncommitted changes' : ''} · opens source control">${svg(BRANCH_ICON)}<span>${esc(name)}</span></span>`);
            if (s.upstream) {
                items.push(`<span title="Synchronize changes: ${s.behind} to pull, ${s.ahead} to push">${svg(SYNC)}${s.behind}↓ ${s.ahead}↑</span>`);
            }
        }
        const [e, w] = this.counts;
        items.push(`<span class="prob" title="Files with errors · files with warnings, across the project"><b class="sdot err"></b><i>${e}</i><b class="sdot warn"></b><i>${w}</i></span>`);
        items.push(`<span class="bell" title="Notifications · finished AI jobs will land here (coming later)">${svg(BELL)}</span>`);
        const html = items.join('');
        if (this.last !== html) {
            this.last = html;
            this.el.innerHTML = html;
        }
    }
}
