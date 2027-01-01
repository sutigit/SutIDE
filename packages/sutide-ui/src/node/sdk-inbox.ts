// *****************************************************************************
// A queue the Agent SDK reads user messages from: a query started ahead of time
// waits on it until the first message comes.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/** A queue the SDK reads the user's messages from, for as long as the chat lives. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
    protected items: SDKUserMessage[] = [];
    protected wake: (() => void) | undefined;
    protected ended = false;
    push(m: SDKUserMessage): void {
        this.items.push(m);
        this.wake?.();
    }
    end(): void {
        this.ended = true;
        this.wake?.();
    }
    async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
        while (!this.ended) {
            const m = this.items.shift();
            if (m) {
                yield m;
            } else {
                await new Promise<void>(r => this.wake = r);
                this.wake = undefined;
            }
        }
    }
}


/** A user message for the SDK. */
export function userMessage(text: string): SDKUserMessage {
    return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' } as SDKUserMessage;
}
