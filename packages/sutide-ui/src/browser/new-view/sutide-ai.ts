// *****************************************************************************
// Frontend side of ⌘I Code mode's model calls: settings, the API key prompt,
// and the stream coming back from the backend.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { QuickInputService } from '@theia/core/lib/common/quick-pick-service';
import { CodeRequest, SutideAiClient, SutideAiServer, AiMode } from '../../common/sutide-ai-protocol.js';
import { SUTIDE_AI_EFFORT, SUTIDE_AI_MODEL, SUTIDE_AI_PROVIDER } from '../sutide-preferences.js';

@injectable()
export class SutideAiClientImpl implements SutideAiClient {
    protected readonly chunkEmitter = new Emitter<{ id: string; text: string }>();
    readonly onDidChunk: Event<{ id: string; text: string }> = this.chunkEmitter.event;
    protected readonly doneEmitter = new Emitter<{ id: string; error?: string }>();
    readonly onDidFinish: Event<{ id: string; error?: string }> = this.doneEmitter.event;

    onChunk(id: string, text: string): void {
        this.chunkEmitter.fire({ id, text });
    }
    onDone(id: string, error?: string): void {
        this.doneEmitter.fire({ id, error });
    }
}

export type AiRequest = Omit<CodeRequest, 'provider' | 'model' | 'effort'>;

@injectable()
export class SutideAi {

    @inject(SutideAiServer) protected readonly server: SutideAiServer;
    @inject(SutideAiClientImpl) readonly client: SutideAiClientImpl;
    @inject(PreferenceService) protected readonly preferences: PreferenceService;
    @inject(QuickInputService) protected readonly quickInput: QuickInputService;

    get provider(): string {
        return this.preferences.get<string>(SUTIDE_AI_PROVIDER) ?? 'claude';
    }

    /** Is there something to generate with? Asks for the key once if not. */
    async ready(): Promise<boolean> {
        if (this.provider !== 'claude' || await this.server.hasKey()) {
            return true;
        }
        return this.askForKey('⌘I needs a Claude API key. Paste it here; it stays on this Mac.');
    }

    /** The key goes straight to the backend, which keeps it in the keychain. */
    async askForKey(title = 'Claude API key for ⌘I Code mode'): Promise<boolean> {
        const key = await this.quickInput.input({
            title,
            prompt: 'Saved in your macOS keychain. Get a key at platform.claude.com → API keys.',
            placeHolder: 'sk-ant-…',
            password: true,
            ignoreFocusLost: true,
            validateInput: async v => (!v.trim() || /^[A-Za-z0-9_-]{20,300}$/.test(v.trim())) ? undefined : 'That does not look like an API key'
        });
        if (!key?.trim()) {
            return false;
        }
        try {
            await this.server.setKey(key.trim());
            return true;
        } catch (e) {
            await this.quickInput.input({ title: 'Could not save the key', prompt: String((e as Error)?.message ?? e), placeHolder: 'Press Enter' });
            return false;
        }
    }

    clearKey(): Promise<void> {
        return this.server.clearKey();
    }

    protected get model(): string {
        return this.preferences.get<string>(SUTIDE_AI_MODEL) ?? 'claude-opus-5-6';
    }

    protected get effort(): string {
        return this.preferences.get<string>(SUTIDE_AI_EFFORT) ?? 'medium';
    }

    /** Lets the provider get ready while the prompt is typed. */
    warm(mode: AiMode = 'code', cwd?: string): void {
        this.server.warm(this.provider, this.model, this.effort, mode, cwd).catch(() => { });
    }

    generate(req: AiRequest): Promise<void> {
        return this.server.generate({ ...req, provider: this.provider, model: this.model, effort: this.effort });
    }

    /** ⌘M: a name for a new marker. Never asks for a key and never throws: undefined when there is none. */
    suggestMarkerName(path: string, dir: boolean, children: string[], taken: string[]): Promise<string | undefined> {
        return this.server.suggestMarkerName({ provider: this.provider, model: this.model, path, dir, children, taken }).catch(() => undefined);
    }

    /** Gets the provider ready for a marker name while the picker is open. */
    warmMarkerName(): void {
        this.server.warm(this.provider, this.model, 'low', 'name').catch(() => { });
    }

    cancel(id: string): Promise<void> {
        return this.server.cancel(id);
    }
}
