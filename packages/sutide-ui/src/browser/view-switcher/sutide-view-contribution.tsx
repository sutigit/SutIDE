// *****************************************************************************
// Mounts the New view and the Classic / New switch, and adds the toggle command.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as React from '@theia/core/shared/react';
import { createRoot } from '@theia/core/shared/react-dom/client';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Command, CommandContribution, CommandRegistry, isOSX } from '@theia/core/lib/common';
import { FrontendApplicationContribution, KeybindingContribution, KeybindingRegistry } from '@theia/core/lib/browser';
import { SutideViewService } from './sutide-view-service.js';
import { ViewSwitcher } from './view-switcher.js';
import { NewView } from '../new-view/new-view.js';

export namespace SutideViewCommands {
    export const TOGGLE: Command = { id: 'sutide.view.toggle', label: 'SutIDE: Toggle Classic / New View' };
    export const SHOW_NEW: Command = { id: 'sutide.view.new', label: 'SutIDE: Show New View' };
    export const SHOW_CLASSIC: Command = { id: 'sutide.view.classic', label: 'SutIDE: Show Classic View' };
}

const TOGGLE_KEYBINDING = 'ctrlcmd+alt+n';
const TOGGLE_SHORTCUT_LABEL = isOSX ? '⌥⌘N' : 'Ctrl+Alt+N';

@injectable()
export class SutideViewContribution implements FrontendApplicationContribution, CommandContribution, KeybindingContribution {

    @inject(SutideViewService)
    protected readonly viewService: SutideViewService;

    onStart(): void {
        this.viewService.applyBodyClass();
        this.mount('sutide-new-view-host', <NewView shortcut={TOGGLE_SHORTCUT_LABEL} />);
        this.mount('sutide-switch-host', <ViewSwitcher service={this.viewService} shortcut={TOGGLE_SHORTCUT_LABEL} />);
    }

    protected mount(className: string, element: React.ReactElement): void {
        const host = document.createElement('div');
        host.className = className;
        document.body.appendChild(host);
        createRoot(host).render(element);
    }

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(SutideViewCommands.TOGGLE, { execute: () => this.viewService.toggle() });
        registry.registerCommand(SutideViewCommands.SHOW_NEW, { execute: () => this.viewService.mode = 'new' });
        registry.registerCommand(SutideViewCommands.SHOW_CLASSIC, { execute: () => this.viewService.mode = 'classic' });
    }

    registerKeybindings(registry: KeybindingRegistry): void {
        registry.registerKeybinding({ command: SutideViewCommands.TOGGLE.id, keybinding: TOGGLE_KEYBINDING });
    }
}
