// ==UserScript==
// @name         Gemini: Markdown Fix 1.2.1
// @namespace    local.gemini.mdfix
// @version      1.2.1
// @description  Wraps long lines and renders **bold**, *italic*, `code` markers in Gemini "Markdown" code blocks.
// @author       reallaborious
// @match        https://gemini.google.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PGRlZnM+PGxpbmVhckdyYWRpZW50IGlkPSJnIiB4MT0iMCIgeTE9IjEiIHgyPSIxIiB5Mj0iMCI+PHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjNDI4NWY0Ii8+PHN0b3Agb2Zmc2V0PSIuNTUiIHN0b3AtY29sb3I9IiM5YjcyY2IiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiNkOTY1NzAiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48cmVjdCB3aWR0aD0iNjQiIGhlaWdodD0iNjQiIHJ4PSIxNCIgZmlsbD0idXJsKCNnKSIvPjxwYXRoIGQ9Ik0zMiAxMGMxLjYgMTIuNCA5LjYgMjAuNCAyMiAyMi0xMi40IDEuNi0yMC40IDkuNi0yMiAyMi0xLjYtMTIuNC05LjYtMjAuNC0yMi0yMiAxMi40LTEuNiAyMC40LTkuNiAyMi0yMnoiIGZpbGw9IiNmZmYiLz48L3N2Zz4K
// @run-at       document-idle
// @grant        GM_addStyle
// ==/UserScript==

(function () {
  'use strict';

  const BLOCK_CLASS = 'vm-md-fix';
  const WRAP_CLASS = 'vm-md-wrap';
  const LANGS = ['markdown', 'md', 'text', 'plaintext', 'plain text', 'txt'];
  const DEBUG = true; // logs to DevTools console; set false when working

  const log = (...a) => DEBUG && console.log('[mdfix]', ...a);

  const RULES = [
    ['.hljs-strong', ['**', '__']],
    ['.hljs-emphasis', ['*', '_']],
    ['.hljs-code', ['`']],
  ];

  const CSS = `
    .${WRAP_CLASS},
    .${BLOCK_CLASS} pre,
    .${BLOCK_CLASS} code {
      min-width: 0 !important;
      white-space: pre-wrap !important;
      overflow-wrap: anywhere !important;
      word-break: normal !important;
      overflow-x: hidden !important;
      max-width: 100% !important;
      font-family: "Google Sans Text", "Google Sans", Roboto, Arial, sans-serif !important;
      font-size: 14px;
      line-height: 1.6;
    }
    .${BLOCK_CLASS} .hljs-strong { font-weight: 700 !important; }
    .${BLOCK_CLASS} .hljs-emphasis { font-style: italic !important; }
    .${BLOCK_CLASS} .hljs-code {
      font-family: "Roboto Mono", monospace !important;
      background: rgba(128, 128, 128, 0.25);
      border-radius: 4px;
      padding: 0 4px;
    }
  `;

  function addStyle(css) {
    try {
      if (typeof GM_addStyle === 'function') {
        GM_addStyle(css);
        return;
      }
    } catch (e) {
      log('GM_addStyle failed', e);
    }
    const s = document.createElement('style');
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
  }

  addStyle(CSS);
  console.log('[mdfix] loaded v1.2.0');

  // Walk up from <code> to the nearest ancestor holding a block header; return {container, isMd}.
  function findBlock(codeEl) {
    let node = codeEl.parentElement;
    for (let i = 0; i < 10 && node; i++, node = node.parentElement) {
      const decos = node.querySelectorAll('.code-block-decoration');
      if (decos.length > 1) return null; // climbed past this block
      if (!decos.length) continue;
      const deco = decos[0];
      const isMd = [...deco.querySelectorAll('span')].some((s) =>
        LANGS.includes(s.textContent.trim().toLowerCase())
      );
      return { container: node, isMd };
    }
    return null;
  }

  function stripMarkers(el, markers) {
    const full = el.textContent;
    const m = markers.find(
      (k) => full.length > 2 * k.length && full.startsWith(k) && full.endsWith(k)
    );
    if (!m) return;

    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    if (!nodes.length) return;

    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (!first.nodeValue.startsWith(m) || !last.nodeValue.endsWith(m)) return;

    first.nodeValue = first.nodeValue.slice(m.length);
    last.nodeValue = last.nodeValue.slice(0, last.nodeValue.length - m.length);
  }

  function process() {
    const codes = document.querySelectorAll('pre code, code.code-container, code[data-test-id="code-content"]');
    log('code elements:', codes.length);
    codes.forEach((code) => {
      const block = findBlock(code);
      log('block:', block ? (block.isMd ? 'match' : 'label not in LANGS') : 'no header found', code);
      if (!block || !block.isMd) return;

      block.container.classList.add(BLOCK_CLASS);
      for (let n = code.parentElement; n && n !== block.container; n = n.parentElement) {
        n.classList.add(WRAP_CLASS);
      }
      for (const [selector, markers] of RULES) {
        code.querySelectorAll(selector).forEach((el) => stripMarkers(el, markers));
      }
    });
  }

  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(process, 150);
  };

  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  process();
})();