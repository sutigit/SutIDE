// *****************************************************************************
// The AI on a node (⌘I on a folder or file in the Atlas, the Folder View and the
// File View tree): one job at a time per node, many nodes at once. Ask reads and
// answers; Code changes files inside its node, and only what was asked for.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_NODE_AI_PATH = '/services/sutide-node-ai';

export type NodeAiMode = 'code' | 'ask';

export interface NodeJobSend {
    /** one id per job (a message on a node) */
    jobId: string;
    /** 'fake' gives canned answers and small test edits; anything else uses Claude Code */
    provider: string;
    model: string;
    effort: string;
    /** the project folder (absolute) */
    cwd: string;
    /** the node, from the project folder ('' is the project folder itself) */
    rel: string;
    file: boolean;
    mode: NodeAiMode;
    text: string;
    /** Claude Code's session of this node's chat, to go on with it */
    session?: string;
}

export type NodeJobEvent =
    | { t: 'session'; id: string }
    | { t: 'text'; text: string }
    /** a file the job is changing (`working`) or has changed (`done`, with its lines added and removed since the first AI change this session) */
    /* add / del: this job's change to the file; total*: since the AI first changed it this session (the node's numbers) */
    | { t: 'file'; path: string; state: 'working' | 'done' | 'dropped'; add?: number; del?: number; totalAdd?: number; totalDel?: number }
    | { t: 'done'; error?: string; stopped?: boolean };

export const SutideNodeAiServer = Symbol('SutideNodeAiServer');
export interface SutideNodeAiServer {
    send(req: NodeJobSend): Promise<void>;
    /** stops the job; what it already changed stays */
    stop(jobId: string): Promise<void>;
}

export const SutideNodeAiClient = Symbol('SutideNodeAiClient');
export interface SutideNodeAiClient {
    onNodeJobEvent(jobId: string, event: NodeJobEvent): void;
    /** files (from the project folder) with unsaved edits in SutIDE: a job never writes over them */
    unsavedFiles(): Promise<string[]>;
}
