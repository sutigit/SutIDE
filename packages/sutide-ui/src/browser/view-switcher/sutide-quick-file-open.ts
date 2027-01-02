// *****************************************************************************
// ⌘P in the New view: the picked file opens in SutIDE's own views (a jump, so ⌃O
// comes back), not in the Classic layout. Ignored files stay out of the list.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { QuickFileOpenService } from '@theia/file-search/lib/browser/quick-file-open';
import { SutideViewService } from './sutide-view-service.js';
import { FolderMapView } from '../new-view/folder-map-view.js';

@injectable()
export class SutideQuickFileOpen extends QuickFileOpenService {

    @inject(SutideViewService) protected readonly viewService: SutideViewService;
    @inject(FolderMapView) protected readonly folderMap: FolderMapView;

    override openFile(uri: URI): void {
        if (this.viewService.mode !== 'new') {
            super.openFile(uri);
            return;
        }
        /* "file.ts:42" goes into the code at that line */
        const start = this.filterAndRange.range?.start;
        this.folderMap.openFound(uri, start && { line: start.line + 1, column: start.character + 1 });
    }
}
