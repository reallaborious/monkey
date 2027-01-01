// ==UserScript==
// @name         ChatGPT: Copy Reply 1.0.0
// @namespace    local.chatgpt.copy-reply
// @version      1.0.0
// @description  Adds a small Copy button under every reply in ChatGPT Dot chats. Copies the whole reply as Markdown, only when you click. Sends nothing anywhere.
// @author       reallaborious
// @match        https://chatgpt.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMxMGEzN2YiLz48cGF0aCBkPSJNMTkgMTVoMjZhNyA3IDAgMCAxIDcgN3YxNmE3IDcgMCAwIDEtNyA3SDMwbC0xMiA5di05YTcgNyAwIDAgMS02LTdWMjJhNyA3IDAgMCAxIDctN1oiIGZpbGw9IiNmZmYiLz48cGF0aCBkPSJNMjIgMjVoMjBNMjIgMzVoMTMiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzEwYTM3ZiIgc3Ryb2tlLXdpZHRoPSI0IiBzdHJva2UtbGluZWNhcD0icm91bmQiLz48L3N2Zz4=
// @run-at       document-idle
// @noframes
// @grant        GM_setClipboard
// @grant        GM_addStyle
// ==/UserScript==

(function () {
    'use strict';

    const BUBBLE = '.message-bubble';
    const STACK = '.message-content-stack';
    const BUTTON = 'vm-dot-copy';

    // Dot chats live under /dots. The whole site is matched because it navigates without reloads.
    const isDotPage = () => /^\/dots(\/|$)/.test(location.pathname);

    // ---------- rendered reply -> Markdown ----------

    const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DETAILS|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|UL)$/;
    const SKIP = 'button, svg, style, script, template, textarea, select, .sr-only, .' + BUTTON;
    const INLINE_CODE = '[data-markdown-copy="inline-code"], code';

    const isCodeBlock = (el) => el.tagName === 'PRE' || el.classList.contains('cm-editor');

    // Exact text of a code block: <br> and CodeMirror lines become newlines.
    function codeText(el) {
        let out = '';
        const walk = (node) => {
            if (node.nodeType === 3) { out += node.nodeValue; return; }
            if (node.nodeType !== 1 || node.matches('button, svg, style')) return;
            if (node.tagName === 'BR') { out += '\n'; return; }
            if (node.classList.contains('cm-line') && node.previousElementSibling && !out.endsWith('\n')) out += '\n';
            node.childNodes.forEach(walk);
        };
        walk(el);
        return out.replace(/\n$/, '');
    }

    const longestRun = (s) => Math.max(0, ...(s.match(/`+/g) || []).map((run) => run.length));

    function codeLanguage(pre, body) {
        const tagged = (body.matches('[class*="language-"]') ? body : body.querySelector('[class*="language-"]'));
        const fromClass = tagged && tagged.className.match(/language-([\w+#.-]+)/);
        if (fromClass) return fromClass[1];
        const fromData = body.getAttribute('data-language') || pre.getAttribute('data-language');
        if (fromData) return fromData;
        if (body === pre) return '';
        // Header label above the code, e.g. "Python".
        const header = pre.cloneNode(true);
        header.querySelectorAll('code, .cm-editor, .cm-content, button, svg, style').forEach((n) => n.remove());
        const label = header.textContent.trim();
        return /^[A-Za-z][A-Za-z0-9+#.-]{0,19}$/.test(label) ? label.toLowerCase() : '';
    }

    function codeBlock(pre) {
        const body = pre.querySelector('.cm-content') || pre.querySelector('code') || pre;
        const text = codeText(body);
        const fence = '`'.repeat(Math.max(3, longestRun(text) + 1));
        return fence + codeLanguage(pre, body) + '\n' + text + '\n' + fence;
    }

    function inlineCode(el) {
        const text = el.textContent;
        const fence = '`'.repeat(longestRun(text) + 1);
        const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
        return fence + pad + text + pad + fence;
    }

    // Markdown markers must hug the text, so surrounding spaces stay outside them.
    function wrap(text, mark) {
        const [, before, core, after] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return core ? before + mark + core + mark + after : text;
    }

    function inline(node) {
        if (node.nodeType === 3) {
            const space = node.parentElement ? getComputedStyle(node.parentElement).whiteSpace : '';
            if (/^(pre|break-spaces)/.test(space)) return node.nodeValue;
            return node.nodeValue.replace(/[ \t\r\n]+/g, ' ');
        }
        if (node.nodeType !== 1) return '';
        const el = node;
        const math = el.matches('.katex, .katex-display') && el.querySelector('annotation[encoding="application/x-tex"]');
        if (math) {
            const tex = math.textContent.trim();
            return el.matches('.katex-display') ? '\n$$\n' + tex + '\n$$\n' : '$' + tex + '$';
        }
        if (el.matches(INLINE_CODE)) return inlineCode(el);
        if (el.matches(SKIP)) return '';
        if (el.tagName === 'BR') return '\n';
        if (el.tagName === 'IMG') {
            const alt = el.getAttribute('alt') || '';
            return /^https?:/.test(el.src) ? '![' + alt + '](' + el.src + ')' : alt;
        }
        if (el.tagName === 'INPUT') return el.type === 'checkbox' ? (el.checked ? '[x] ' : '[ ] ') : '';

        const text = [...el.childNodes].map(inline).join('');
        if (el.tagName === 'STRONG' || el.tagName === 'B') return wrap(text, '**');
        if (el.tagName === 'EM' || el.tagName === 'I') return wrap(text, '*');
        if (el.tagName === 'DEL' || el.tagName === 'S') return wrap(text, '~~');
        if (el.tagName === 'A' && /^(https?|mailto):/.test(el.href)) {
            const label = text.trim();
            if (!label) return '';
            return label === el.getAttribute('href') ? label : '[' + label + '](' + el.href + ')';
        }
        return text;
    }

    const tidy = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/^\n+|\s+$/g, '').replace(/^[ \t]+/, '');

    function list(el) {
        let number = el.tagName === 'OL' ? Number(el.getAttribute('start') || 1) : 0;
        return [...el.children].filter((li) => li.tagName === 'LI').map((li) => {
            const marker = el.tagName === 'OL' ? (number++) + '. ' : '- ';
            const loose = li.querySelectorAll(':scope > p').length > 1;
            const body = blocks(li).join(loose ? '\n\n' : '\n');
            return marker + body.replace(/\n(?=.)/g, '\n' + ' '.repeat(marker.length));
        }).join('\n');
    }

    function table(el) {
        const rows = [...el.querySelectorAll('tr')].map((tr) => [...tr.children].map(
            (cell) => tidy(inline(cell)).replace(/\|/g, '\\|').replace(/\n/g, '<br>')));
        if (!rows.length) return '';
        const line = (cells) => '| ' + cells.join(' | ') + ' |';
        return [line(rows[0]), line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n');
    }

    function block(el) {
        if (isCodeBlock(el)) return [codeBlock(el)];
        if (el.tagName === 'UL' || el.tagName === 'OL') return [list(el)];
        if (el.tagName === 'TABLE') return [table(el)];
        if (el.tagName === 'HR') return ['---'];
        if (/^H[1-6]$/.test(el.tagName)) return ['#'.repeat(Number(el.tagName[1])) + ' ' + tidy(inline(el))];
        if (el.tagName === 'BLOCKQUOTE') {
            return [blocks(el).join('\n\n').split('\n').map((l) => (l ? '> ' + l : '>')).join('\n')];
        }
        return blocks(el);
    }

    // The children of an element as a list of Markdown blocks.
    function blocks(el) {
        const out = [];
        let run = '';
        const flush = () => {
            const text = tidy(run);
            if (text) out.push(text);
            run = '';
        };
        el.childNodes.forEach((child) => {
            const isElement = child.nodeType === 1;
            if (isElement && child.matches('.katex, .katex-display, [data-markdown-copy="inline-code"]')) {
                run += inline(child);
            } else if (isElement && (BLOCK.test(child.tagName) || isCodeBlock(child))) {
                if (child.matches(SKIP)) return;
                flush();
                out.push(...block(child).filter(Boolean));
            } else {
                run += inline(child);
            }
        });
        flush();
        return out;
    }

    // ---------- buttons ----------

    // Outermost bubbles only: the rendered Markdown nests more .message-bubble elements.
    const outerBubbles = (unit) => (unit.matches(BUBBLE) ? [unit]
        : [...unit.querySelectorAll(BUBBLE)].filter((b) => {
            const parent = b.parentElement.closest(BUBBLE);
            return !parent || !unit.contains(parent);
        }));

    const replyMarkdown = (unit) => outerBubbles(unit).map((b) => blocks(b).join('\n\n')).filter(Boolean).join('\n\n');

    // One unit per message: its content stack, or the bare bubble.
    function messageUnits() {
        const units = new Set();
        document.querySelectorAll(BUBBLE).forEach((bubble) => {
            if (bubble.parentElement.closest(BUBBLE)) return;
            units.add(bubble.closest(STACK) || bubble);
        });
        return [...units];
    }

    // The closest element that holds more than one message: the conversation column.
    function column(unit, units) {
        for (let el = unit.parentElement; el && el !== document.body; el = el.parentElement) {
            if (units.some((other) => other !== unit && el.contains(other))) return el;
        }
        return unit.closest('main') || document.body;
    }

    // Your own messages sit on the right of the column, Dot's replies on the left.
    function isOwnMessage(unit, units) {
        const tagged = unit.closest('[data-message-author-role]');
        if (tagged) return tagged.getAttribute('data-message-author-role') === 'user';
        const bubble = outerBubbles(unit)[0].getBoundingClientRect();
        const frame = column(unit, units).getBoundingClientRect();
        return bubble.left + bubble.width / 2 > frame.left + frame.width / 2 + 8;
    }

    const ICONS = {
        copy: 'M9 9h10v11H9zM5 15V4h10',
        done: 'M5 12.5l4.5 4.5L19 7.5',
        fail: 'M7 7l10 10M17 7L7 17',
    };
    const LABELS = { copy: 'Copy reply', done: 'Copied', fail: 'Copy failed' };

    function show(button, state) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', ICONS[state]);
        svg.appendChild(path);
        button.replaceChildren(svg);
        button.dataset.state = state;
        button.title = LABELS[state];
        button.setAttribute('aria-label', LABELS[state]);
    }

    const owners = new WeakMap(); // button -> message unit
    const buttons = new WeakMap(); // message unit -> button

    function makeButton(unit) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = BUTTON;
        show(button, 'copy');
        let timer = 0;
        button.addEventListener('click', (event) => {
            if (!event.isTrusted) return; // a real click only, never a scripted one
            event.preventDefault();
            event.stopPropagation();
            let state = 'fail';
            try {
                const text = replyMarkdown(unit);
                if (text) {
                    GM_setClipboard(text, 'text/plain');
                    state = 'done';
                }
            } catch (error) {
                console.error('[ChatGPT: Copy Reply]', error);
            }
            show(button, state);
            clearTimeout(timer);
            timer = setTimeout(() => show(button, 'copy'), 1500);
        });
        owners.set(button, unit);
        buttons.set(unit, button);
        return button;
    }

    // A stack keeps the button as its last row; a bare bubble gets it right after itself.
    function place(unit, button) {
        if (unit.matches(STACK)) {
            if (button.parentElement !== unit || button.nextElementSibling) unit.appendChild(button);
        } else if (unit.nextElementSibling !== button) {
            unit.after(button);
        }
    }

    function scan() {
        const units = isDotPage() ? messageUnits() : [];
        const wanted = new Set();
        units.forEach((unit) => {
            const size = outerBubbles(unit)[0].getBoundingClientRect();
            if (!size.width || isOwnMessage(unit, units)) return;
            const button = buttons.get(unit) || makeButton(unit);
            place(unit, button);
            wanted.add(button);
        });
        document.querySelectorAll('.' + BUTTON).forEach((button) => {
            // Also drops copies the page may have cloned together with a message.
            if (!wanted.has(button) || !owners.has(button)) button.remove();
        });
    }

    // currentColor follows the page theme, light or dark.
    GM_addStyle(`
        .${BUTTON} { display: inline-flex; align-items: center; justify-content: center; align-self: flex-start;
            flex: 0 0 auto; width: 28px; height: 28px; margin: 2px 0 0; padding: 0; border: 0; border-radius: 8px;
            background: transparent; color: inherit; opacity: .55; cursor: pointer; }
        .${BUTTON}:hover, .${BUTTON}:focus-visible, .${BUTTON}[data-state="done"] { opacity: 1;
            background: color-mix(in srgb, currentColor 10%, transparent); }
        .${BUTTON} svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2;
            stroke-linecap: round; stroke-linejoin: round; }
    `);

    // At most one scan per 150 ms: streamed replies change the DOM constantly.
    let queued = false;
    const schedule = () => {
        if (queued) return;
        queued = true;
        setTimeout(() => { queued = false; scan(); }, 150);
    };
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('popstate', schedule);
    scan();
})();
