// *****************************************************************************
// Backend for the AI chat (⌘L).
//
// Each chat runs the Claude Code signed in on this computer (the Claude plan,
// no API key), in the project folder, with read-only tools: Read, Grep, Glob
// and Bash. Bash only runs commands that read (git log, ls, grep, …); inside the
// project they run without asking, and ones that reach outside it ask the user
// first. Anything else is refused here before it runs. Nothing in the project is written: no settings, hooks or sessions
// go into it (Claude Code keeps its sessions in ~/.claude, so a chat can go on
// after a restart).
//
// It also reads the focused item's details for a fresh chat: size and dates
// from disk, the subtree's files and languages, and the history from git.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import type { PermissionResult, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ChatEvent, ChatSend, PlanItem, GitDetails, StatDetails, SutideChatClient, SutideChatServer, TallyDetails } from '../common/sutide-chat-protocol.js';
import { claudeCode, friendly } from './sutide-ai-server.js';

const SYSTEM = `You are the AI chat inside SutIDE, a code editor. The user browses their project in SutIDE and asks you about it.
You explain and inspect code: what it does, how parts connect, where things happen, what changed and why.
You never change anything. Do not write, edit, create, move or delete files, and do not run commands that change anything. If the user asks for a change, explain what you would change and where, and say they can make it in the editor.
When a question needs several steps of looking around, first make a short plan with your task tools (three to five steps) and mark each step as you go; skip the plan for simple questions.
Read the code before you answer, and name files as paths relative to the project folder. Keep answers short and concrete; use Markdown, with code in fenced blocks.
Each message may start with a line like "[I am at: folder src/app]": that is what the user has focused in SutIDE, so "this" usually means it.`;

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

/** Commands that only read, and how each one may be called. */
const READERS: Record<string, (args: string[]) => boolean> = {
    git: a => {
        const sub = a.find(x => !x.startsWith('-'));
        if (a.some(x => /^--output(=|$)|^--exec|^-c$|^--upload-pack|^--receive-pack/.test(x))) {
            return false;
        }
        if (sub === 'branch' || sub === 'tag' || sub === 'remote' || sub === 'stash') {
            /* only the listing forms */
            return a.slice(a.indexOf(sub) + 1).every(x => x.startsWith('-') && !/^-(d|D|m|M|c|C|f)$|^--(delete|move|copy|force|set-upstream|unset-upstream|edit-description|create-reflog)/.test(x))
                || (sub === 'stash' && a[a.indexOf(sub) + 1] === 'list') || (sub === 'remote' && a[a.indexOf(sub) + 1] === '-v');
        }
        return ['log', 'show', 'diff', 'blame', 'status', 'ls-files', 'ls-tree', 'grep', 'rev-parse', 'shortlog', 'describe', 'cat-file', 'rev-list', 'reflog', 'annotate', 'whatchanged', 'name-rev', 'merge-base', 'count-objects', 'for-each-ref', 'show-ref', 'check-ignore', 'version', 'help']
            .includes(sub ?? '') && !(sub === 'reflog' && a.some(x => /^(expire|delete)$/.test(x)));
    },
    find: a => !a.some(x => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(x)),
    rg: a => !a.some(x => /^--pre(=|$)/.test(x)),
    ls: () => true, cat: () => true, head: () => true, tail: a => !a.some(x => /^-f|^--follow/.test(x)), wc: () => true, grep: () => true,
    file: () => true, stat: () => true, du: () => true, tree: () => true, pwd: () => true, echo: () => true, sort: a => !a.some(x => /^-o|^--output/.test(x)),
    uniq: a => a.filter(x => !x.startsWith('-')).length <= 1, cut: () => true, nl: () => true, jq: () => true, basename: () => true, dirname: () => true,
    realpath: () => true, which: () => true, date: () => true, cloc: () => true, tokei: () => true, diff: () => true, cmp: () => true, md5: () => true,
    shasum: () => true, true: () => true, test: () => true, '[': () => true
};

