// *****************************************************************************
// Backend for the AI on a node (⌘I on a folder or file).
//
// Each job runs the Claude Code signed in on this computer (the Claude plan, no
// API key), in the project folder, like the ⌘L chat. Ask has only the tools that
// read. Code can also edit and write files, and every write is checked here, in
// code, before it runs:
//   - only files inside the job's own folder, or its own file;
//   - never a file with unsaved edits in SutIDE (the job fails, saying so);
//   - never a file another running job is changing (the job fails, saying so).
// Commands still only read (the ⌘L chat's rules), so a job can't run builds,
// tests or anything that changes the project.
//
// For the diff numbers on nodes, the first AI change to a file this session
// keeps the file as it was; each change reports the lines added and removed
// since then.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import type { PermissionResult, Query } from '@anthropic-ai/claude-agent-sdk';
import { promises as fs } from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { NodeJobEvent, NodeJobSend, SutideNodeAiClient, SutideNodeAiServer } from '../common/sutide-node-ai-protocol.js';
import { claudeCode, friendly } from './sutide-ai-server.js';
import { readOnlyCommand, staysInside } from './sutide-chat-server.js';

const BASE = `You are the AI on one node in SutIDE, a code editor where the user browses their project as a map of folders and files.
The user is talking to you about one folder or file of their project (the node). Paths are relative to the project folder, which is your working folder.
Each message starts with a line like "[Node: folder src/app] [Mode: Code]" naming the node and the mode of that message, followed by that mode's rules.
A chat can switch between Ask and Code from one message to the next. Follow only the mode and rules of the message you are answering; earlier messages may have had the other mode.`;

const ASK = `This is Ask mode: answer the user's question about the node. Read the code before you answer.
You never change anything: do not write, edit, create, move or delete files, and do not run commands that change anything.
Keep answers short and concrete; use Markdown, with code in fenced blocks, and name files as paths relative to the project folder.`;

const CODE = `This is Code mode: change the code of the node exactly as the user asks.
Hard rules:
- Change only what the message asks for. No extra changes: no refactoring, renaming, reformatting, comments, docs or tests that were not asked for.
- Only change files inside the node (the folder and everything under it, or the one file). Files elsewhere are refused. If the request needs changes outside the node, make none there and say what else would need changing.
- Create new files or folders only when the message asks for them. Make an empty folder with the MakeFolder tool; a new file's folders are made by writing the file.
- You can't run commands that change anything, so don't try to build, test, format or install.
- If the request is unclear, don't guess: change nothing and ask.
Read the code you change first. When you're done, say in one or two short sentences what you changed.`;

const FOLDER_TOOL = 'mcp__sutide__MakeFolder';

/** Loaded on first use: the SDK is an ES module. */
let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;

interface Job {
    req: NodeJobSend;
    root: string;
    /** the node, absolute */
    node: string;
    q?: Query;
    stopped?: boolean;
    /** why it failed, when SutIDE stopped it (a write it refused) */
    failed?: string;
    ended?: boolean;
    /** tool calls that write, by id: the file they write */
    writes: Map<string, string>;
    /** files this job writes (absolute), and whether a write of each has landed */
    files: Map<string, boolean>;
    /** each file's text before this job first changed it */
    before: Map<string, string | null>;
    timers: NodeJS.Timeout[];
}

@injectable()
export class SutideNodeAiServerImpl implements SutideNodeAiServer {

    protected client: SutideNodeAiClient | undefined;
    protected readonly jobs = new Map<string, Job>();
    /** a file (absolute) → the job changing it */
    protected readonly locks = new Map<string, string>();

    setClient(client: SutideNodeAiClient): void {
        this.client = client;
    }

    dispose(): void {
        for (const id of [...this.jobs.keys()]) {
            this.stop(id);
        }
    }

    protected emit(jobId: string, e: NodeJobEvent): void {
        this.client?.onNodeJobEvent(jobId, e);
    }

    async send(req: NodeJobSend): Promise<void> {
        const root = path.resolve(req.cwd), node = path.resolve(root, req.rel || '.');
        if (node !== root && !node.startsWith(root + path.sep)) {
            this.emit(req.jobId, { t: 'done', error: 'This node is outside the project.' });
            return;
        }
        const job: Job = { req, root, node, writes: new Map(), files: new Map(), before: new Map(), timers: [] };
        this.jobs.set(req.jobId, job);
        if (req.provider === 'fake') {
            this.fake(job);
            return;
        }
        try {
            await this.start(job);
        } catch (e) {
            this.finish(job, friendly((e as Error).message) || 'The AI could not start');
        }
    }

