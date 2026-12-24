// *****************************************************************************
// Short type labels for files, shown on cards and in the editor header.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const KINDS: Record<string, string> = {
    ts: 'TS', tsx: 'TSX', js: 'JS', jsx: 'JSX', mjs: 'JS', cjs: 'JS', json: 'JSON', jsonc: 'JSON', md: 'Markdown', mdx: 'MDX',
    yml: 'YAML', yaml: 'YAML', toml: 'TOML', css: 'CSS', scss: 'SCSS', less: 'LESS', html: 'HTML', svg: 'SVG', png: 'PNG',
    jpg: 'JPEG', jpeg: 'JPEG', gif: 'GIF', ico: 'Icon', icns: 'Icon', txt: 'Text', sh: 'Shell', zsh: 'Shell', py: 'Python',
    go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift', c: 'C', h: 'C', cpp: 'C++', lock: 'Lock', xml: 'XML',
    vue: 'Vue', svelte: 'Svelte', sql: 'SQL', env: 'Env', log: 'Log', pdf: 'PDF', zip: 'ZIP', wasm: 'WASM'
};
export function kindOf(name: string): string {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) {
        return name.startsWith('.') ? 'Config' : /^(Dockerfile|Makefile|LICENSE)$/i.test(name) ? name : 'File';
    }
    const ext = name.slice(dot + 1).toLowerCase();
    return KINDS[ext] ?? (ext.length <= 5 ? ext.toUpperCase() : 'File');
}