/** A shell line made only of reading commands, joined by pipes, && or ;, with no writes, expansions or redirections into files. */
export function readOnlyCommand(cmd: string): boolean {
    const s = cmd.replace(/\s+2>\s*\/dev\/null/g, ' ').replace(/\s+2>&1/g, ' ').replace(/\s+>\s*\/dev\/null/g, ' ').trim();
    /* split into commands at |, ||, && and ; outside quotes; a quoted | (as in git log --format='%h | %s') stays */
    const cmds: string[][] = [[]];
    let word = '', has = false;
    const end = () => {
        if (has) {
            cmds[cmds.length - 1].push(word);
        }
        word = '';
        has = false;
    };
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === "'" || c === '"') {
            const j = s.indexOf(c, i + 1);
            if (j < 0) {
                return false;
            }
            const inner = s.slice(i + 1, j);
            if (c === '"' && /[`$]/.test(inner)) {
                return false;
            }
            word += inner;
            has = true;
            i = j;
        } else if (/[`$<>(){}\n\\]/.test(c)) {
            /* expansions, subshells, redirections and escapes are not checked, so not allowed */
            return false;
        } else if (c === '|' || c === ';' || c === '&') {
            if (c === '&' && s[i + 1] !== '&') {
                return false;
            }
            end();
            cmds.push([]);
            if (s[i + 1] === c) {
                i++;
            }
        } else if (/\s/.test(c)) {
            end();
        } else {
            word += c;
            has = true;
        }
    }
    end();
    for (const words of cmds) {
        while (words.length && /^[A-Z_][A-Z0-9_]*=/.test(words[0])) {
            if (!/^(GIT_PAGER|PAGER|LC_ALL|LANG)=/.test(words[0])) {
                return false;
            }
            words.shift();
        }
        if (!words.length) {
            return false;
        }
        let args = words.slice(1);
        const name = path.basename(words[0]);
        if (name === 'git') {
            /* options before the subcommand that take a value: -C <dir>, --git-dir, --work-tree, --no-pager … */
            const rest: string[] = [];
            for (let i = 0; i < args.length; i++) {
                if (!rest.length && (args[i] === '-C' || args[i] === '--git-dir' || args[i] === '--work-tree')) {
                    i++;
                } else if (!rest.length && /^--(git-dir|work-tree)=|^--no-pager$|^-P$|^--no-optional-locks$/.test(args[i])) {
                    continue;
                } else {
                    rest.push(args[i]);
                }
            }
            args = rest;
        }
        const check = READERS[name];
        if (!check || !check(args)) {
            return false;
        }
    }
    return true;
}

/**
 * Whether every path a command names stays inside the project folder: absolute paths,
 * ~ and .. that lead out make it ask. Words that only look like paths (a grep pattern
 * such as /api/) make it ask too; that errs on the side of asking.
 */
