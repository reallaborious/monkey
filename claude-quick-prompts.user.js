// ==UserScript==
// @name         Claude: Quick Prompts 1.0.0
// @namespace    local.claude.quick-prompts
// @version      1.0.0
// @description  Adds quick prompt buttons above the message field on claude.ai and chatgpt.com. A button appends its text to the draft and never sends.
// @author       reallaborious
// @match        https://claude.ai/*
// @match        https://chatgpt.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiNkOTc3NTciLz48Y2lyY2xlIGN4PSIzMiIgY3k9IjM0IiByPSIxNyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjQiLz48cGF0aCBkPSJNMzIgMjR2MTBsNyA1IiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTI3IDEyaDEwIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PC9zdmc+
// @run-at       document-idle
// @inject-into  content
// @noframes
// @grant        GM_addStyle
// ==/UserScript==

(() => {
  'use strict';

  // One entry per button.
  const PROMPTS = [
    { label: 'Continue', text: 'Continue what you were doing.' },
  ];

  const ROOT_MARK = 'data-quick-prompts-active';
  if (document.documentElement.hasAttribute(ROOT_MARK)) return; // a second copy would fight over the bar
  document.documentElement.setAttribute(ROOT_MARK, '');

  const CHATGPT = location.hostname === 'chatgpt.com';
  const BAR_ATTR = 'data-quick-prompts';
  const EDITORS = CHATGPT ? [
    '#prompt-textarea[contenteditable="true"]',
    '[data-composer-markdown][role="textbox"][contenteditable="true"]',
  ] : [
    '[data-testid="chat-input"][contenteditable="true"]',
    '[data-cds="ChatComposerEditor"] .ProseMirror[contenteditable="true"]',
  ];
  const ANY_EDITOR = EDITORS.join(',');
  const HIDDEN = '[hidden], [inert], [aria-hidden="true"], [data-app-shell-active-page="false"]';
  const BLOCKS = /^(P|DIV|UL|OL|LI|BLOCKQUOTE|PRE|H[1-6])$/;

  GM_addStyle(`
    [${BAR_ATTR}] {
      display: flex; flex-wrap: wrap; gap: 6px; box-sizing: border-box;
      width: 100%; align-self: stretch; grid-column: 1 / -1;
      margin: 0 0 6px; pointer-events: none;
    }
    [${BAR_ATTR}] button {
      pointer-events: auto; cursor: pointer; height: 28px; padding: 0 12px;
      font-family: inherit; font-size: 13px; font-weight: 500; line-height: 1;
      color: var(--qp-fg); background: var(--qp-bg);
      border: 1px solid color-mix(in srgb, var(--qp-fg) 18%, transparent);
      border-radius: 8px;
    }
    [${BAR_ATTR}][data-site="chatgpt"] button { border-radius: 999px; }
    [${BAR_ATTR}] button:hover { background: color-mix(in srgb, var(--qp-fg) 9%, var(--qp-bg)); }
    [${BAR_ATTR}] button:focus-visible { outline: 2px solid var(--qp-fg); outline-offset: 1px; }
  `);

  const usable = (el) => el.getClientRects().length > 0 && !el.closest(HIDDEN);

  function findEditor(root) {
    for (const selector of EDITORS) {
      const found = [...root.querySelectorAll(selector)].filter(usable);
      if (found.length) return found[found.length - 1];
    }
    return null;
  }

  const transparent = (color) =>
    color === 'transparent' || /^rgba\(.*,\s*0\)$/.test(color) || /\/\s*0%?\)$/.test(color);

  // The visible rounded box around the editor, found by its look rather than by class names.
  function findBox(editor) {
    for (let el = editor.parentElement; el && !el.matches('body, main'); el = el.parentElement) {
      const s = getComputedStyle(el);
      if (parseFloat(s.borderTopLeftRadius) >= 12
        && (!transparent(s.backgroundColor) || parseFloat(s.borderTopWidth) > 0 || s.boxShadow !== 'none')) return el;
    }
    return editor.closest('form') || editor.parentElement;
  }

  // True when a sibling of a child of `el` would sit beside that child instead of above it.
  function laysOutInRow(el) {
    const s = getComputedStyle(el);
    if (s.display.endsWith('flex')) return s.flexDirection.startsWith('row');
    return s.display.endsWith('grid') && s.gridTemplateColumns.trim().split(/\s+/).length > 1;
  }

  function anchorFor(box) {
    let el = box;
    while (el.parentElement && !el.parentElement.matches('body, main') && laysOutInRow(el.parentElement)) {
      el = el.parentElement;
    }
    return el;
  }

  // Caret at the end of the last block, before ProseMirror's trailing <br>.
  function caretToEnd(editor) {
    let node = editor;
    while (node.lastElementChild && BLOCKS.test(node.lastElementChild.tagName)) node = node.lastElementChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(false);
    if (node.lastChild?.nodeName === 'BR') {
      range.setStartBefore(node.lastChild);
      range.collapse(true);
    }
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // The editor picks these up through its DOM observer. Used where typing would go wrong: Firefox drops blank lines
  // from multiline text, and text typed after a code block lands inside it (Chromium also mangles insertHTML there).
  function appendParagraphs(editor, lines) {
    if (!lines.length) return;
    for (const line of lines) {
      const paragraph = document.createElement('p');
      paragraph.append(line || document.createElement('br'));
      editor.append(paragraph);
    }
    const last = editor.lastElementChild;
    window.getSelection().collapse(last, last.childNodes.length);
  }

  // Only edits the draft: no key events, no submit, no clicks on site controls.
  function insert(text) {
    const editor = bar.nextElementSibling && findEditor(bar.nextElementSibling);
    if (!editor) return;
    const draft = editor.innerText ?? editor.textContent;
    const blank = !draft.replace(/[\s\u200B\uFEFF]/g, '');
    const prefix = blank || /\s$/.test(draft) ? '' : ' ';
    editor.focus({ preventScroll: true });
    const lines = text.split('\n');
    if (editor.lastElementChild?.tagName !== 'PRE') {
      caretToEnd(editor);
      if (!document.execCommand('insertText', false, prefix + lines.shift())) {
        console.warn('[quick-prompts] the browser rejected the text insertion');
        return;
      }
    }
    appendParagraphs(editor, lines);
  }

  function makeButton({ label, text }) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.title = text;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      insert(text);
    });
    // Insert on Enter *release*: moving focus on keydown would let key auto-repeat reach the editor and send.
    let enterDown = false;
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      enterDown = true;
    });
    button.addEventListener('keyup', (event) => {
      if (event.key !== 'Enter' || !enterDown) return;
      enterDown = false;
      insert(text);
    });
    button.addEventListener('blur', () => { enterDown = false; });
    return button;
  }

  const bar = document.createElement('div');
  bar.setAttribute(BAR_ATTR, '');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Quick prompts');
  bar.dataset.site = CHATGPT ? 'chatgpt' : 'claude';
  bar.append(...PROMPTS.map(makeButton));

  let editor = null;
  let box = null;

  // Copy the composer's colours and font, so light and dark themes need no theme detection.
  function paint() {
    if (!editor?.isConnected || !box?.isConnected) return;
    let background = 'Canvas';
    for (let el = box; el; el = el.parentElement) {
      const color = getComputedStyle(el).backgroundColor;
      if (!transparent(color)) { background = color; break; }
    }
    const style = getComputedStyle(editor);
    bar.style.setProperty('--qp-bg', background);
    bar.style.setProperty('--qp-fg', style.color);
    bar.style.fontFamily = style.fontFamily;
  }

  // Left edge of the first button = left edge of the composer box (which may be centred in a wider parent).
  function align() {
    if (!bar.isConnected || !box?.isConnected) return;
    const offset = Math.max(0, box.getBoundingClientRect().left - bar.getBoundingClientRect().left);
    bar.style.paddingLeft = `${offset}px`;
  }

  const resize = window.ResizeObserver ? new ResizeObserver(align) : null;

  function ensure() {
    for (const stray of document.querySelectorAll(`[${BAR_ATTR}]`)) if (stray !== bar) stray.remove();
    if (editor?.isConnected && usable(editor) && bar.isConnected && bar.nextElementSibling?.contains(editor)) return;

    const found = findEditor(document);
    if (!found) {
      // Keep the bar while a dialog merely hides the composer; drop it once the composer is gone.
      if (!bar.nextElementSibling?.querySelector(ANY_EDITOR)) bar.remove();
      return;
    }
    editor = found;
    box = findBox(editor);
    const anchor = anchorFor(box);
    anchor.before(bar);
    resize?.disconnect();
    for (const el of [box, bar, anchor.parentElement]) resize?.observe(el);
    paint();
    align();
  }

  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; ensure(); });
  };

  const repaint = () => { paint(); setTimeout(paint, 400); }; // second pass: after CSS colour transitions
  const themeObserver = new MutationObserver(repaint);
  for (const el of [document.documentElement, document.body]) {
    themeObserver.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-mode'] });
  }
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  window.addEventListener('resize', align);

  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['contenteditable', 'hidden', 'inert', 'aria-hidden', 'data-app-shell-active-page'],
  });
  ensure();
})();
