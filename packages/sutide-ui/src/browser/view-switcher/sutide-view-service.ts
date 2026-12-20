// *****************************************************************************
// SutIDE view mode: 'classic' is the full Theia-based IDE, 'new' is the blank
// canvas that the new SutIDE experience is being built on.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';

export type SutideViewMode = 'classic' | 'new';

@injectable()
export class SutideViewService {

    static readonly STORAGE_KEY = 'sutide.viewMode';

    protected readonly onDidChangeModeEmitter = new Emitter<SutideViewMode>();
    readonly onDidChangeMode: Event<SutideViewMode> = this.onDidChangeModeEmitter.event;

    protected _mode: SutideViewMode = this.restore();

    get mode(): SutideViewMode {
        return this._mode;
    }

    set mode(mode: SutideViewMode) {
        if (mode === this._mode) {
            return;
        }
        this._mode = mode;
        window.localStorage.setItem(SutideViewService.STORAGE_KEY, mode);
        this.applyBodyClass();
        this.onDidChangeModeEmitter.fire(mode);
    }

    toggle(): void {
        this.mode = this._mode === 'new' ? 'classic' : 'new';
    }

    applyBodyClass(): void {
        document.body.classList.toggle('sutide-mode-new', this._mode === 'new');
        document.body.classList.toggle('sutide-mode-classic', this._mode === 'classic');
    }

    protected restore(): SutideViewMode {
        const stored = window.localStorage.getItem(SutideViewService.STORAGE_KEY);
        return stored === 'classic' ? 'classic' : 'new';
    }
}
