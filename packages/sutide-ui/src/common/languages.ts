// *****************************************************************************
// A file's language from its name, for the node details (both sides use it).
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const LANG: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
    java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', groovy: 'Groovy', py: 'Python', go: 'Go', rs: 'Rust', rb: 'Ruby', php: 'PHP', cs: 'C#',
    c: 'C', h: 'C', cc: 'C++', cpp: 'C++', hpp: 'C++', cxx: 'C++', m: 'Objective-C', mm: 'Objective-C', swift: 'Swift', dart: 'Dart', lua: 'Lua',
    sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', pl: 'Perl', pm: 'Perl', cbl: 'COBOL', cob: 'COBOL', r: 'R', sql: 'SQL',
    md: 'Markdown', mdx: 'Markdown', json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', html: 'HTML', htm: 'HTML',
    css: 'CSS', scss: 'SCSS', sass: 'SCSS', less: 'Less', vue: 'Vue', svelte: 'Svelte', tf: 'Terraform', hcl: 'Terraform', proto: 'Protobuf',
    graphql: 'GraphQL', gql: 'GraphQL', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell', clj: 'Clojure', fs: 'F#', vb: 'Visual Basic',
    gradle: 'Gradle', ipynb: 'Jupyter', txt: 'Text'
};
const NAMED: Record<string, string> = { dockerfile: 'Dockerfile', makefile: 'Makefile', jenkinsfile: 'Groovy', gemfile: 'Ruby', rakefile: 'Ruby' };

export function languageOf(file: string): string {
    const base = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
    if (NAMED[base]) {
        return NAMED[base];
    }
    const dot = base.lastIndexOf('.');
    return dot > 0 ? LANG[base.slice(dot + 1)] ?? '' : '';
}
