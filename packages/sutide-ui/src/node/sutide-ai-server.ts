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
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process';
import { existsSync } from 'fs';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import Anthropic from '@anthropic-ai/sdk';
import type { PermissionResult, Query } from '@anthropic-ai/claude-agent-sdk';
import { Inbox, userMessage as sdkUserMessage } from './sdk-inbox.js';
import { AiMode, CodeRequest, MarkerNameRequest, SutideAiClient, SutideAiServer } from '../common/sutide-ai-protocol.js';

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
To delete the target lines, reply with nothing at all (no comment in their place).
The instruction may span several lines. Treat each line as one step, like pseudocode, and carry the steps out in order.
If an earlier answer about these lines is given, use it.`;

const SYSTEM_ASK = `You answer questions about code inside a code editor.
The user marks some lines of a file (the target) and asks about them. The rest of the file is context, such as the function around the target.
Answer the question directly and briefly: a few sentences, or a short list. No preamble, no closing offer.
Use Markdown: **bold**, \`inline code\`, and fenced code blocks with a language tag when code helps. Do not repeat the whole target back.`;

const SYSTEM_NAME = `You name markers in a code map. A marker is a colored label that groups folders and files that belong to one topic, such as a feature, a layer or a piece of work.
You get the path of the folder or file the new marker goes on. Reply with only the marker's name: one to three words, sentence case, no quotes, no punctuation at the end.
Name the topic the node is about, not the node itself (for src/payments/stripe-client.ts: Payments). Do not repeat a name that is already taken.`;

function systemFor(mode: AiMode | undefined): string {
    return mode === 'ask' ? SYSTEM_ASK : mode === 'name' ? SYSTEM_NAME : SYSTEM;
}

function nameMessage(req: MarkerNameRequest): string {
    return [
        `${req.dir ? 'Folder' : 'File'}: ${req.path || '(the project root)'}`,
        ...(req.children.length ? [`Inside: ${req.children.join(', ')}`] : []),
        ...(req.taken.length ? [`Names taken: ${req.taken.join(', ')}`] : [])
    ].join('\n');
}