    async stop(jobId: string): Promise<void> {
        const job = this.jobs.get(jobId);
        if (!job || job.ended) {
            return;
        }
        job.stopped = true;
        job.timers.forEach(clearTimeout);
        if (job.q) {
            await job.q.interrupt().catch(() => undefined);
            job.q.close();
        }
        this.finish(job);
    }

    // ------------------------------------------------------------------ a job on Claude Code

    protected async start(job: Job): Promise<void> {
        const { req } = job;
        const bin = await claudeCode.find();
        if (!bin) {
            throw new Error('Claude Code was not found on this Mac. Install it, sign in with claude, then try again.');
        }
        const { query } = await (sdk ??= import('@anthropic-ai/claude-agent-sdk'));
        if (job.stopped) {
            return;
        }
        const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
        for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']) {
            delete env[k];
        }
        const code = req.mode === 'code';
        /* a node removed since the last commit (Ask only): it is read from the last commit */
        const gone = !!req.rel && await fs.stat(path.join(job.root, req.rel)).then(() => false, () => true);
        /* each message carries its own mode and rules: a resumed chat may have had the other mode before */
        const where = `[Node: ${req.file ? 'file' : 'folder'} ${req.rel || '. (the project folder)'}] [Mode: ${code ? 'Code' : 'Ask'}]\n${code ? CODE : ASK}`
            + (gone ? `\nThis ${req.file ? 'file' : 'folder'} was removed since the last commit. Answer about it as it was in the last commit: read it with git (git show HEAD:./${req.rel}${req.file ? '' : '/ and git ls-tree -r HEAD -- ' + req.rel}).` : '');
        /* Code on a folder: one tool to make folders in it (commands stay read-only) */
        const folders = code && !req.file;
        const { createSdkMcpServer, tool } = await (sdk ??= import('@anthropic-ai/claude-agent-sdk'));
        const mcpServers = folders ? {
            sutide: createSdkMcpServer({
                name: 'sutide', version: '1.0.0', tools: [tool(
                    'MakeFolder',
                    'Make a new, empty folder (and any missing folders above it) inside the node. Only when the message asks for a folder.',
                    { path: z.string().describe('the folder to make, relative to the project folder') },
                    async a => {
                        const err = await this.makeFolder(job, a.path);
                        return { content: [{ type: 'text' as const, text: err ?? `Made the folder ${a.path}.` }], isError: !!err };
                    })]
            })
        } : undefined;
        let stderr = '';
        const q = job.q = query({
            prompt: `${where}\n\nThe message:\n${req.text}`,
            options: {
                pathToClaudeCodeExecutable: bin,
                cwd: job.root, env, model: req.model, effort: req.effort as 'low' | 'high',
                resume: req.session,
                mcpServers,
                tools: code ? ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'] : ['Read', 'Grep', 'Glob', 'Bash'],
                allowedTools: folders ? [FOLDER_TOOL] : [],
                /* every command and every write comes to canUseTool, even ones Claude Code thinks are safe */
                settings: { permissions: { ask: code ? ['Bash', 'Edit', 'Write'] : ['Bash'] } }, settingsDelivery: 'argv',
                /* nothing from the project or the user's own Claude Code setup: no hooks, MCP servers, CLAUDE.md rules or skills */
                settingSources: [], strictMcpConfig: true, extraArgs: { 'disable-slash-commands': null },
                systemPrompt: { type: 'preset', preset: 'claude_code', append: `${BASE}\n\nThe mode of the message you are answering now:\n${code ? CODE : ASK}` },
                includePartialMessages: true,
                canUseTool: (name, input, o) => this.permission(job, name, input as Record<string, unknown>, o.toolUseID),
                stderr: d => { stderr = (stderr + d).slice(-2000); }
            }
        });
        void this.pump(job, q, () => stderr);
    }

    protected async pump(job: Job, q: Query, stderr: () => string): Promise<void> {
        const id = job.req.jobId;
        let textBlocks = 0, said = false;
        try {
            for await (const e of q) {
                if (job.ended) {
                    break;
                }
                if (e.type === 'system' && e.subtype === 'init') {
                    this.emit(id, { t: 'session', id: e.session_id });
                } else if (e.type === 'stream_event') {
                    const ev = e.event;
                    if (ev.type === 'message_start') {
                        textBlocks = 0;
                    } else if (ev.type === 'content_block_start' && ev.content_block.type === 'text') {
                        if (textBlocks++ > 0 || said) {
                            this.emit(id, { t: 'text', text: '\n\n' });
                        }
                    } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta' && ev.delta.text) {
                        said = true;
                        this.emit(id, { t: 'text', text: ev.delta.text });
                    }
                } else if (e.type === 'user') {
                    const c = e.message.content;
                    for (const b of Array.isArray(c) ? c : []) {
                        if (b.type === 'tool_result' && job.writes.has(b.tool_use_id)) {
                            const file = job.writes.get(b.tool_use_id)!;
                            job.writes.delete(b.tool_use_id);
                            if (!b.is_error) {
                                await this.landed(job, file);
                            }
                        }
                    }
                } else if (e.type === 'result') {
                    this.emit(id, { t: 'session', id: e.session_id });
                    this.finish(job, e.subtype === 'success' ? (e.is_error ? friendly(e.result) : undefined) : friendly(e.errors?.join(' ') || e.subtype));
                }
            }
            this.finish(job, friendly(stderr()) || 'The AI stopped without an answer');
        } catch (err) {
            this.finish(job, friendly(stderr()) || friendly((err as Error).message) || 'The AI stopped without an answer');
        }
    }

    /** Reads stay in the project; commands only read; writes are checked (see the top of this file). */
    protected async permission(job: Job, name: string, input: Record<string, unknown>, toolId: string): Promise<PermissionResult> {
        const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });
        const allow: PermissionResult = { behavior: 'allow', updatedInput: input };
        if (job.ended) {
            return deny('This job has ended.');
        }
        if (name === 'Read' || name === 'Grep' || name === 'Glob') {
            const p = input.file_path ?? input.path;
            return typeof p !== 'string' || !p || this.inside(path.resolve(job.root, p), job.root) ? allow : deny('Only files in this project can be read here.');
        }
        if (name === 'Bash') {
            const cmd = String(input.command ?? '');
            if (!readOnlyCommand(cmd)) {
                return deny('Only commands that read can run here (git log, ls, grep, …). This one could change something, so it was not run. Do without it.');
            }
            return staysInside(cmd, job.root) ? allow : deny('Only commands that stay inside this project can run here.');
        }
        if ((name === 'Edit' || name === 'Write') && job.req.mode === 'code') {
            const p = input.file_path;
            if (typeof p !== 'string' || !p) {
                return deny('No file given.');
            }
            const abs = path.resolve(job.root, p);
            const err = await this.claim(job, abs);
            if (err === 'outside') {
                return deny(`You may only change ${job.req.file ? `the file ${job.req.rel}` : `files inside ${job.req.rel || 'the project folder'}/`}. Leave ${this.rel(job, abs)} as it is, and say what would need changing there.`);
            }
            if (err) {
                this.fail(job, err);
                return deny(err);
            }
            job.writes.set(toolId, abs);
            return allow;
        }
        if (name === FOLDER_TOOL && job.req.mode === 'code' && !job.req.file) {
            /* checked and made by makeFolder */
            return allow;
        }
        return deny('This tool is not available here.');
    }

    /** Makes a folder for a Code job on a folder node: undefined when made, else why not. */
    protected async makeFolder(job: Job, p: string): Promise<string | undefined> {
        if (job.ended || job.req.mode !== 'code' || job.req.file) {
            return 'Folders can only be made in Code mode on a folder.';
        }
        const abs = typeof p === 'string' && p.trim() ? path.resolve(job.root, p.trim()) : '';
        if (!abs || !this.inside(abs, job.node) || abs.split(path.sep).includes('.git') || !(await this.realInside(job, abs))) {
            return `You may only make folders inside ${job.req.rel || 'the project folder'}/. Make none elsewhere, and say what would be needed.`;
        }
        const was = await fs.stat(abs).catch(() => undefined);
        if (was) {
            return was.isDirectory() ? `${this.rel(job, abs)}/ is already there.` : `${this.rel(job, abs)} is a file.`;
        }
        try {
            await fs.mkdir(abs, { recursive: true });
        } catch (e) {
            return `Couldn't make ${this.rel(job, abs)}/: ${(e as Error).message}`;
        }
        this.emit(job.req.jobId, { t: 'file', path: this.rel(job, abs), state: 'done', folder: true });
        return undefined;
    }

    /**
     * May this job write this file? undefined: yes (the file is now the job's, and its text before
     * the first AI change is kept); 'outside': not in the job's node; anything else: why not.
     */
    protected async claim(job: Job, abs: string): Promise<string | undefined> {
        const inNode = job.req.file ? abs === job.node : this.inside(abs, job.node);
        if (!inNode || abs.split(path.sep).includes('.git') || !(await this.realInside(job, abs))) {
            return 'outside';
        }
        const rel = this.rel(job, abs), name = '`' + rel + '`';
        const unsaved = await this.client?.unsavedFiles().catch(() => [] as string[]) ?? [];
        if (unsaved.includes(rel)) {
            return `Couldn't change ${name}: it has unsaved edits in SutIDE. Save or revert them, then retry.`;
        }
        const owner = this.locks.get(abs);
        if (owner && owner !== job.req.jobId && this.jobs.get(owner) && !this.jobs.get(owner)!.ended) {
            const other = this.jobs.get(owner)!.req;
            return `Couldn't change ${name}: the AI on \`${other.rel || '.'}${other.file ? '' : '/'}\` is changing it right now. Retry when it's done.`;
        }
        this.locks.set(abs, job.req.jobId);
        if (!job.files.has(abs)) {
            job.before.set(abs, await fs.readFile(abs, 'utf8').catch(() => null));
            job.files.set(abs, false);
            this.emit(job.req.jobId, { t: 'file', path: rel, state: 'working' });
        }
        return undefined;
    }

    /** A write landed: the file's lines added and removed by this job. */
    protected async landed(job: Job, abs: string): Promise<void> {
        job.files.set(abs, true);
        const now = await fs.readFile(abs, 'utf8').catch(() => null);
        const mine = lineDiff(job.before.get(abs) ?? null, now);
        this.emit(job.req.jobId, { t: 'file', path: this.rel(job, abs), state: 'done', add: mine.add, del: mine.del });
    }

    protected fail(job: Job, error: string): void {
        if (job.ended) {
            return;
        }
        job.failed = error;
        const q = job.q;
        this.finish(job, error);
        if (q) {
            q.interrupt().catch(() => undefined).finally(() => q.close());
        }
    }

    protected finish(job: Job, error?: string): void {
        if (job.ended) {
            return;
        }
        job.ended = true;
        job.timers.forEach(clearTimeout);
        for (const [abs, ok] of job.files) {
            if (!ok) {
                this.emit(job.req.jobId, { t: 'file', path: this.rel(job, abs), state: 'dropped' });
            }
            if (this.locks.get(abs) === job.req.jobId) {
                this.locks.delete(abs);
            }
        }
        this.emit(job.req.jobId, job.stopped ? { t: 'done', stopped: true } : { t: 'done', error: job.failed ?? error });
        const id = job.req.jobId;
        setTimeout(() => this.jobs.get(id) === job && this.jobs.delete(id), 60000);
    }

    /** The same check on the real path, so a link inside the node can't lead a write out of it. */
    protected async realInside(job: Job, abs: string): Promise<boolean> {
        const real = async (p: string): Promise<string> => {
            let tail = '';
            for (;;) {
                try {
                    return path.join(await fs.realpath(p), tail);
                } catch {
                    const up = path.dirname(p);
                    if (up === p) {
                        return path.join(p, tail);
                    }
                    tail = path.join(path.basename(p), tail);
                    p = up;
                }
            }
        };
        const [a, node] = await Promise.all([real(abs), real(job.node)]);
        return job.req.file ? a === node : this.inside(a, node);
    }

    protected inside(abs: string, dir: string): boolean {
        return abs === dir || abs.startsWith(dir + path.sep);
    }

    protected rel(job: Job, abs: string): string {
        return path.relative(job.root, abs).split(path.sep).join('/');
    }

    // ------------------------------------------------------------------ fake (tests)

    /** Canned answers; Code adds one line to up to two files of the node, through the same checks as a real job. */
    protected fake(job: Job): void {
        const { req } = job, id = req.jobId, fails = /\bfail/i.test(req.text);
        const later = (ms: number, f: () => void) => job.timers.push(setTimeout(() => !job.ended && f(), ms));
        this.emit(id, { t: 'session', id: 'fake-' + id });
        if (req.mode === 'ask') {
            const answer = `This is a test answer about \`${req.rel || '.'}\`. It explains what is there in a few words, with **bold** and \`code\`.\n\nA second paragraph keeps going for a while, so the stream can be watched.`
                /* "long" in the question: an answer taller than the view */
                + (/long/i.test(req.text) ? '\n\n' + Array.from({ length: 24 }, (_, i) => `**Part ${i + 1}.** This paragraph is here so the answer is longer than the view.`).join('\n\n') : '');
            const cut = fails ? Math.floor(answer.length * 0.4) : answer.length;
            let at = 0;
            const step = () => {
                const n = Math.min(cut, at + 6);
                this.emit(id, { t: 'text', text: answer.slice(at, n) });
                at = n;
                if (at < cut) {
                    later(60, step);
                } else {
                    this.finish(job, fails ? 'The AI stopped answering (connection lost).' : undefined);
                }
            };
            later(500, step);
            return;
        }
        later(400, async () => {
            if (/\bfolder\b/i.test(req.text)) {
                /* a test: "folder" makes an empty folder through the same checks as MakeFolder */
                const err = await this.makeFolder(job, path.join(req.rel, 'made-by-ai'));
                this.emit(id, { t: 'text', text: err ?? 'Made the folder made-by-ai.' });
                this.finish(job);
                return;
            }
            const targets = await this.fakeTargets(job);
            if (/\boutside\b/i.test(req.text)) {
                /* a test: reach for a file next to the node, which the checks must refuse */
                targets.unshift(path.join(path.dirname(job.node), 'outside-test.txt'));
            }
            if (!targets.length) {
                this.emit(id, { t: 'text', text: 'Nothing here to change.' });
                this.finish(job);
                return;
            }
            let k = 0;
            const next = async () => {
                if (job.ended) {
                    return;
                }
                if (k === targets.length) {
                    this.emit(id, { t: 'text', text: `Added one test line to ${k} file${k === 1 ? '' : 's'}.` });
                    this.finish(job);
                    return;
                }
                const abs = targets[k++];
                const err = await this.claim(job, abs);
                if (err) {
                    this.fail(job, err === 'outside' ? `Couldn't change \`${this.rel(job, abs)}\`: it is outside this ${job.req.file ? 'file' : 'folder'}.` : err);
                    return;
                }
                later(/\bslow\b/i.test(req.text) ? 5000 : 900, async () => {
                    const again = await this.claim(job, abs);
                    if (again) {
                        this.fail(job, again);
                        return;
                    }
                    if (fails && k === 2) {
                        this.fail(job, `Couldn't change \`${this.rel(job, abs)}\`: the test asked to fail here.`);
                        return;
                    }
                    const was = await fs.readFile(abs, 'utf8').catch(() => '');
                    await fs.writeFile(abs, `${was}${was && !was.endsWith('\n') ? '\n' : ''}sutide test change: ${req.text.split('\n')[0].slice(0, 60)}\n`);
                    await this.landed(job, abs);
                    later(300, next);
                });
            };
            void next();
        });
    }

    protected async fakeTargets(job: Job): Promise<string[]> {
        if (job.req.file) {
            return [job.node];
        }
        const names = await fs.readdir(job.node, { withFileTypes: true }).catch(() => [] as import('fs').Dirent[]);
        return names.filter(d => d.isFile() && !d.name.startsWith('.')).map(d => path.join(job.node, d.name)).sort().slice(0, 2);
    }
}

/** Lines added and removed from a to b (null: no file), by Myers' diff. */
export function lineDiff(a: string | null, b: string | null): { add: number; del: number } {
    const split = (s: string | null) => s === null || s === '' ? [] : s.replace(/\n$/, '').split('\n');
    let x = split(a), y = split(b);
    /* the same start and end cost nothing */
    let s = 0;
    while (s < x.length && s < y.length && x[s] === y[s]) {
        s++;
    }
    let e = 0;
    while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) {
        e++;
    }
    x = x.slice(s, x.length - e);
    y = y.slice(s, y.length - e);
    const n = x.length, m = y.length, max = n + m;
    if (!n || !m || max > 40000) {
        /* nothing in common to find (or too big to look): everything left is changed */
        return { add: m, del: n };
    }
    const v = new Int32Array(2 * max + 2), off = max + 1;
    for (let d = 0; d <= max; d++) {
        for (let k = -d; k <= d; k += 2) {
            let i = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
            let j = i - k;
            while (i < n && j < m && x[i] === y[j]) {
                i++;
                j++;
            }
            v[off + k] = i;
            if (i >= n && j >= m) {
                return { add: (d + m - n) / 2, del: (d - m + n) / 2 };
            }
        }
    }
    return { add: m, del: n };
}
