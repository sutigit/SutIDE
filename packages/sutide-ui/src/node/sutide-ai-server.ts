// *****************************************************************************
// Backend for ⌘I Code mode: keeps the Claude API key on this computer and
// streams code from the model (or from a fake provider, for tests).
//
// The key lives in the macOS login keychain, written and read by Apple's own
// `security` tool, so the app never asks for keychain access. On other systems
// it is a file only the user can read. It never goes back to the frontend.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { execFile, spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import Anthropic from '@anthropic-ai/sdk';
import { CodeRequest, SutideAiClient, SutideAiServer } from '../common/sutide-ai-protocol.js';

const SERVICE = 'SutIDE Claude API key';
const ACCOUNT = os.userInfo().username;
const KEY_FILE = path.join(os.homedir(), '.theia', 'sutide-claude-key');
const KEY_SHAPE = /^[A-Za-z0-9_-]{20,300}$/;

function run(cmd: string, args: string[], input?: string): Promise<{ code: number; out: string }> {
    return new Promise(resolve => {
        if (input === undefined) {
            execFile(cmd, args, (err, stdout) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout) }));
            return;
        }
        const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
        child.on('error', () => resolve({ code: 1, out: '' }));
        child.on('close', code => resolve({ code: code ?? 1, out: '' }));
        child.stdin.end(input);
    });
}

/** Stores the key where only this user can read it. */
class KeyStore {
    protected cached: string | undefined | null = null;

    async get(): Promise<string | undefined> {
        if (this.cached !== null) {
            return this.cached;
        }
        let key: string | undefined;
        if (process.platform === 'darwin') {
            const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']);
            key = r.code === 0 ? r.out.trim() || undefined : undefined;
        } else {
            key = (await fs.readFile(KEY_FILE, 'utf8').catch(() => '')).trim() || undefined;
        }
        this.cached = key;
        return key;
    }

    async set(key: string): Promise<void> {
        if (process.platform === 'darwin') {
            /* through stdin, so the key never shows in the process list */
            const r = await run('security', ['-i'], `add-generic-password -U -s "${SERVICE}" -a "${ACCOUNT}" -l "${SERVICE}" -w "${key}"\n`);
            if (r.code !== 0) {
                throw new Error('Could not save the key in the keychain');
            }
        } else {
            await fs.mkdir(path.dirname(KEY_FILE), { recursive: true });
            await fs.writeFile(KEY_FILE, key + '\n', { mode: 0o600 });
        }
        this.cached = key;
    }

    async clear(): Promise<void> {
        if (process.platform === 'darwin') {
            await run('security', ['delete-generic-password', '-s', SERVICE, '-a', ACCOUNT]);
        } else {
            await fs.rm(KEY_FILE, { force: true });
        }
        this.cached = undefined;
    }
}

const keyStore = new KeyStore();

const SYSTEM = `You write and change code inside a code editor.
The user marks some lines of a file (the target) and says what to do with them.
Reply with only the code that replaces the target lines: no explanations, no Markdown, no code fences.
Match the file's language, style and indentation, and keep the surrounding code working.
If the target is an empty line, write new code that belongs at that spot.
The instruction may span several lines. Treat each line as one step, like pseudocode, and carry the steps out in order.`;

@injectable()
export class SutideAiServerImpl implements SutideAiServer {

    protected client: SutideAiClient | undefined;
    protected readonly running = new Map<string, () => void>();

    setClient(client: SutideAiClient | undefined): void {
        this.client = client;
    }

    dispose(): void {
        this.running.forEach(stop => stop());
        this.running.clear();
    }

    async hasKey(): Promise<boolean> {
        return !!(await keyStore.get());
    }

    async setKey(key: string): Promise<void> {
        const k = key.trim();
        if (!KEY_SHAPE.test(k)) {
            throw new Error('That does not look like an API key');
        }
        await keyStore.set(k);
    }

    async clearKey(): Promise<void> {
        await keyStore.clear();
    }

