// *****************************************************************************
// Mounts the New view (the folder map) and the Classic / New switch,
// wires the New view's keyboard router, and adds the toggle command.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createRoot } from '@theia/core/shared/react-dom/client';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Command, CommandContribution, CommandRegistry, isOSX } from '@theia/core/lib/common';
import { ApplicationShell, ConfirmDialog, ConfirmSaveDialog, FrontendApplicationContribution, KeybindingContribution, KeybindingRegistry, NavigatableWidget, OnWillStopAction, Saveable } from '@theia/core/lib/browser';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { SutideViewService } from './sutide-view-service.js';
import { ViewSwitcher } from './view-switcher.js';
import { FolderMapView } from '../new-view/folder-map-view.js';
import { NoteBox } from '../new-view/note-box.js';
import { FileLeaf } from '../new-view/file-leaf.js';
import { setVerticalKeys } from '../new-view/leaf-vim.js';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { SUTIDE_J_UP } from '../sutide-preferences.js';
import { SutideAi } from '../new-view/sutide-ai.js';
import { CHAT_KEYS, NODE_AI_KEYS, SutideKeyRouter } from '../new-view/sutide-key-router.js';
import { NodeAiBox } from '../new-view/node-ai-box.js';
import { ChatDrawer } from '../new-view/chat-drawer.js';
import { Sidebar } from '../new-view/sidebar.js';
import { StatusStrip } from '../new-view/status-strip.js';

export namespace SutideViewCommands {
    export const TOGGLE: Command = { id: 'sutide.view.toggle', label: 'SutIDE: Toggle Classic / New View' };
    export const SHOW_NEW: Command = { id: 'sutide.view.new', label: 'SutIDE: Show New View' };
    export const SHOW_CLASSIC: Command = { id: 'sutide.view.classic', label: 'SutIDE: Show Classic View' };
}

const TOGGLE_KEYBINDING = 'ctrlcmd+alt+n';
const TOGGLE_SHORTCUT_LABEL = isOSX ? '⌥⌘N' : 'Ctrl+Alt+N';

@injectable()
export class SutideViewContribution implements FrontendApplicationContribution, CommandContribution, KeybindingContribution {

    @inject(SutideViewService) protected readonly viewService: SutideViewService;
    @inject(FolderMapView) protected readonly folderMap: FolderMapView;
    @inject(SutideKeyRouter) protected readonly keyRouter: SutideKeyRouter;
    @inject(FileLeaf) protected readonly leaf: FileLeaf;
    @inject(PreferenceService) protected readonly preferences: PreferenceService;
    @inject(SutideAi) protected readonly ai: SutideAi;
    @inject(ChatDrawer) protected readonly chat: ChatDrawer;
    @inject(NodeAiBox) protected readonly nodeAi: NodeAiBox;
    @inject(Sidebar) protected readonly sidebar: Sidebar;
    @inject(StatusStrip) protected readonly strip: StatusStrip;
    @inject(ApplicationShell) protected readonly shell: ApplicationShell;
    @inject(WorkspaceService) protected readonly workspace: WorkspaceService;

    /** Ben's mapping (j up, k down) unless turned off in settings */
    protected jUp = true;

    onStart(): void {
        this.viewService.applyBodyClass();
        if (isOSX && environment.electron.is()) {
            /* the window has no system title bar on macOS: a strip in the app's own colour carries the window buttons */
            document.body.classList.add('sutide-inset-title');
            this.host('sutide-titlebar');
        }
        this.folderMap.mount(this.host('sutide-new-view-host'));
        this.chat.mount(this.folderMap.host);
        this.sidebar.mount(this.folderMap.host);
        this.strip.mount(this.folderMap.host);
        createRoot(this.host('sutide-switch-host')).render(<ViewSwitcher service={this.viewService} shortcut={TOGGLE_SHORTCUT_LABEL} />);

        this.keyRouter.register(event => this.mapKey(event), 0);
        /* ⌘L: the AI chat, from anywhere in the New view (also while typing) */
        this.keyRouter.register(event => this.chat.key(event), CHAT_KEYS, true);
        /* ⌘S and Esc reach the open file even while typing in it */
        this.keyRouter.register(event => this.leaf.globalKey(event), 50, true);
        /* ⌘N closes an open note, even while typing in it */
        this.keyRouter.register(event => NoteBox.key(event), 100, true);
        /* ⌘M marker picker, ⇧⌘M legend; while one is open it takes the keys (its name field too) */
        this.keyRouter.register(event => this.folderMap.markerKey(event, this.jUp), 150, true);
        /* ⌘I on a node opens its AI box; while it's open the box takes every key (in the code, ⌘I stays the code's prompt) */
        this.keyRouter.register(event => this.nodeAi.key(event), NODE_AI_KEYS, true);
        /* another page than the Workspace is open: the Workspace takes no keys (the AI chat still does) */
        this.keyRouter.register(event => this.sidebar.key(event), CHAT_KEYS - 1, true);
        this.keyRouter.start();
        const applyKeys = () => {
            this.jUp = this.preferences.get<boolean>(SUTIDE_J_UP) ?? true;
            setVerticalKeys(this.jUp);
        };
        applyKeys();
        this.preferences.ready.then(applyKeys);
        this.preferences.onPreferenceChanged(e => e.preferenceName === SUTIDE_J_UP && applyKeys());
        this.viewService.onDidChangeMode(mode => mode === 'new' && this.takeFocus());
    }

