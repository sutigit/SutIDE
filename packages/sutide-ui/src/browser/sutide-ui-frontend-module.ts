// *****************************************************************************
// SutIDE UI: registers the SutIDE theme and the global layout polish.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule, injectable, inject } from '@theia/core/shared/inversify';
import { CommonFrontendContribution, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { SutideCommonFrontendContribution } from './view-switcher/sutide-common-contribution.js';
import { QuickFileOpenService } from '@theia/file-search/lib/browser/quick-file-open';
import { SutideQuickFileOpen } from './view-switcher/sutide-quick-file-open.js';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';
import lightPlus from '@theia/monaco/data/monaco-themes/vscode/light_plus.json' with { type: 'json' };
import lightVs from '@theia/monaco/data/monaco-themes/vscode/light_vs.json' with { type: 'json' };
import darkPlus from '@theia/monaco/data/monaco-themes/vscode/dark_plus.json' with { type: 'json' };
import darkVs from '@theia/monaco/data/monaco-themes/vscode/dark_vs.json' with { type: 'json' };
import { SUTIDE_DARK_THEME_ID, SUTIDE_LIGHT_THEME_ID, sutideDarkThemeJson, sutideLightThemeJson } from './sutide-themes.js';
import { CommandContribution } from '@theia/core/lib/common';
import { KeybindingContribution } from '@theia/core/lib/browser';
import { SutideViewService } from './view-switcher/sutide-view-service.js';
import { SutideViewContribution } from './view-switcher/sutide-view-contribution.js';
import { FolderMapModel } from './new-view/folder-map-model.js';
import { FolderMapView } from './new-view/folder-map-view.js';
import { FileLeaf } from './new-view/file-leaf.js';
import { MarkersStore } from './new-view/markers-store.js';
import { NotesStore } from './new-view/notes-store.js';
import { CssClassDefs } from './new-view/css-class-defs.js';
import { PathFollow } from './new-view/path-follow.js';
import { SutideKeyRouter } from './new-view/sutide-key-router.js';
import { PreferenceContribution } from '@theia/core/lib/common/preferences';
import { sutidePreferenceSchema } from './sutide-preferences.js';
import { RemoteConnectionProvider, ServiceConnectionProvider } from '@theia/core/lib/browser';
import { SUTIDE_AI_PATH, SutideAiServer } from '../common/sutide-ai-protocol.js';
import { SUTIDE_TREE_PATH, SutideTreeServer } from '../common/sutide-tree-protocol.js';
import { SUTIDE_GIT_PATH, SutideGitServer } from '../common/sutide-git-protocol.js';
import { GitState } from './new-view/git-state.js';
import { Sidebar } from './new-view/sidebar.js';
import { StatusStrip } from './new-view/status-strip.js';
import { SutideAi, SutideAiClientImpl } from './new-view/sutide-ai.js';
import { SUTIDE_CHAT_PATH, SutideChatServer } from '../common/sutide-chat-protocol.js';
import { ChatDrawer, SutideChatClientImpl } from './new-view/chat-drawer.js';
import { SUTIDE_NODE_AI_PATH, SutideNodeAiServer } from '../common/sutide-node-ai-protocol.js';
import { NodeJobs, SutideNodeAiClientImpl } from './new-view/node-jobs.js';
import { NodeAiBox } from './new-view/node-ai-box.js';
import '../../src/browser/style/index.css';

@injectable()
export class SutideThemeContribution implements FrontendApplicationContribution {

    @inject(MonacoThemingService)
    protected readonly themingService: MonacoThemingService;

    initialize(): void {
        document.body.classList.add('sutide');
        this.registerTheme();
    }

    /**
     * Register again once the layout is up: Monaco restores previously cached themes from
     * IndexedDB asynchronously, which could otherwise overwrite a freshly changed theme.
     */
    onDidInitializeLayout(): void {
        this.registerTheme();
    }

    protected registerTheme(): void {
        const includes = {
            './light_plus.json': lightPlus,
            './light_vs.json': lightVs,
            './dark_plus.json': darkPlus,
            './dark_vs.json': darkVs
        };
        this.themingService.registerParsedTheme({
            id: SUTIDE_DARK_THEME_ID,
            label: 'SutIDE Dark',
            uiTheme: 'vs-dark',
            json: sutideDarkThemeJson,
            includes
        });
        this.themingService.registerParsedTheme({
            id: SUTIDE_LIGHT_THEME_ID,
            label: 'SutIDE Light',
            uiTheme: 'vs',
            json: sutideLightThemeJson,
            includes
        });
    }
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(SutideThemeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(SutideThemeContribution);

    bind(SutideViewService).toSelf().inSingletonScope();
    /* quitting with unsaved files asks once: SutIDE's question covers Classic tabs too */
    rebind(CommonFrontendContribution).to(SutideCommonFrontendContribution).inSingletonScope();
    /* ⌘P in the New view opens the file in its own views */
    rebind(QuickFileOpenService).to(SutideQuickFileOpen).inSingletonScope();
    bind(SutideViewContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(SutideViewContribution);
    bind(CommandContribution).toService(SutideViewContribution);
    bind(KeybindingContribution).toService(SutideViewContribution);

    bind(FolderMapModel).toSelf().inSingletonScope();
    bind(FolderMapView).toSelf().inSingletonScope();
    bind(FileLeaf).toSelf().inSingletonScope();
    bind(PathFollow).toSelf().inSingletonScope();
    bind(CssClassDefs).toSelf().inSingletonScope();
    bind(NotesStore).toSelf().inSingletonScope();
    bind(MarkersStore).toSelf().inSingletonScope();
    bind(SutideKeyRouter).toSelf().inSingletonScope();
    bind(SutideAiClientImpl).toSelf().inSingletonScope();
    bind(SutideAiServer).toDynamicValue(ctx => ctx.container.get<ServiceConnectionProvider>(RemoteConnectionProvider)
        .createProxy<SutideAiServer>(SUTIDE_AI_PATH, ctx.container.get(SutideAiClientImpl))).inSingletonScope();
    bind(SutideAi).toSelf().inSingletonScope();
    bind(SutideTreeServer).toDynamicValue(ctx => ctx.container.get<ServiceConnectionProvider>(RemoteConnectionProvider)
        .createProxy<SutideTreeServer>(SUTIDE_TREE_PATH)).inSingletonScope();
    bind(SutideGitServer).toDynamicValue(ctx => ctx.container.get<ServiceConnectionProvider>(RemoteConnectionProvider)
        .createProxy<SutideGitServer>(SUTIDE_GIT_PATH)).inSingletonScope();
    bind(GitState).toSelf().inSingletonScope();
    bind(Sidebar).toSelf().inSingletonScope();
    bind(StatusStrip).toSelf().inSingletonScope();
    bind(SutideChatClientImpl).toSelf().inSingletonScope();
    bind(SutideChatServer).toDynamicValue(ctx => ctx.container.get<ServiceConnectionProvider>(RemoteConnectionProvider)
        .createProxy<SutideChatServer>(SUTIDE_CHAT_PATH, ctx.container.get(SutideChatClientImpl))).inSingletonScope();
    bind(ChatDrawer).toSelf().inSingletonScope();
    bind(SutideNodeAiClientImpl).toSelf().inSingletonScope();
    bind(SutideNodeAiServer).toDynamicValue(ctx => ctx.container.get<ServiceConnectionProvider>(RemoteConnectionProvider)
        .createProxy<SutideNodeAiServer>(SUTIDE_NODE_AI_PATH, ctx.container.get(SutideNodeAiClientImpl))).inSingletonScope();
    bind(NodeJobs).toSelf().inSingletonScope();
    bind(NodeAiBox).toSelf().inSingletonScope();
    bind(PreferenceContribution).toConstantValue({ schema: sutidePreferenceSchema });
});
