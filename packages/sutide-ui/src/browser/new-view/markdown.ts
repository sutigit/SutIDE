// *****************************************************************************
// One Markdown renderer for every AI answer: the ⌘L chat, the node box and the
// in-file ⌘I Ask card. Fenced code (with Copy), tables, headings, lists, bold,
// italic and inline code. An unclosed fence renders as code while streaming.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Markdown for answers: fenced code (with Copy), headings, lists, bold, italic, inline code. Unclosed fences render as code while streaming. */
export function md(t: string): string {
    const out: string[] = [];
    /* code spans first, set aside, so * and ** inside them stay as written */
    const inl = (x: string) => {
        const spans: string[] = [];
        return esc(x).replace(/`([^`]+)`/g, (_, c: string) => `\u0001${spans.push(c) - 1}\u0001`)
            .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>')
            .replace(/\u0001(\d+)\u0001/g, (_, n: string) => `<code>${spans[+n]}</code>`);
    };
    const LI = /^\s*([-*+]|\d+[.)])\s+/;
    const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    const lines = t.split('\n');
    let para: string[] = [], list: { ol: boolean; items: string[] } | undefined;
    const flush = () => {
        if (para.length) {
            out.push(`<p>${inl(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
            para = [];
        }
        if (list) {
            out.push(`<${list.ol ? 'ol' : 'ul'}>${list.items.map(x => `<li>${inl(x)}</li>`).join('')}</${list.ol ? 'ol' : 'ul'}>`);
            list = undefined;
        }
    };
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const fence = /^(\s*)(```+|~~~+)/.exec(l);
        if (fence) {
            /* a code block, also one indented inside a list */
            flush();
            const code: string[] = [], pad = fence[1].length;
            for (i++; i < lines.length && !new RegExp(`^\\s*${fence[2][0]}{${fence[2].length},}\\s*$`).test(lines[i]); i++) {
                code.push(lines[i].slice(Math.min(pad, /^\s*/.exec(lines[i])![0].length)));
            }
            out.push(`<pre><button class="ch-cpy" type="button" data-a="copycode">Copy</button><code>${esc(code.join('\n'))}</code></pre>`);
            continue;
        }
        if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
            flush();
            const head = cells(l), rows: string[][] = [];
            for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
                rows.push(cells(lines[i]));
            }
            i--;
            out.push(`<div class="ch-tbl"><table><thead><tr>${head.map(c => `<th>${inl(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inl(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
            continue;
        }
        if (!l.trim()) {
            flush();
        } else if (/^#{1,6}\s/.test(l)) {
            flush();
            out.push(`<p class="ch-h">${inl(l.replace(/^#+\s*/, ''))}</p>`);
        } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
            flush();
            out.push('<hr>');
        } else if (LI.test(l)) {
            if (para.length) {
                flush();
            }
            const ol = /^\s*\d/.test(l);
            if (list && list.ol !== ol && !/^\s{2,}/.test(l)) {
                flush();
            }
            list ??= { ol, items: [] };
            list.items.push(l.replace(LI, ''));
        } else if (list && /^\s+\S/.test(l)) {
            list.items[list.items.length - 1] += ' ' + l.trim();
        } else {
            if (list) {
                flush();
            }
            para.push(l.replace(/^>\s?/, ''));
        }
    }
    flush();
    return out.join('');
}
