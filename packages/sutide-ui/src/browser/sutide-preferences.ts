// *****************************************************************************
// SutIDE's own settings (Settings → SutIDE).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { PreferenceSchema } from '@theia/core/lib/common/preferences';

/** true: j moves up and k moves down (Ben's mapping). false: vim's usual j down, k up. */
export const SUTIDE_J_UP = 'sutide.keys.jMovesUp';

export const sutidePreferenceSchema: PreferenceSchema = {
    title: 'SutIDE',
    properties: {
        [SUTIDE_J_UP]: {
            type: 'boolean',
            default: true,
            description: 'In the New view (folder map, file list and vim), j moves up and k moves down. Turn off for vim\'s usual j down, k up.'
        }
    }
};
