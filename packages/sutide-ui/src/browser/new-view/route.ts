// *****************************************************************************
// The one route shape the New view draws: a thin bracket with rounded elbows.
// Out of the source horizontally, along a vertical spine, into the target
// horizontally. Used by the folder map and the open file's connector.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Path data from (x1, y1) to (x2, y2), turning at spine x `sx` with corner radius `r`. */
export function elbow(x1: number, y1: number, sx: number, x2: number, y2: number, r = 10): string {
    const dy = y2 - y1;
    if (Math.abs(dy) < 0.5) {
        return `M${x1} ${y1}H${x2}`;
    }
    const k = Math.min(r, Math.abs(dy) / 2, Math.abs(sx - x1), Math.abs(x2 - sx));
    const s = Math.sign(dy);
    return `M${x1} ${y1}H${sx - k}Q${sx} ${y1} ${sx} ${y1 + s * k}V${y2 - s * k}Q${sx} ${y2} ${sx + k} ${y2}H${x2}`;
}
