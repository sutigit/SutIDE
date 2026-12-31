// *****************************************************************************
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ConnectionHandler, RpcConnectionHandler } from '@theia/core';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { ContainerModule } from '@theia/core/shared/inversify';
import { SUTIDE_AI_PATH, SutideAiClient } from '../common/sutide-ai-protocol.js';
import { SutideAiServerImpl } from './sutide-ai-server.js';
import { SUTIDE_CHAT_PATH, SutideChatClient } from '../common/sutide-chat-protocol.js';
import { SutideChatServerImpl } from './sutide-chat-server.js';
import { SUTIDE_NODE_AI_PATH, SutideNodeAiClient } from '../common/sutide-node-ai-protocol.js';
import { SutideNodeAiServerImpl } from './sutide-node-ai-server.js';
import { SUTIDE_TREE_PATH } from '../common/sutide-tree-protocol.js';
import { SutideTreeServerImpl } from './sutide-tree-server.js';
import { SUTIDE_GIT_PATH } from '../common/sutide-git-protocol.js';
import { SutideGitServerImpl } from './sutide-git-server.js';

/* one server per window, so streams go back to the window that asked */
const aiConnectionModule = ConnectionContainerModule.create(({ bind }) => {
    bind(SutideAiServerImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<SutideAiClient>(SUTIDE_AI_PATH, client => {
            const server = ctx.container.get(SutideAiServerImpl);
            server.setClient(client);
            client.onDidCloseConnection(() => server.dispose());
            return server;
        })
    ).inSingletonScope();
    bind(SutideChatServerImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<SutideChatClient>(SUTIDE_CHAT_PATH, client => {
            const server = ctx.container.get(SutideChatServerImpl);
            server.setClient(client);
            client.onDidCloseConnection(() => server.dispose());
            return server;
        })
    ).inSingletonScope();
    bind(SutideNodeAiServerImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<SutideNodeAiClient>(SUTIDE_NODE_AI_PATH, client => {
            const server = ctx.container.get(SutideNodeAiServerImpl);
            server.setClient(client);
            client.onDidCloseConnection(() => server.dispose());
            return server;
        })
    ).inSingletonScope();
});

export default new ContainerModule(bind => {
    bind(ConnectionContainerModule).toConstantValue(aiConnectionModule);
    bind(SutideTreeServerImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(SUTIDE_TREE_PATH, () => ctx.container.get(SutideTreeServerImpl))
    ).inSingletonScope();
    bind(SutideGitServerImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(SUTIDE_GIT_PATH, () => ctx.container.get(SutideGitServerImpl))
    ).inSingletonScope();
});
