// *****************************************************************************
// Floating Classic / New segmented switch, always visible in the top-right corner.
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

    const option = (value: SutideViewMode, label: string) => (
        <button
            className={'sutide-switch-option' + (mode === value ? ' active' : '')}
            onClick={() => service.mode = value}
            title={`${label} view (${shortcut} to toggle)`}
        >
            {label}
        </button>
    );

    return (
        <div className='sutide-switch' role='group' aria-label='SutIDE view'>
            {option('new', 'New')}
            {option('classic', 'Classic')}
        </div>
    );
}
