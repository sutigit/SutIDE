// *****************************************************************************
// One keyboard router for the New view.
// Order: text fields (the editor and the ⌘I prompt, later) get keys first,
// then registered handlers by priority (the folder map is priority 0).
// In the Classic view the router does nothing, so Theia keeps its own keys.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Disposable } from '@theia/core/lib/common/disposable';
import { SutideViewService } from '../view-switcher/sutide-view-service.js';

/** Returns true when it handled the key. */
export type SutideKeyHandler = (event: KeyboardEvent) => boolean;

/** Handlers from this priority up also see keys typed in the AI chat. */
export const CHAT_KEYS = 300;

/** The box of ⌘I on a node: while it has the focus, only its own handler sees keys. */
export const NODE_AI_KEYS = 160;

const TEXT_FIELDS = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], .monaco-editor';

@injectable()
export class SutideKeyRouter {

    @inject(SutideViewService) protected readonly viewService: SutideViewService;

    protected handlers: { handler: SutideKeyHandler; priority: number; inTextFields: boolean }[] = [];
    protected started = false;

    /**
     * Handlers run by priority, highest first. Only handlers registered with
     * `inTextFields` see keys typed in a text field or editor (for ⌘S and the like).
     */
    register(handler: SutideKeyHandler, priority = 0, inTextFields = false): Disposable {
        const entry = { handler, priority, inTextFields };
        this.handlers.push(entry);
        this.handlers.sort((a, b) => b.priority - a.priority);
        return Disposable.create(() => this.handlers = this.handlers.filter(h => h !== entry));
    }

    start(): void {
        if (!this.started) {
            this.started = true;
            /* capture on window runs before Theia's own keybinding listener on document */
            window.addEventListener('keydown', e => this.route(e), true);
        }
    }

    protected route(event: KeyboardEvent): void {
        if (this.viewService.mode !== 'new' || event.isComposing) {
            return;
        }
        /* a dialog (the quit prompt, for one) keeps its own keys: Enter, Esc, Tab */
        if (document.querySelector('.dialogOverlay')) {
            return;
        }
        /* keys someone already took stay theirs, except in the code, where the open file's own keys (⌘S, Esc) still count */
        const taken = event.defaultPrevented;
        const target = event.target instanceof HTMLElement ? event.target : undefined;
        /* focus left behind in the hidden classic IDE does not count as a text field */
        const stale = !!target?.closest('#theia-app-shell');
        const inText = !!target && !stale && !!target.closest(TEXT_FIELDS);
        /* keys typed in the AI chat stay in it: only the chat's own handlers (priority CHAT_KEYS and up) see them */
        const inChat = !!target?.closest('.sm-chat');
        const inNodeAi = !!target?.closest('.sm-nask');
        for (const { handler, priority, inTextFields } of this.handlers) {
            if (inChat && priority < CHAT_KEYS) {
                continue;
            }
            if (inNodeAi && priority !== NODE_AI_KEYS) {
                continue;
            }
            if ((inText ? inTextFields : !taken) && handler(event)) {
                event.preventDefault();
                event.stopPropagation();
                if (stale) {
                    target!.blur();
                }
                return;
            }
        }
    }
}
