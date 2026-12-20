// *****************************************************************************
// The New view: a blank canvas for the next SutIDE experience.
// Build here. Styles live in ./new-view.css. The classic IDE is one switch away.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as React from '@theia/core/shared/react';
import '../../../src/browser/new-view/new-view.css';

export interface NewViewProps {
    shortcut: string;
}

export function NewView({ shortcut }: NewViewProps): React.ReactElement {
    return (
        <div className='sutide-new-view'>
            <div className='sutide-new-view-empty'>
                <div className='sutide-new-view-title'>SutIDE</div>
                <div className='sutide-new-view-hint'>
                    A blank canvas. Press <kbd>{shortcut}</kbd> to switch to the classic IDE.
                </div>
            </div>
        </div>
    );
}
