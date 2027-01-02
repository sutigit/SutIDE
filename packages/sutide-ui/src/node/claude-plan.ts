// *****************************************************************************
// What every AI server here shares to run on the Claude plan signed in on this
// Mac: the Agent SDK, and an environment without API keys.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;

/** The Agent SDK, loaded on first use: it is an ES module, and many sessions never ask the AI anything. */
export function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
    return sdk ??= import('@anthropic-ai/claude-agent-sdk');
}

/** Keys and addresses that would take a request off the plan, and what a Claude Code or an Electron around us leaves behind. */
const DROPPED = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE'];

/** The environment for Claude Code: ours without those, so the plan login is used. */
export function planEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env = { ...process.env, ...extra };
    for (const k of DROPPED) {
        delete env[k];
    }
    return env;
}
