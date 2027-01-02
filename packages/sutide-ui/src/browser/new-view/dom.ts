// *****************************************************************************
// Small helpers every part of the New view draws with.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text made safe to put in HTML, in an attribute too. */
export const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ENTITIES[c]);

/** The system asks for less motion: nothing glides. */
export const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** the slow, even curve of the glides between places */
export const SLOW = 'cubic-bezier(.45,0,.25,1)';

export const folderIcon = (cls = 'fo') => `<svg class="${cls}" width="15" height="15" viewBox="0 0 24 24" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>`;
export const fileIcon = (size = 14) => `<svg class="fi" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>`;
