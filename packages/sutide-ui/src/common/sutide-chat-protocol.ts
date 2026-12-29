// *****************************************************************************
// The AI chat (⌘L): the frontend's drawer talks to a backend that runs the
// Claude Code signed in on this computer with read-only tools, and reads the
// focused item's details from disk and git.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_CHAT_PATH = '/services/sutide-chat';

export interface ChatImage { mediaType: string; data: string }

export interface ChatSend {
    /** the chat this turn belongs to; one Claude Code process per chat */
    chatId: string;
    /** 'fake' gives canned answers, for tests; anything else uses Claude Code */
    provider: string;
    model: string;
    effort: string;
    /** the project folder (absolute); the tools read from here */
    cwd: string;
    /** Claude Code's session to continue, from an earlier `session` event */
    session?: string;
    /** what the user typed, with where they are and attached text files folded in */
    text: string;
    images?: ChatImage[];
}

export type ChatEvent =
    | { t: 'session'; id: string }
    | { t: 'think'; on: boolean }
    /** a piece of the model's thinking summary */
    | { t: 'thought'; text: string }
    /** the model's plan for this answer, whole, each time it changes */
    | { t: 'plan'; items: PlanItem[] }
    | { t: 'text'; text: string }
    | { t: 'tool'; id: string; name: string; arg: string }
    | { t: 'toolResult'; id: string; text: string; error?: boolean }
    /** a tool waits for the user's answer (permission card) */
    | { t: 'ask'; req: string; id: string; name: string; arg: string }
    | { t: 'done'; error?: string };

export interface PlanItem { text: string; state: 'todo' | 'doing' | 'done' }

export interface StatDetails { file: boolean; size: number; mtime: number; language: string }
export interface TallyDetails { folders: number; files: number; languages: [string, number][] }
export interface GitDetails {
    repo: boolean;
    /** false: the file is not in git yet */
    tracked: boolean;
    last?: { when: number; who: string };
    /** commits on each of the last 30 days, oldest first */
    activity?: number[];
}

export const SutideChatServer = Symbol('SutideChatServer');
export interface SutideChatServer {
    send(req: ChatSend): Promise<void>;
    stop(chatId: string): Promise<void>;
    /** the answer to an `ask` event */
    answer(chatId: string, req: string, allow: boolean): Promise<void>;
    /** a chat was deleted: its process can go */
    forget(chatId: string): Promise<void>;
    stat(root: string, rel: string): Promise<StatDetails | undefined>;
    /** folders, files and languages in a folder's whole subtree; a newer call with the same `slot` cancels it */
    tally(root: string, rel: string, slot: string): Promise<TallyDetails | undefined>;
    git(root: string, rel: string, file: boolean): Promise<GitDetails>;
}

export const SutideChatClient = Symbol('SutideChatClient');
export interface SutideChatClient {
    onChatEvent(chatId: string, event: ChatEvent): void;
}