export function staysInside(cmd: string, cwd: string): boolean {
    const root = path.resolve(cwd);
    for (const raw of cmd.split(/[\s|;&]+/)) {
        const w = raw.replace(/^['"]|['"]$/g, '');
        const v = w.startsWith('-') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : w;
        if (!v || !(v.startsWith('/') || v.startsWith('~') || /(^|\/)\.\.(\/|$)/.test(v))) {
            continue;
        }
        if (v.startsWith('~')) {
            return false;
        }
        const abs = path.resolve(root, v);
        if (abs !== root && !abs.startsWith(root + path.sep)) {
            return false;
        }
    }
    /* git -C <dir> and --git-dir/--work-tree name folders too; checked above as paths when absolute or with .. */
    return true;
}

/** A read tool's path: inside the project folder? (none given means the project folder) */
function readsInside(input: Record<string, unknown>, cwd: string): boolean {
    const root = path.resolve(cwd);
    const p = input.file_path ?? input.path;
    if (typeof p !== 'string' || !p) {
        return true;
    }
    const abs = path.resolve(root, p);
    return abs === root || abs.startsWith(root + path.sep);
}

function toolArg(name: string, input: Record<string, unknown>, cwd: string): string {
    const rel = (p: unknown) => typeof p === 'string' ? (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p === cwd ? '.' : p) : '';
    switch (name) {
        case 'Read': return rel(input.file_path) + (input.offset ? ` (from line ${input.offset})` : '');
        case 'Grep': return `"${input.pattern ?? ''}"${input.path ? ' in ' + rel(input.path) : ''}${input.glob ? ' ' + input.glob : ''}`;
        case 'Glob': return `${input.pattern ?? ''}${input.path ? ' in ' + rel(input.path) : ''}`;
        case 'Bash': return String(input.command ?? '');
        default: return JSON.stringify(input).slice(0, 200);
    }
}

function resultText(content: unknown): string {
    const t = typeof content === 'string' ? content
        : Array.isArray(content) ? content.map(c => (c && typeof c === 'object' && 'text' in c) ? String((c as { text: unknown }).text) : '').join('\n') : '';
    return t.length > 6000 ? t.slice(0, 6000) + '\n…' : t;
}

/** Claude Code's task tools: the chat shows them as its plan, not as steps. */
const PLAN_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite']);

/** A queue the SDK reads the user's messages from, for as long as the chat lives. */
class Inbox implements AsyncIterable<SDKUserMessage> {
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

interface Run {
    q: Query;
    inbox: Inbox;
    key: string;
    model: string;
    busy: boolean;
    closed?: boolean;
    idle?: NodeJS.Timeout;
    /** permission requests waiting for the user */
    asks: Map<string, (allow: boolean) => void>;
    stopped?: boolean;
    /** the plan the model keeps with its task tools; ids are Claude Code's task ids */
    plan: { id: string; text: string; state: PlanItem['state'] }[];
}

/** Loaded on first use: the SDK is an ES module, and most sessions never open the chat. */
let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;

@injectable()
export class SutideChatServerImpl implements SutideChatServer {

    protected client: SutideChatClient | undefined;
    protected readonly runs = new Map<string, Run>();
    protected readonly fakes = new Map<string, { timers: NodeJS.Timeout[]; resume?: (allow: boolean) => void }>();
    protected readonly slots = new Map<string, number>();

    setClient(client: SutideChatClient): void {
        this.client = client;
    }

    dispose(): void {
        for (const id of [...this.runs.keys()]) {
            this.kill(id);
        }
        for (const f of this.fakes.values()) {
            f.timers.forEach(clearTimeout);
        }
        this.fakes.clear();
    }

    protected emit(chatId: string, e: ChatEvent): void {
        this.client?.onChatEvent(chatId, e);
    }

    // ------------------------------------------------------------------ chat

    async send(req: ChatSend): Promise<void> {
        if (req.provider === 'fake') {
            return this.fake(req);
        }
        let run = this.runs.get(req.chatId);
        const key = `${req.effort}|${req.cwd}`;
        if (run && (run.key !== key || run.closed)) {
            this.kill(req.chatId);
            run = undefined;
        }
        if (!run) {
            try {
                run = await this.start(req, key);
            } catch (e) {
                this.emit(req.chatId, { t: 'done', error: (e as Error).message });
                return;
            }
        } else if (run.model !== req.model) {
            /* the same conversation goes on with the other model */
            run.model = req.model;
            await run.q.setModel(req.model).catch(() => undefined);
        }
        if (run.idle) {
            clearTimeout(run.idle);
            run.idle = undefined;
        }
        run.busy = true;
        run.stopped = false;
        run.plan = [];
        const content: unknown[] = (req.images ?? []).map(im => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } }));
        content.push({ type: 'text', text: req.text });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        run.inbox.push({ type: 'user', message: { role: 'user', content: content as any }, parent_tool_use_id: null, session_id: '' } as SDKUserMessage);
    }

    protected async start(req: ChatSend, key: string): Promise<Run> {
        const bin = await claudeCode.find();
        if (!bin) {
            throw new Error('Claude Code was not found on this Mac. Install it, sign in with claude, then try again.');
        }
        const { query } = await (sdk ??= import('@anthropic-ai/claude-agent-sdk'));
        const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
        for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']) {
            delete env[k];
        }
        const id = req.chatId, inbox = new Inbox();
        let stderr = '';
        const run: Run = { q: undefined!, inbox, key, model: req.model, busy: false, asks: new Map(), plan: [] };
        run.q = query({
            prompt: inbox,
            options: {
                /* the Claude Code signed in on this Mac, so the chat runs on the Claude plan and updates with it */
                pathToClaudeCodeExecutable: bin,
                cwd: req.cwd, env, model: req.model, effort: req.effort as 'low' | 'high',
                resume: req.session,
                /* read-only tools; the task tools only keep the model's plan */
                tools: ['Read', 'Grep', 'Glob', 'Bash', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'],
                /* every Bash command comes to canUseTool, even ones Claude Code thinks are safe */
                settings: { permissions: { ask: ['Bash'] } }, settingsDelivery: 'argv',
                /* nothing from the project or the user's own Claude Code setup: no hooks, MCP servers, CLAUDE.md rules or skills */
                settingSources: [], strictMcpConfig: true, extraArgs: { 'disable-slash-commands': null },
                systemPrompt: { type: 'preset', preset: 'claude_code', append: SYSTEM },
                thinking: { type: 'adaptive', display: 'summarized' },
                includePartialMessages: true,
                canUseTool: (name, input, o) => this.permission(id, run, req.cwd, name, input, o.toolUseID, o.signal),
                stderr: d => { stderr = (stderr + d).slice(-2000); }
            }
        });
        this.runs.set(id, run);
        this.pump(id, run, req.cwd, () => stderr);
        return run;
    }

    /** Turns the SDK's messages into the drawer's events. */
    protected async pump(id: string, run: Run, cwd: string, stderr: () => string): Promise<void> {
        let thinking = false, textBlocks = 0;
        const tools = new Set<string>(), planTools = new Map<string, Record<string, unknown>>();
        const finish = (error?: string) => {
            if (run.busy) {
                run.busy = false;
                if (thinking) {
                    thinking = false;
                    this.emit(id, { t: 'think', on: false });
                }
                this.emit(id, { t: 'done', error: run.stopped ? undefined : error });
            }
        };
        const plan = () => this.emit(id, { t: 'plan', items: run.plan.map(p => ({ text: p.text, state: p.state })) });
        try {
            for await (const e of run.q) {
                if (e.type === 'system' && e.subtype === 'init') {
                    console.info(`[sutide-chat] Claude Code ${e.claude_code_version} (credentials: ${e.apiKeySource === 'none' ? 'Claude plan login' : e.apiKeySource}; tools: ${e.tools.join(', ')})`);
                    this.emit(id, { t: 'session', id: e.session_id });
                } else if (e.type === 'stream_event') {
                    const ev = e.event;
                    if (ev.type === 'message_start') {
                        textBlocks = 0;
                    } else if (ev.type === 'content_block_start') {
                        const on = ev.content_block.type === 'thinking';
                        if (on !== thinking) {
                            thinking = on;
                            this.emit(id, { t: 'think', on });
                        }
                        if (ev.content_block.type === 'text' && textBlocks++ > 0) {
                            this.emit(id, { t: 'text', text: '\n\n' });
                        }
                    } else if (ev.type === 'content_block_delta') {
                        if (ev.delta.type === 'text_delta' && ev.delta.text) {
                            this.emit(id, { t: 'text', text: ev.delta.text });
                        } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
                            this.emit(id, { t: 'thought', text: ev.delta.thinking });
                        }
                    }
                } else if (e.type === 'assistant') {
                    for (const b of e.message.content) {
                        if (b.type !== 'tool_use' || tools.has(b.id)) {
                            continue;
                        }
                        tools.add(b.id);
                        const input = (b.input ?? {}) as Record<string, unknown>;
                        if (PLAN_TOOLS.has(b.name)) {
                            planTools.set(b.id, { name: b.name, ...input });
                            if (this.planned(run, b.name, input, b.id)) {
                                plan();
                            }
                        } else {
                            this.emit(id, { t: 'tool', id: b.id, name: b.name, arg: toolArg(b.name, input, cwd) });
                        }
                    }
                } else if (e.type === 'user') {
                    const c = e.message.content;
                    for (const b of Array.isArray(c) ? c : []) {
                        if (b.type !== 'tool_result') {
                            continue;
                        }
                        const p = planTools.get(b.tool_use_id);
                        if (p) {
                            /* a new task gets its id from Claude Code's answer */
                            const item = p.name === 'TaskCreate' ? run.plan.find(x => x.id === 'tool:' + b.tool_use_id) : undefined;
                            const no = /#?(\d+)/.exec(resultText(b.content))?.[1];
                            if (item && no) {
                                item.id = no;
                            }
                        } else {
                            this.emit(id, { t: 'toolResult', id: b.tool_use_id, text: resultText(b.content), error: !!b.is_error });
                        }
                    }
                } else if (e.type === 'result') {
                    this.emit(id, { t: 'session', id: e.session_id });
                    if (run.plan.some(p => p.state !== 'done') && !run.stopped) {
                        /* a finished answer leaves no step half done */
                        run.plan.forEach(p => p.state = 'done');
                        plan();
                    }
                    finish(e.subtype === 'success' ? (e.is_error ? friendly(e.result) : undefined) : friendly(e.errors?.join(' ') || e.subtype));
                    /* an idle chat gives its process back after a while; it resumes from its session */
                    run.idle = setTimeout(() => this.kill(id), 10 * 60 * 1000);
                }
            }
            finish(friendly(stderr()) || 'Claude Code stopped without an answer');
        } catch (err) {
            finish(friendly(stderr()) || friendly((err as Error).message) || 'Claude Code stopped without an answer');
        } finally {
            run.closed = true;
            if (this.runs.get(id) === run) {
                this.runs.delete(id);
            }
        }
    }

    /** Applies one task tool call to the plan; true if the plan changed. */
    protected planned(run: Run, name: string, input: Record<string, unknown>, toolId: string): boolean {
        const state = (s: unknown): PlanItem['state'] => s === 'completed' ? 'done' : s === 'in_progress' ? 'doing' : 'todo';
        if (name === 'TodoWrite' && Array.isArray(input.todos)) {
            run.plan = (input.todos as { content?: string; status?: string }[]).map((t, i) => ({ id: String(i + 1), text: String(t.content ?? ''), state: state(t.status) }));
            return true;
        }
        if (name === 'TaskCreate' && input.subject) {
            run.plan.push({ id: 'tool:' + toolId, text: String(input.subject), state: 'todo' });
            return true;
        }
        if (name === 'TaskUpdate') {
            const item = run.plan.find(p => p.id === String(input.taskId)) ?? run.plan[Number(input.taskId) - 1];
            if (!item) {
                return false;
            }
            if (input.status === 'deleted') {
                run.plan.splice(run.plan.indexOf(item), 1);
            } else {
                if (input.status) {
                    item.state = state(input.status);
                }
                if (input.subject) {
                    item.text = String(input.subject);
                }
            }
            return true;
        }
        return false;
    }

    /** Read tools outside the project and reading commands ask the user; anything that could write is refused here, in code. */
    protected permission(chatId: string, run: Run, cwd: string, name: string, input: Record<string, unknown>, toolId: string, signal: AbortSignal): Promise<PermissionResult> {
        const deny = (message: string): Promise<PermissionResult> => Promise.resolve({ behavior: 'deny', message });
        if (PLAN_TOOLS.has(name)) {
            return Promise.resolve({ behavior: 'allow', updatedInput: input });
        }
        if (name === 'Bash' && !readOnlyCommand(String(input.command ?? ''))) {
            this.emit(chatId, { t: 'toolResult', id: toolId, text: 'Not run: the chat only runs commands that read.', error: true });
            return deny('SutIDE\'s chat only runs commands that read (git log, git show, ls, grep, …). This command could change something, so it was not run. Answer without it, or tell the user what to run themselves.');
        }
        if (name !== 'Bash' && !READ_TOOLS.has(name)) {
            return deny('This tool is not available in SutIDE\'s chat.');
        }
        /* reading and searching inside the project runs without asking; anything that reaches outside it asks */
        if (name === 'Bash' ? staysInside(String(input.command ?? ''), cwd) : readsInside(input, cwd)) {
            return Promise.resolve({ behavior: 'allow', updatedInput: input });
        }
        const req = `${toolId}:${Date.now().toString(36)}`;
        this.emit(chatId, { t: 'ask', req, id: toolId, name, arg: toolArg(name, input, cwd) });
        return new Promise<PermissionResult>(resolve => {
            const done = (allow: boolean) => {
                run.asks.delete(req);
                resolve(allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this. Answer without it.' });
            };
            run.asks.set(req, done);
            signal.addEventListener('abort', () => done(false), { once: true });
        });
    }

    async answer(chatId: string, req: string, allow: boolean): Promise<void> {
        const fake = this.fakes.get(chatId);
        if (fake?.resume) {
            const r = fake.resume;
            fake.resume = undefined;
            r(allow);
            return;
        }
        this.runs.get(chatId)?.asks.get(req)?.(allow);
    }

    async stop(chatId: string): Promise<void> {
        const fake = this.fakes.get(chatId);
        if (fake) {
            fake.timers.forEach(clearTimeout);
            this.fakes.delete(chatId);
            this.emit(chatId, { t: 'done' });
            return;
        }
        const run = this.runs.get(chatId);
        if (run?.busy) {
            /* stops the answer, keeps the process and what was said so far */
            run.stopped = true;
            for (const done of [...run.asks.values()]) {
                done(false);
            }
            await run.q.interrupt().catch(() => this.kill(chatId));
        }
    }

    async forget(chatId: string): Promise<void> {
        this.kill(chatId);
    }

    protected kill(chatId: string): void {
        const run = this.runs.get(chatId);
        if (run) {
            this.runs.delete(chatId);
            if (run.idle) {
                clearTimeout(run.idle);
            }
            run.closed = true;
            run.inbox.end();
            run.q.close();
        }
    }

    /** Canned answers with a tool step and, for history questions, a permission card. For tests. */
    protected async fake(req: ChatSend): Promise<void> {
        const id = req.chatId, f: { timers: NodeJS.Timeout[]; resume?: (allow: boolean) => void } = { timers: [] };
        this.fakes.get(id)?.timers.forEach(clearTimeout);
        this.fakes.set(id, f);
        const at = (ms: number, fn: () => void) => f.timers.push(setTimeout(() => this.fakes.get(id) === f && fn(), ms));
        const q = req.text.replace(/^\[I am at:[^\]]*\]\s*/, '');
        const where = (/^\[I am at: \w+ ([^\]]*)\]/.exec(req.text)?.[1]) || 'the project';
        const words = (s: string) => s.split(/(\s+)/);
        const stream = (s: string, t0: number) => {
            const w = words(s);
            let k = 0;
            for (let i = 0; i < w.length; i += 3, k++) {
                at(t0 + k * 30, () => this.emit(id, { t: 'text', text: w.slice(i, i + 3).join('') }));
            }
            at(t0 + k * 30 + 20, () => {
                this.fakes.delete(id);
                this.emit(id, { t: 'done' });
            });
        };
        if (/fail on purpose/i.test(q)) {
            at(300, () => { this.fakes.delete(id); this.emit(id, { t: 'done', error: 'Fake provider: request failed on purpose' }); });
            return;
        }
        this.emit(id, { t: 'session', id: 'fake-' + id });
        at(50, () => this.emit(id, { t: 'think', on: true }));
        at(900, () => this.emit(id, { t: 'think', on: false }));
        at(950, () => this.emit(id, { t: 'tool', id: 'f1', name: 'Glob', arg: `${where}/**/*` }));
        at(1400, () => this.emit(id, { t: 'toolResult', id: 'f1', text: '14 files' }));
        if (/change|history|git|recent/i.test(q)) {
            at(1500, () => {
                this.emit(id, { t: 'tool', id: 'f2', name: 'Bash', arg: `git log --oneline -15 -- ${where}` });
                this.emit(id, { t: 'ask', req: 'r1', id: 'f2', name: 'Bash', arg: `git log --oneline -15 -- ${where}` });
                f.resume = allow => {
                    if (allow) {
                        at(300, () => this.emit(id, { t: 'toolResult', id: 'f2', text: 'a1b2c3d Sort dates by value\n9f8e7d6 Add CSV export' }));
                        stream(`In the last weeks **${where}** got two commits:\n\n- **Sort dates by value** fixes date columns.\n- **Add CSV export** adds \`toCsv\`.`, 400);
                    } else {
                        at(100, () => this.emit(id, { t: 'toolResult', id: 'f2', text: 'Denied by you', error: true }));
                        stream('Fine, I won\'t run git. Without the log I can only see the current code, not its history.', 200);
                    }
                };
            });
            return;
        }
        stream(`Here's what **${where}** does, in short:\n\n- It exposes one entry point, \`index.ts\`, that the rest of the app imports.\n- Most of the logic sits in two files; the rest are small helpers.\n\n\`\`\`ts\nexport function main(): void {\n    start();\n}\n\`\`\`\n\nWant me to walk through the main file?`, 1500);
    }

    // ------------------------------------------------------------------ details

    async stat(root: string, rel: string): Promise<StatDetails | undefined> {
        try {
            const st = await fs.stat(path.join(root, rel));
            return { file: st.isFile(), size: st.size, mtime: st.mtimeMs, language: st.isFile() ? languageOf(rel) : '' };
        } catch {
            return undefined;
        }
    }

    async tally(root: string, rel: string, slot: string): Promise<TallyDetails | undefined> {
        const gen = (this.slots.get(slot) ?? 0) + 1;
        this.slots.set(slot, gen);
        const live = () => this.slots.get(slot) === gen;
        const files: string[] = [];
        /* in git: tracked and untracked files, without ignored ones (fast even on huge projects) */
        const listed = await git(root, ['ls-files', '-co', '--exclude-standard', '-z', '--', rel || '.'], 20000);
        if (!live()) {
            return undefined;
        }
        if (listed !== undefined && await isRepo(root)) {
            for (const f of listed.split('\0')) {
                if (f) {
                    files.push(rel ? f.slice(rel.length + 1) : f);
                }
            }
        } else {
            const ok = await walk(path.join(root, rel), '', files, live);
            if (!ok) {
                return undefined;
            }
        }
        const dirs = new Set<string>(), langs = new Map<string, number>();
        for (const f of files) {
            for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) {
                dirs.add(f.slice(0, i));
            }
            const l = languageOf(f) || 'Other';
            langs.set(l, (langs.get(l) ?? 0) + 1);
        }
        return { folders: dirs.size, files: files.length, languages: [...langs].sort((a, b) => b[1] - a[1]) };
    }

    async git(root: string, rel: string, file: boolean): Promise<GitDetails> {
        if (!await isRepo(root)) {
            return { repo: false, tracked: false };
        }
        const p = rel || '.';
        const [last, since, tracked] = await Promise.all([
            git(root, ['log', '-1', '--format=%ct%x09%an', '--', p], 10000),
            git(root, ['log', '--since=30.days', '--format=%ct', '--', p], 10000),
            file ? git(root, ['ls-files', '--error-unmatch', '--', p], 5000) : Promise.resolve('')
        ]);
        if (tracked === undefined || !last?.trim()) {
            return { repo: true, tracked: false };
        }
        const [ct, who] = last.trim().split('\t');
        const day = 86400e3, today = new Date();
        today.setHours(0, 0, 0, 0);
        const start = today.getTime() - 29 * day, activity = new Array(30).fill(0);
        for (const t of (since ?? '').split('\n')) {
            const ms = +t * 1000;
            if (ms >= start) {
                activity[Math.min(29, Math.floor((ms - start) / day))]++;
            }
        }
        return { repo: true, tracked: true, last: { when: +ct * 1000, who: who ?? '' }, activity: since === undefined ? undefined : activity };
    }
}

