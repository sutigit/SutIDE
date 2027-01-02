// *****************************************************************************
// The view button, always in the top-right corner: "Classic IDE" in SutIDE, a glowing "SutIDE" in the classic view.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as React from '@theia/core/shared/react';
import { SutideViewMode, SutideViewService } from './sutide-view-service.js';

export interface ViewSwitcherProps {
    service: SutideViewService;
    shortcut: string;
}

export function ViewSwitcher({ service, shortcut }: ViewSwitcherProps): React.ReactElement {
    const [mode, setMode] = React.useState<SutideViewMode>(service.mode);
    React.useEffect(() => {
        const disposable = service.onDidChangeMode(setMode);
        return () => disposable.dispose();
    }, [service]);

    /* one button: it names the other view. In the classic view it glows, calling you back to SutIDE. */
    const classic = mode === 'classic';
    const label = classic ? 'SutIDE' : 'Classic IDE';
    return (
        <button
            className={'sutide-switch' + (classic ? ' glow' : '')}
            onClick={() => service.toggle()}
            title={`Open ${label} (${shortcut})`}
        >
            {label}
        </button>
    );
}