/** One line, at most 40 characters, without quotes or a closing period. */
function cleanName(text: string): string | undefined {
    const n = text.trim().split('\n')[0].replace(/^["'`*]+|["'`*.]+$/g, '').trim().slice(0, 40);
    return n || undefined;
}

/**
 * Runs the Claude Code that is installed and signed in on this Mac, so requests
 * use the person's Claude plan instead of API credits. Claude Code gets no
 * tools, no MCP servers, no settings, hooks or slash commands, and an empty
 * working folder: it only answers with text. API keys are removed from its
 * environment so the plan login is used. Nothing reads the login itself.
 */
class ClaudeCode {
    protected bin: string | undefined;
    protected spare: { key: string; proc: ChildProcessWithoutNullStreams; timer: NodeJS.Timeout } | undefined;

    async find(): Promise<string | undefined> {
        if (this.bin) {
            return this.bin;
        }
        const home = os.homedir();
        const known = ['/opt/homebrew/bin/claude', '/usr/local/bin/claude', path.join(home, '.local/bin/claude'), path.join(home, '.claude/local/claude')];
        this.bin = known.find(p => existsSync(p));
        if (!this.bin) {
            /* apps opened from the Dock don't get the shell's PATH */
            const r = await run(process.env.SHELL || '/bin/zsh', ['-lc', 'command -v claude']);
            this.bin = r.code === 0 ? r.out.trim().split('\n').pop() || undefined : undefined;
        }
        return this.bin;
    }

    protected async start(model: string, effort: string, mode: AiMode): Promise<ChildProcessWithoutNullStreams> {
        const bin = await this.find();
        if (!bin) {
            throw new Error('Claude Code was not found on this Mac. Install it, sign in with claude, then try again.');
        }
        const cwd = path.join(os.tmpdir(), 'sutide-claude-code');
        await fs.mkdir(cwd, { recursive: true });
        const env = { ...process.env };
        for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']) {
            delete env[k];
        }
        return spawn(bin, [
            '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
            '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
            '--system-prompt', systemFor(mode), '--model', model, '--effort', effort
        ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    }

    /** Starts a process ahead of time; it waits for its one request. */
    async warm(model: string, effort: string, mode: AiMode): Promise<void> {
        const key = `${model}|${effort}|${mode}`;
        if (this.spare?.key === key && this.spare.proc.exitCode === null) {
            return;
        }
        this.drop();
        const proc = await this.start(model, effort, mode);
        proc.on('error', () => { /* reported when used */ });
        const timer = setTimeout(() => this.drop(), 5 * 60 * 1000);
        this.spare = { key, proc, timer };
    }

    protected take(model: string, effort: string, mode: AiMode): ChildProcessWithoutNullStreams | undefined {
        const s = this.spare;
        if (s && s.key === `${model}|${effort}|${mode}` && s.proc.exitCode === null) {
            clearTimeout(s.timer);
            this.spare = undefined;
            return s.proc;
        }
        return undefined;
    }

    drop(): void {
        if (this.spare) {
            clearTimeout(this.spare.timer);
            this.spare.proc.kill();
            this.spare = undefined;
        }
    }

    /** One request; returns a function that stops it. */
    async ask(model: string, effort: string, mode: AiMode, prompt: string, onText: (t: string) => void, onEnd: (error?: string) => void): Promise<() => void> {
        const proc = this.take(model, effort, mode) ?? await this.start(model, effort, mode);
        let ended = false;
        let stderr = '';
        let buf = '';
        const end = (error?: string) => {
            if (!ended) {
                ended = true;
                proc.stdin.end();
                onEnd(error);
            }
        };
        proc.on('error', e => end(`Could not start Claude Code: ${e.message}`));
        proc.on('close', () => end(friendly(stderr) || 'Claude Code stopped without an answer'));
        proc.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
        proc.stdout.on('data', d => {
            buf += d;
            let i: number;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let e: { type?: string; subtype?: string; is_error?: boolean; result?: string; apiKeySource?: string; event?: { type?: string; delta?: { type?: string; text?: string } } };
                try {
                    e = JSON.parse(line);
                } catch {
                    continue;
                }
                if (e.type === 'system' && e.subtype === 'init') {
                    console.info(`[sutide-ai] Claude Code started (credentials: ${e.apiKeySource === 'none' ? 'Claude plan login' : e.apiKeySource})`);
                } else if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta' && e.event.delta.text) {
                    onText(e.event.delta.text);
                } else if (e.type === 'result') {
                    end(e.is_error || e.subtype !== 'success' ? friendly(String(e.result ?? e.subtype)) : undefined);
                }
            }
        });
        proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');
        return () => {
            ended = true;
            proc.kill();
        };
    }
}

export function friendly(msg: string): string {
    const m = msg.trim();
    if (/not logged in|please run \/login|invalid api key|oauth/i.test(m)) {
        return 'Claude Code is not signed in. Run claude in a terminal and sign in with your Claude account.';
    }
    if (/usage limit|rate limit|limit reached/i.test(m)) {
        return 'Your Claude plan limit is reached for now. Try again later.';
    }
    return m.split('\n').filter(l => !/^\[claude-code:/.test(l)).join(' ').slice(0, 300);
}

export const claudeCode = new ClaudeCode();

let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;

const LOOK = `
You may read other files of this project (Read, Grep, Glob) when the answer depends on them, such as a function defined elsewhere. Keep it short: look only where you need to. You cannot change files or run commands.`;

interface Spare { key: string; q: Query; inbox: Inbox; timer: NodeJS.Timeout; stderr: { s: string } }

/**
 * ⌘I in the file (Code and Ask) on the Agent SDK, the engine the chats use: the signed-in Claude Code
 * on this Mac, with read-only tools in the project folder (reads outside it are refused). Nothing from
 * the user's own Claude Code setup is loaded. A spare query is started ahead of time and waits for its
 * one request, so the answer starts sooner.
 */
class SdkEngine {
    protected spare: Spare | undefined;

    protected async start(model: string, effort: string, mode: AiMode, cwd: string | undefined): Promise<Spare> {
        const bin = await claudeCode.find();
        if (!bin) {
            throw new Error('Claude Code was not found on this Mac. Install it, sign in with claude, then try again.');
        }
        const { query } = await (sdk ??= import('@anthropic-ai/claude-agent-sdk'));
        const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
        for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']) {
            delete env[k];
        }
        const root = cwd && existsSync(cwd) ? path.resolve(cwd) : undefined;
        const dir = root ?? path.join(os.tmpdir(), 'sutide-claude-code');
        await fs.mkdir(dir, { recursive: true });
        const inbox = new Inbox();
        const stderr = { s: '' };
        const inside = (input: Record<string, unknown>) => {
            const p = input.file_path ?? input.path;
            if (typeof p !== 'string' || !p) {
                return true;
            }
            const abs = path.resolve(dir, p);
            return abs === dir || abs.startsWith(dir + path.sep);
        };
        const q = query({
            prompt: inbox,
            options: {
                pathToClaudeCodeExecutable: bin,
                cwd: dir, env, model, effort: effort as 'low' | 'high',
                tools: root ? ['Read', 'Grep', 'Glob'] : [],
                /* every read comes to canUseTool, so it stays in the project */
                settings: { permissions: { ask: ['Read', 'Grep', 'Glob'] } }, settingsDelivery: 'argv',
                settingSources: [], strictMcpConfig: true, extraArgs: { 'disable-slash-commands': null, 'no-session-persistence': null },
                systemPrompt: { type: 'preset', preset: 'claude_code', append: systemFor(mode) + (root ? LOOK : '') },
                includePartialMessages: true,
                canUseTool: async (name, input): Promise<PermissionResult> => (name === 'Read' || name === 'Grep' || name === 'Glob') && inside(input as Record<string, unknown>)
                    ? { behavior: 'allow', updatedInput: input as Record<string, unknown> }
                    : { behavior: 'deny', message: 'Only files in this project can be read here.' },
                stderr: d => { stderr.s = (stderr.s + d).slice(-2000); }
            }
        });
        const timer = setTimeout(() => this.drop(), 5 * 60 * 1000);
        return { key: `${model}|${effort}|${mode}|${root ?? ''}`, q, inbox, timer, stderr };
    }

    async warm(model: string, effort: string, mode: AiMode, cwd: string | undefined): Promise<void> {
        const key = `${model}|${effort}|${mode}|${cwd && existsSync(cwd) ? path.resolve(cwd) : ''}`;
        if (this.spare?.key === key) {
            return;
        }
        this.drop();
        this.spare = await this.start(model, effort, mode, cwd);
    }

    drop(): void {
        const s = this.spare;
        if (s) {
            this.spare = undefined;
            clearTimeout(s.timer);
            s.inbox.end();
            s.q.interrupt().catch(() => undefined);
        }
    }

    /** One request; returns a function that stops it. */
    async ask(model: string, effort: string, mode: AiMode, cwd: string | undefined, prompt: string, onText: (t: string) => void, onEnd: (error?: string) => void): Promise<() => void> {
        const key = `${model}|${effort}|${mode}|${cwd && existsSync(cwd) ? path.resolve(cwd) : ''}`;
        let run: Spare;
        if (this.spare?.key === key) {
            run = this.spare;
            this.spare = undefined;
            clearTimeout(run.timer);
        } else {
            run = await this.start(model, effort, mode, cwd);
            clearTimeout(run.timer);
        }
        let ended = false;
        const end = (error?: string) => {
            if (!ended) {
                ended = true;
                run.inbox.end();
                onEnd(error);
            }
        };
        run.inbox.push(sdkUserMessage(prompt));
        void (async () => {
            let said = false;
            try {
                for await (const e of run.q) {
                    if (ended) {
                        break;
                    }
                    if (e.type === 'stream_event') {
                        const ev = e.event;
                        if (ev.type === 'content_block_start' && ev.content_block.type === 'tool_use' && said && mode === 'code') {
                            /* it looked around first: what it said before that is not the code */
                            onText('\u0000reset');
                            said = false;
                        } else if (ev.type === 'content_block_start' && ev.content_block.type === 'text' && said && mode === 'ask') {
                            onText('\n\n');
                        } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta' && ev.delta.text) {
                            said = true;
                            onText(ev.delta.text);
                        }
                    } else if (e.type === 'result') {
                        end(e.subtype === 'success' ? (e.is_error ? friendly(e.result) : undefined) : friendly(e.errors?.join(' ') || e.subtype));
                    }
                }
                end(friendly(run.stderr.s) || 'Claude Code stopped without an answer');
            } catch (err) {
                end(friendly(run.stderr.s) || friendly((err as Error).message) || 'Claude Code stopped without an answer');
            }
        })();
        return () => {
            ended = true;
            run.inbox.end();
            run.q.interrupt().catch(() => undefined);
        };
    }
}

