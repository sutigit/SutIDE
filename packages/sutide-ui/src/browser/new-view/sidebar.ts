// *****************************************************************************
// The sidebar (rock 11): a quiet rail floating on the left, always there, never
// collapsing. Top: Search, Workspace (everything built so far: the Atlas, Folder
// and File Views, the chats), Source Control. Bottom: Profile, Settings.
// Switching pages keeps the Workspace exactly as it was; while another page is
// open the Workspace takes no keys. Click to switch, no keys yet.
//
// Until the Source Control page is built (rock 25), Source Control opens Theia's
// own source control view (Ben, 31 Dec: it has to be usable until then).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { CommandService } from '@theia/core/lib/common/command';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { SutideViewService } from '../view-switcher/sutide-view-service.js';
import { FolderMapModel } from './folder-map-model.js';
import '../../../src/browser/new-view/workspace.css';

export type Page = 'search' | 'work' | 'settings';

const ICON = (d: string, extra = '') => `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${d}</svg>`;
export const BRANCH_ICON = '<circle cx="6.5" cy="5.5" r="2.2"/><circle cx="6.5" cy="18.5" r="2.2"/><circle cx="17.5" cy="8.5" r="2.2"/><path d="M6.5 7.7v8.6"/><path d="M17.5 10.7c0 4-11 2.5-11 5.6"/>';
const BUTTONS: [string, string, string][] = [
    ['search', 'Search', '<circle cx="10.5" cy="10.5" r="6.3"/><path d="m15.2 15.2 5.3 5.3"/>'],
    ['work', 'Workspace', '<path d="M2.5 8.5 12 5l9.5 3.5L12 12z"/><path d="m2.5 12.5 9.5 3.5 9.5-3.5"/><path d="m2.5 16.5 9.5 3.5 9.5-3.5"/>'],
    ['scm', 'Source control · opens the classic source control view for now', BRANCH_ICON],
    ['', '', ''],
    ['profile', 'Profile (not designed yet)', '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="10" r="3.2"/><path d="M6.3 18.2c1.3-2.3 3.3-3.4 5.7-3.4s4.4 1.1 5.7 3.4"/>'],
    ['settings', 'Settings', '<circle cx="12" cy="12" r="3"/><path d="M12 2.8l1.6 2.3 2.7-.7.7 2.7 2.6 1-.9 2.6 1.5 2.3-2.3 1.5.1 2.8-2.8.2-1.2 2.5-2.5-1.3-2.5 1.3-1.2-2.5-2.8-.2.1-2.8L3.8 13l1.5-2.3-.9-2.6 2.6-1 .7-2.7 2.7.7z"/>']
];
const TITLES: Record<string, string> = { search: 'Search', settings: 'Settings' };

@injectable()
export class Sidebar {

    @inject(SutideViewService) protected readonly viewService: SutideViewService;
    @inject(ApplicationShell) protected readonly shell: ApplicationShell;
    @inject(CommandService) protected readonly commands: CommandService;
    @inject(FolderMapModel) protected readonly model: FolderMapModel;

    protected rail: HTMLElement;
    protected pages: HTMLElement;
    protected host: HTMLElement;
    protected _page: Page = 'work';

    protected readonly pageChanged = new Emitter<Page>();
    readonly onDidChangePage: Event<Page> = this.pageChanged.event;

    get page(): Page { return this._page; }

    mount(host: HTMLElement): void {
        this.host = host;
        this.rail = document.createElement('nav');
        this.rail.className = 'sm-rail';
        this.rail.setAttribute('aria-label', 'Pages');
        this.rail.innerHTML = BUTTONS.map(([id, title, icon]) => id
            ? `<button type="button" tabindex="-1" data-pg="${id}" title="${title}"${id === 'work' ? ' class="on"' : ''}>${ICON(icon)}</button>`
            : '<span class="sp"></span>').join('');
        this.pages = document.createElement('div');
        this.pages.className = 'sm-pages';
        host.append(this.rail, this.pages);
        this.rail.addEventListener('mousedown', e => {
            const b = (e.target as HTMLElement).closest<HTMLElement>('[data-pg]');
            if (b) {
                e.preventDefault();
                this.go(b.dataset.pg!);
            }
        });
    }

    /** A sidebar button: a page, Source Control, or Profile (nothing yet). */
    go(id: string): void {
        if (id === 'profile') {
            return;
        }
        if (id === 'scm') {
            this.openSourceControl();
            return;
        }
        this.show(id as Page);
    }

    show(page: Page): void {
        if (page === this._page) {
            return;
        }
        this._page = page;
        this.rail.querySelectorAll<HTMLElement>('[data-pg]').forEach(b => b.classList.toggle('on', b.dataset.pg === page));
        this.host.classList.toggle('on-page', page !== 'work');
        if (page === 'work') {
            this.pages.innerHTML = '';
            this.host.focus({ preventScroll: true });
        } else {
            const project = this.model.root?.name;
            this.pages.innerHTML = `<section class="sm-page" aria-label="${TITLES[page]}"><div class="pg-head"><b>${TITLES[page]}</b>${project ? `<span>${project.replace(/[&<>"']/g, '')}</span>` : ''}</div><p class="pg-empty">Nothing here yet.</p></section>`;
        }
        this.pageChanged.fire(page);
    }

    /** Theia's own source control view, in the classic view (until the Source Control page, rock 25). */
    async openSourceControl(): Promise<void> {
        this.viewService.mode = 'classic';
        const id = 'scm-view-container';
        if (this.shell.getWidgets('left').some(w => w.id === id)) {
            await this.shell.activateWidget(id);
        } else {
            await this.commands.executeCommand('scmView:toggle').catch(() => undefined);
        }
    }

    /** While another page is open the Workspace takes no keys (⌘L and ⌥⌘N still work). */
    key(event: KeyboardEvent): boolean {
        if (this._page === 'work' || (event.metaKey && event.altKey) || ['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) {
            return false;
        }
        return true;
    }
}
