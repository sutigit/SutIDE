// *****************************************************************************
// ⌘I Code mode: the frontend asks the backend for code; the backend holds the
// API key (never sent back to the frontend) and talks to the model.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_AI_PATH = '/services/sutide-ai';

export type CodeKind = 'write' | 'line' | 'selection';

export interface CodeRequest {
    id: string;
    /** 'claude' (API key), 'claude-code' (the Claude Code signed in on this Mac) or 'fake' (canned answers, for tests) */
    provider: string;
    model: string;
    effort: string;
    path: string;
    language: string;
    kind: CodeKind;
    /** the file split around the target lines */
    before: string;
    target: string;
    after: string;
    /** what to do (each line is one step), or the question in Ask mode */
    prompt: string;
    /** 'ask' answers a question about the target in Markdown; 'code' (default) returns code */
    mode?: AiMode;
    /** in Code mode: the answer Ask mode just gave about these lines */
    answer?: string;
    /** the project root: the engine may read around in it (read only) */
    cwd?: string;
}

export type AiMode = 'code' | 'ask' | 'name';

/** ⌘M: a name for a new marker, from the node it goes on */
export interface MarkerNameRequest {
    provider: string;
    model: string;
    /** the node's path in the project ('' for the root) */
    path: string;
    dir: boolean;
    /** a folder's first children, for context */
    children: string[];
    /** the markers already in use */
    taken: string[];
}

export const SutideAiServer = Symbol('SutideAiServer');
export interface SutideAiServer {
    hasKey(): Promise<boolean>;
    /** stores the key on this computer; rejects with a message if it can't */
    setKey(key: string): Promise<void>;
    clearKey(): Promise<void>;
    /** starts streaming; chunks and the end arrive on the client */
    generate(request: CodeRequest): Promise<void>;
    cancel(id: string): Promise<void>;
    /** gets a provider ready ahead of a request (starts Claude Code while the prompt is typed) */
    warm(provider: string, model: string, effort: string, mode?: AiMode, cwd?: string): Promise<void>;
    /** a short name for a new marker; undefined when there is none (no sign-in, an error, too slow) */
    suggestMarkerName(request: MarkerNameRequest): Promise<string | undefined>;
}

export const SutideAiClient = Symbol('SutideAiClient');
export interface SutideAiClient {
    onChunk(id: string, text: string): void;
    onDone(id: string, error?: string): void;
}