    async cancel(id: string): Promise<void> {
        this.running.get(id)?.();
        this.running.delete(id);
    }

    async generate(req: CodeRequest): Promise<void> {
        const run = req.provider === 'fake' ? this.fake(req) : this.claude(req);
        run.catch(err => this.done(req.id, String(err?.message ?? err)));
    }

    protected done(id: string, error?: string): void {
        if (this.running.delete(id)) {
            this.client?.onDone(id, error);
        }
    }

    protected async claude(req: CodeRequest): Promise<void> {
        const apiKey = await keyStore.get();
        if (!apiKey) {
            this.running.set(req.id, () => { });
            this.done(req.id, 'NO_KEY');
            return;
        }
        const anthropic = new Anthropic({ apiKey });
        const user = [
            `File: ${req.path} (${req.language})`,
            `<before>\n${req.before}</before>`,
            `<target>\n${req.target}</target>`,
            `<after>\n${req.after}</after>`,
            `Instruction:\n${req.prompt}`
        ].join('\n\n');
        const params = {
            model: req.model,
            max_tokens: 32000,
            thinking: { type: 'adaptive' },
            output_config: { effort: req.effort },
            system: SYSTEM,
            messages: [{ role: 'user', content: user }],
            /* if the model declines, the API retries on a fallback model by itself */
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default'
        };
        const stream = anthropic.beta.messages.stream(params as unknown as Anthropic.Beta.Messages.MessageCreateParamsStreaming);
        this.running.set(req.id, () => stream.abort());
        try {
            for await (const event of stream) {
                if (!this.running.has(req.id)) {
                    return;
                }
                if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                    this.client?.onChunk(req.id, event.delta.text);
                }
            }
            const final = await stream.finalMessage();
            const reason = final.stop_reason as string;
            this.done(req.id, reason === 'refusal' ? 'The model declined this request' : reason === 'max_tokens' ? 'The answer was cut off (too long)' : undefined);
        } catch (err) {
            if (!this.running.has(req.id)) {
                return;
            }
            this.done(req.id, describe(err));
        }
    }

    /** Canned, deterministic answers that stream like the real thing. */
    protected async fake(req: CodeRequest): Promise<void> {
        let stopped = false;
        this.running.set(req.id, () => { stopped = true; });
        const indent = (req.target.match(/^[ \t]*/)?.[0]) ?? '';
        const steps = req.prompt.split('\n').map(s => s.trim()).filter(Boolean);
        if (steps.some(s => /fail/i.test(s))) {
            await new Promise(r => setTimeout(r, 300));
            this.done(req.id, 'Fake provider: request failed on purpose');
            return;
        }
        const lines = [
            ...steps.map(s => `${indent}// ${s}`),
            ...(req.kind === 'write' ? [`${indent}const answer = 42;`] : req.target.replace(/\n$/, '').split('\n').map(l => `${l} // changed`))
        ];
        const text = lines.join('\n');
        for (let i = 0; i < text.length; i += 6) {
            await new Promise(r => setTimeout(r, 25));
            if (stopped) {
                return;
            }
            this.client?.onChunk(req.id, text.slice(i, i + 6));
        }
        this.done(req.id);
    }
}

function describe(err: unknown): string {
    if (err instanceof Anthropic.AuthenticationError) {
        return 'The Claude API key was not accepted';
    }
    if (err instanceof Anthropic.PermissionDeniedError) {
        return 'This API key may not use that model';
    }
    if (err instanceof Anthropic.NotFoundError) {
        return 'Model not found; check sutide.ai.model';
    }
    if (err instanceof Anthropic.RateLimitError) {
        return 'Rate limited by the API; try again in a moment';
    }
    if (err instanceof Anthropic.APIConnectionError) {
        return 'Could not reach the Claude API';
    }
    if (err instanceof Anthropic.APIError) {
        const body = (err as { error?: { error?: { message?: string } } }).error;
        return body?.error?.message ?? `Claude API error ${err.status ?? ''}`.trim();
    }
    return String((err as Error)?.message ?? err);
}