    /** Unsaved files in the New view: ask before quitting. */
    /** Unsaved files ask before quitting: Save, Don't Save or Cancel. A plain `true` here would cancel the quit with no dialog. */
    onWillStop(): OnWillStopAction<void> | undefined {
        const ai = this.leaf.aiUnreviewed;
        if (!this.unsaved().length && !ai.length) {
            return undefined;
        }
        return {
            reason: ai.length ? 'AI changes not reviewed in the New view' : 'Unsaved files in the New view',
            action: async () => {
                if (ai.length) {
                    const msg = document.createElement('div');
                    msg.textContent = `${ai.length === 1 ? ai[0] : ai.join('\n')}\n\nChanges you haven't accepted are lost when you quit.`;
                    msg.style.whiteSpace = 'pre-line';
                    const quit = await new ConfirmDialog({
                        title: ai.length === 1 ? 'Quit with AI changes not reviewed?' : `Quit with AI changes in ${ai.length} files not reviewed?`,
                        msg, ok: 'Quit', cancel: 'Cancel'
                    }).open();
                    if (!quit) {
                        this.focusBack();
                        return false;
                    }
                }
                const files = this.unsaved();
                if (!files.length) {
                    return true;
                }
                const msg = document.createElement('div');
                msg.textContent = files.length === 1 ? 'Your changes will be lost if you don\'t save them.' : files.join('\n');
                msg.style.whiteSpace = 'pre-line';
                const save = await new ConfirmSaveDialog({
                    title: files.length === 1 ? `Save the changes to ${files[0].split('/').pop()}?` : `Save the changes to ${files.length} files?`,
                    msg, save: files.length === 1 ? 'Save' : 'Save All', dontSave: 'Don\'t Save', cancel: 'Cancel'
                }).open();
                if (save === undefined) {
                    this.focusBack();
                    return false;
                }
                if (!save) {
                    return true;
                }
                await this.shell.saveAll().catch(() => undefined);
                return await this.leaf.saveAll() && !this.classicUnsaved().length;
            }
        };
    }

    /** Every unsaved file, in the New view and in Classic tabs (untitled tabs are Theia's question). */
    protected unsaved(): string[] {
        return [...new Set([...this.leaf.unsaved, ...this.classicUnsaved()])];
    }

    protected classicUnsaved(): string[] {
        return this.shell.widgets.filter(w => Saveable.isDirty(w)).flatMap(w => {
            const uri = NavigatableWidget.is(w) ? w.getResourceUri() : undefined;
            if (!uri || uri.scheme === 'untitled') {
                return [];
            }
            const root = this.workspace.getWorkspaceRootUri(uri);
            return [root?.path.relative(uri.path)?.toString() ?? uri.path.base];
        });
    }

    onDidInitializeLayout(): void {
        if (this.viewService.mode === 'new') {
            this.takeFocus();
        }
    }

    /** After a dialog was cancelled: the keys go back to the code, or to the map. */
    protected focusBack(): void {
        if (this.leaf.inCode) {
            this.leaf.editor?.focus();
        } else {
            this.folderMap.focusHost();
        }
    }

    /** Pull focus out of the hidden classic IDE so keys reach the map. */
    protected takeFocus(): void {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest('#theia-app-shell')) {
            active.blur();
        }
        if (this.leaf.isOpen && this.leaf.editor?.isFocused()) {
            return;
        }
        this.folderMap.focusHost();
    }

    protected mapKey(event: KeyboardEvent): boolean {
        return this.folderMap.keyEvent(event, this.jUp);
    }

    protected host(className: string): HTMLElement {
        const host = document.createElement('div');
        host.className = className;
        document.body.appendChild(host);
        return host;
    }

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(SutideViewCommands.TOGGLE, { execute: () => this.viewService.toggle() });
        registry.registerCommand(SutideViewCommands.SHOW_NEW, { execute: () => this.viewService.mode = 'new' });
        registry.registerCommand(SutideViewCommands.SHOW_CLASSIC, { execute: () => this.viewService.mode = 'classic' });
        /* for custom bindings in keymaps.json, e.g. cmd+i when sutideVimMode == 'insert' */
        registry.registerCommand({ id: 'sutide.ai.setKey', label: 'SutIDE: Set Claude API Key' }, {
            execute: () => this.ai.askForKey()
        });
        registry.registerCommand({ id: 'sutide.ai.clearKey', label: 'SutIDE: Remove Claude API Key' }, {
            execute: () => this.ai.clearKey()
        });
        registry.registerCommand({ id: 'sutide.vim.normalMode', label: 'SutIDE: Vim Normal Mode' }, {
            execute: () => this.leaf.vim?.toNormal()
        });
    }

    registerKeybindings(registry: KeybindingRegistry): void {
        registry.registerKeybinding({ command: SutideViewCommands.TOGGLE.id, keybinding: TOGGLE_KEYBINDING });
    }
}
