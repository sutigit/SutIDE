// *****************************************************************************
// SutIDE's own settings (Settings → SutIDE).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { PreferenceSchema } from '@theia/core/lib/common/preferences';

/** true: j moves up and k moves down (Ben's mapping). false: vim's usual j down, k up. */
export const SUTIDE_J_UP = 'sutide.keys.jMovesUp';

export const SUTIDE_AI_PROVIDER = 'sutide.ai.provider';
export const SUTIDE_AI_MODEL = 'sutide.ai.model';
export const SUTIDE_AI_EFFORT = 'sutide.ai.effort';
/** files and folders the project's .gitignore leaves out: shown on the map or not */
export const SUTIDE_SHOW_IGNORED = 'sutide.map.showIgnoredFiles';
/** how many nodes the AI works on at once (⌘I on nodes); more wait their turn */
export const SUTIDE_NODE_JOBS = 'sutide.ai.nodeJobsAtOnce';

export const sutidePreferenceSchema: PreferenceSchema = {
    title: 'SutIDE',
    properties: {
        [SUTIDE_J_UP]: {
            type: 'boolean',
            default: true,
            description: 'In the New view (folder map, file list and vim), j moves up and k moves down. Turn off for vim\'s usual j down, k up.'
        },
        [SUTIDE_SHOW_IGNORED]: {
            type: 'boolean',
            default: false,
            description: 'Show the files and folders the project\'s .gitignore leaves out (node_modules, build output…) in the Atlas, Folder View and File View.'
        },
        [SUTIDE_AI_PROVIDER]: {
            type: 'string',
            enum: ['claude', 'claude-code', 'fake'],
            enumDescriptions: [
                'Claude, through the Claude API (needs an API key: run "SutIDE: Set Claude API Key")',
                'Claude, through the Claude Code installed and signed in on this computer (uses your Claude plan; for your own use only)',
                'Canned answers, for testing SutIDE itself'
            ],
            default: 'claude',
            description: 'Where ⌘I Code mode gets its code from.'
        },
        [SUTIDE_AI_MODEL]: {
            type: 'string',
            default: 'claude-opus-5-6',
            description: 'Claude model for ⌘I Code mode, e.g. claude-opus-5-6 or claude-sonnet-5-6.'
        },
        [SUTIDE_AI_EFFORT]: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh', 'max'],
            default: 'medium',
            description: 'How hard the model thinks before writing code. Lower is faster.'
        },
        [SUTIDE_NODE_JOBS]: {
            type: 'number',
            minimum: 1,
            maximum: 10,
            default: 3,
            description: 'How many nodes the AI works on at the same time (⌘I on nodes). They share your Claude plan; more wait their turn.'
        }
    }
};
