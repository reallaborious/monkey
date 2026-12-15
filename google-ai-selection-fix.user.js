// ==UserScript==
// @name         Google AI: Selection Fix 1.2.1
// @namespace    local.aimode.selection
// @version      1.2.1
// @description  AI Mode code blocks: selecting a long line with the mouse (X primary selection) no longer splits it into several lines.
// @author       reallaborious
// @match        https://www.google.com/search*
// @include      /^https:\/\/www\.google\.[a-z.]+\/search.*/
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiM0Mjg1ZjQiLz48cGF0aCBkPSJNNDcgMjIuNUExNi41IDE2LjUgMCAxIDAgNDguNSAzNEgzMyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjYuNSIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjwvc3ZnPgo=
// @run-at       document-start
// @grant        none
// ==/UserScript==

// A script cannot write the primary selection: the browser builds it from the DOM.
// So right before a mouse selection starts, each code block is rebuilt as ONE plain text node:
// there are no elements left to split a line, neither on drag nor on triple click.
// Colors are kept with the CSS Custom Highlight API. If the page redraws a block, it is rebuilt.
(() => {
  'use strict';

  // elements that stand for a whole line when the text itself has no "\n" between them
  const LINE_TAGS = new Set(['DIV', 'P', 'LI', 'TR']);

  function collect(root) {
    const parts = []; // [text, color]
    let atStart = true; // true when the output is empty or ends with "\n"
    const push = (text, color) => {
      if (!text) return;
      parts.push([text, color]);
      atStart = text.endsWith('\n');
    };
    const walk = (el) => {
      const color = getComputedStyle(el).color;
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) push(node.nodeValue, color);
        else if (node.nodeType !== Node.ELEMENT_NODE) continue;
        else if (node.tagName === 'BR') push('\n', color);
        else {
          const isLine = LINE_TAGS.has(node.tagName);
          if (isLine && !atStart) push('\n', color);
          walk(node);
          if (isLine && !atStart && node.nextSibling) push('\n', color);
        }
      }
    };
    walk(root);
    return parts;
  }

  const isFlat = (el) => el.childNodes.length === 1 && el.firstChild.nodeType === Node.TEXT_NODE;

  const highlights = new Map(); // color -> Highlight
  let sheet = null;

  function highlightFor(color) {
    let h = highlights.get(color);
    if (h) return h;
    const name = `vm-flat-${highlights.size}`;
    if (!sheet) {
      sheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }
    sheet.insertRule(`::highlight(${name}) { color: ${color}; }`);
    h = new Highlight();
    CSS.highlights.set(name, h);
    highlights.set(color, h);
    return h;
  }

  function paint(textNode, parts) {
    if (!window.Highlight || !CSS.highlights) return; // old browser: plain text, no colors
    // forget ranges of blocks which are gone
    for (const h of highlights.values()) {
      for (const r of h) if (!r.startContainer.isConnected || r.collapsed) h.delete(r);
    }
    let pos = 0;
    for (const [text, color] of parts) {
      const range = new Range();
      range.setStart(textNode, pos);
      range.setEnd(textNode, (pos += text.length));
      highlightFor(color).add(range);
    }
  }

  // pre -> parts of its first rebuild
  const known = new WeakMap();
  const joined = (parts) => parts.map(([text]) => text).join('');
  const bare = (parts) => joined(parts).replace(/\n/g, '');

  function flatten(pre) {
    const codes = pre.querySelectorAll('code');
    const target = codes.length === 1 ? codes[0] : pre;
    // never destroy controls; skip blocks that are already flat
    if (target.querySelector('button, input, textarea, [role="button"]') || isFlat(target)) return;

    let parts = collect(target);
    if (!parts.length) return;
    const first = known.get(pre);
    // a redraw of the same code must not bring back extra line breaks
    if (first && bare(first) === bare(parts)) parts = first;
    const textNode = document.createTextNode(joined(parts));
    target.replaceChildren(textNode);
    target.style.setProperty('white-space', 'pre', 'important');
    try {
      paint(textNode, parts);
    } catch (e) {
      console.warn('[selection-fix] no colors:', e);
    }

    // runs before the browser acts on the event which made the page redraw the block
    if (!first) {
      new MutationObserver(() => flatten(pre)).observe(pre, { childList: true, subtree: true });
    }
    known.set(pre, parts);
  }

  // capture phase on window: runs before the browser places the selection anchor
  window.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 0) document.querySelectorAll('pre').forEach(flatten);
    },
    true
  );
})();
