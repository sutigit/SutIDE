// *****************************************************************************
// Quitting with unsaved files asks once. SutIDE's own quit question covers every
// unsaved file, in the New view and in Classic tabs alike, so Theia's question is
// kept only for untitled tabs, which need Save As.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { CommonFrontendContribution, OnWillStopAction } from '@theia/core/lib/browser';

@injectable()
export class SutideCommonFrontendContribution extends CommonFrontendContribution {

    override onWillStop(): OnWillStopAction | undefined {
        return this.unsavedUntitledTabsCaptions().length ? super.onWillStop() : undefined;
    }
}