const sdkEngine = new SdkEngine();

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
        claudeCode.drop();
        sdkEngine.drop();
    }

    async warm(provider: string, model: string, effort: string, mode: AiMode = 'code', cwd?: string): Promise<void> {
        if (provider === 'claude-code') {
            if (mode === 'name') {
                await claudeCode.warm(model, effort, mode).catch(() => { /* reported on generate */ });
            } else {
                await sdkEngine.warm(model, effort, mode, cwd).catch(() => { /* reported on generate */ });
            }
        }
    }

    async suggestMarkerName(req: MarkerNameRequest): Promise<string | undefined> {
        const timeout = new Promise<undefined>(r => setTimeout(() => r(undefined), 20000));
        const ask = async (): Promise<string | undefined> => {
            if (req.provider === 'fake') {
                await new Promise(r => setTimeout(r, 600));
                const last = (req.path.split('/').pop() || 'project').replace(/^\./, '').replace(/\.[a-z0-9]+$/i, '').replace(/[-_.]+/g, ' ').trim() || 'project';
                return cleanName(`${last[0].toUpperCase()}${last.slice(1)} work`);
            }
            if (req.provider === 'claude-code') {
                let text = '';
                return new Promise<string | undefined>(resolve => {
                    claudeCode.ask(req.model, 'low', 'name', nameMessage(req), t => text += t, error => resolve(error ? undefined : cleanName(text)))
                        .catch(() => resolve(undefined));
                });
            }
            const apiKey = await keyStore.get();
            if (!apiKey) {
                return undefined;
            }
            const msg = await new Anthropic({ apiKey }).messages.create({
                model: req.model,
                max_tokens: 2000,
                output_config: { effort: 'low' },
                system: SYSTEM_NAME,
                messages: [{ role: 'user', content: nameMessage(req) }]
            } as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming);
            if (msg.stop_reason === 'refusal') {
                return undefined;
            }
            return cleanName(msg.content.map(b => b.type === 'text' ? b.text : '').join(''));
        };
        try {
            return await Promise.race([ask(), timeout]);
        } catch {
            return undefined;
        }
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
        const run = req.provider === 'fake' ? this.fake(req) : req.provider === 'claude-code' ? this.viaClaudeCode(req) : this.claude(req);
        run.catch(err => this.done(req.id, String(err?.message ?? err)));
    }

    protected done(id: string, error?: string): void {
        if (this.running.delete(id)) {
            this.client?.onDone(id, error);
        }
    }

    protected async viaClaudeCode(req: CodeRequest): Promise<void> {
        this.running.set(req.id, () => { });
        const stop = await sdkEngine.ask(req.model, req.effort, req.mode ?? 'code', req.cwd, userMessage(req),
            text => this.running.has(req.id) && this.client?.onChunk(req.id, text),
            error => this.done(req.id, error));
        if (this.running.has(req.id)) {
            this.running.set(req.id, stop);
        } else {
            stop();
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
        const user = userMessage(req);
        const params = {
            model: req.model,
            max_tokens: 32000,
            thinking: { type: 'adaptive' },
            output_config: { effort: req.effort },
            system: systemFor(req.mode),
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
        /* "slow" in the prompt: a slow stream, to watch the parallel work */
        const pace = /slow/i.test(req.prompt) ? 250 : 1;
        if (req.mode === 'ask') {
            if (/fail/i.test(req.prompt)) {
                await new Promise(r => setTimeout(r, 300));
                this.done(req.id, 'Fake provider: request failed on purpose');
                return;
            }
            const first = req.target.split('\n')[0].trim() || '(an empty line)';
            /* "long" in the prompt: an answer taller than the view */
            const long = /long/i.test(req.prompt) ? '\n\n' + Array.from({ length: 24 }, (_, i) => `**Part ${i + 1}.** This paragraph is here so the answer is longer than the view, to test reading it from the start.`).join('\n\n') : '';
            const md = `**Fake answer** to: ${req.prompt.trim()}\n\nThe target starts with \`${first}\`. It runs once per call.\n\n- one point\n- another point\n\n\`\`\`${req.language}\nconst answer = 42;\nconsole.log(answer);\n\`\`\`\n\nThat is all.${long}`;
            for (let i = 0; i < md.length; i += 8) {
                await new Promise(r => setTimeout(r, pace > 1 ? 250 : 30));
                if (stopped) {
                    return;
                }
                this.client?.onChunk(req.id, md.slice(i, i + 8));
            }
            this.done(req.id);
            return;
        }
        const indent = (req.target.match(/^[ \t]*/)?.[0]) ?? '';
        const steps = req.prompt.split('\n').map(s => s.trim()).filter(Boolean);
        if (steps.some(s => /fail/i.test(s))) {
            await new Promise(r => setTimeout(r, 300));
            this.done(req.id, 'Fake provider: request failed on purpose');
            return;
        }
        if (steps.some(s => /^delete\b/i.test(s))) {
            /* the AI removes the target: an empty answer */
            await new Promise(r => setTimeout(r, pace > 1 ? 1500 : 200));
            this.done(req.id);
            return;
        }
        const lines = [
            ...steps.map(s => `${indent}// ${s}`),
            ...(req.kind === 'write' ? [`${indent}const answer = 42;`] : req.target.replace(/\n$/, '').split('\n').map(l => `${l} // changed`))
        ];
        const text = lines.join('\n');
        for (let i = 0; i < text.length; i += 6) {
            await new Promise(r => setTimeout(r, pace > 1 ? 250 : 25));
            if (stopped) {
                return;
            }
            this.client?.onChunk(req.id, text.slice(i, i + 6));
        }
        this.done(req.id);
    }
}

function userMessage(req: CodeRequest): string {
    return [
        `File: ${req.path} (${req.language})`,
        `<before>\n${req.before}</before>`,
        `<target>\n${req.target}</target>`,
        `<after>\n${req.after}</after>`,
        ...(req.mode !== 'ask' && req.answer ? [`<earlier_answer>\n${req.answer}\n</earlier_answer>`] : []),
        req.mode === 'ask' ? `Question:\n${req.prompt}` : `Instruction:\n${req.prompt}`
    ].join('\n\n');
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
