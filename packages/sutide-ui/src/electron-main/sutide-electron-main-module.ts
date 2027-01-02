// *****************************************************************************
// SutIDE's window on macOS: no grey system title bar. The window buttons sit on
// a strip the app paints in its own background colour (see .sutide-titlebar).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule, injectable } from '@theia/core/shared/inversify';
import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';

/** the strip's height in the page (28 px, as the system bar was); the buttons are centred on it */
export const SUTIDE_TITLE_H = 28;

@injectable()
export class SutideElectronMainApplication extends ElectronMainApplication {
    protected override getDefaultOptions(): TheiaBrowserWindowOptions {
        const options = super.getDefaultOptions();
        if (process.platform !== 'darwin') {
            return options;
        }
        return { ...options, titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: (SUTIDE_TITLE_H - 16) / 2 } };
    }
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(SutideElectronMainApplication).toSelf().inSingletonScope();
    rebind(ElectronMainApplication).toService(SutideElectronMainApplication);
});