const repos = new Map<string, Promise<boolean>>();
function isRepo(root: string): Promise<boolean> {
    let r = repos.get(root);
    if (!r) {
        r = git(root, ['rev-parse', '--is-inside-work-tree'], 5000).then(o => o?.trim() === 'true');
        repos.set(root, r);
        setTimeout(() => repos.delete(root), 30000);
    }
    return r;
}

function git(cwd: string, args: string[], timeout: number): Promise<string | undefined> {
    return new Promise(resolve => {
        execFile('git', ['--no-pager', ...args], { cwd, timeout, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
            (err, out) => resolve(err ? undefined : out));
    });
}

/** Without git: every file under `dir`, skipping .git and node_modules. */
async function walk(dir: string, pre: string, out: string[], live: () => boolean): Promise<boolean> {
    let ents;
    try {
        ents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return true;
    }
    for (const e of ents) {
        if (!live()) {
            return false;
        }
        if (e.isDirectory()) {
            if (e.name !== '.git' && e.name !== 'node_modules' && !await walk(path.join(dir, e.name), pre + e.name + '/', out, live)) {
                return false;
            }
        } else {
            out.push(pre + e.name);
        }
    }
    return true;
}

const LANG: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
    java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', groovy: 'Groovy', py: 'Python', go: 'Go', rs: 'Rust', rb: 'Ruby', php: 'PHP', cs: 'C#',
    c: 'C', h: 'C', cc: 'C++', cpp: 'C++', hpp: 'C++', cxx: 'C++', m: 'Objective-C', mm: 'Objective-C', swift: 'Swift', dart: 'Dart', lua: 'Lua',
    sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', pl: 'Perl', pm: 'Perl', cbl: 'COBOL', cob: 'COBOL', r: 'R', sql: 'SQL',
    md: 'Markdown', mdx: 'Markdown', json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', html: 'HTML', htm: 'HTML',
    css: 'CSS', scss: 'SCSS', sass: 'SCSS', less: 'Less', vue: 'Vue', svelte: 'Svelte', tf: 'Terraform', hcl: 'Terraform', proto: 'Protobuf',
    graphql: 'GraphQL', gql: 'GraphQL', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell', clj: 'Clojure', fs: 'F#', vb: 'Visual Basic',
    gradle: 'Gradle', ipynb: 'Jupyter', txt: 'Text'
};
const NAMED: Record<string, string> = { dockerfile: 'Dockerfile', makefile: 'Makefile', jenkinsfile: 'Groovy', gemfile: 'Ruby', rakefile: 'Ruby' };

export function languageOf(file: string): string {
    const base = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
    if (NAMED[base]) {
        return NAMED[base];
    }
    const dot = base.lastIndexOf('.');
    return dot > 0 ? LANG[base.slice(dot + 1)] ?? '' : '';
}
