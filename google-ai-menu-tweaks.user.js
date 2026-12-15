// ==UserScript==
// @name         Google AI: Menu Tweaks 1.4.1
// @namespace    local.aimode.menu
// @version      1.4.1
// @description  AI Mode left menu: highlights the "new chat" button (taller, dark), separates it from the other buttons, moves "search threads" lower, hides "open sidebar" in the collapsed menu. Locale-independent.
// @author       reallaborious
// @match        https://www.google.com/search*
// @include      /^https:\/\/www\.google\.[a-z.]+\/search.*/
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiM0Mjg1ZjQiLz48cGF0aCBkPSJNNDcgMjIuNUExNi41IDE2LjUgMCAxIDAgNDguNSAzNEgzMyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjYuNSIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjwvc3ZnPgo=
// @run-at       document-start
// @grant        GM_addStyle
// ==/UserScript==

// Selectors deliberately avoid aria-label / visible text: those are translated
// ("Новый чат" in ru, "New thread" in en, ...), so a label match only works in one UI language.
// Stable hooks used instead: the jsname attribute and the Google-generated class names.
(() => {
  'use strict';

  // collapsed (icon-only) menu
  const NEW_CHAT = 'button.UTNPFf[jsname="gGP3ve"], .Dc33vc button.UTNPFf';
  const OPEN_SIDEBAR = 'button.ONx74b[jsname="JIu0P"], button.ONx74b';
  // expanded menu: two plain buttons, the first one is "new chat", the second one "search threads"
  const MENU = '.FBq0Sd';
  const ITEM = `${MENU} > button.L9tyXb`;

  // apply `rule` to every selector of a comma-separated list
  const each = (list, rule) => list.split(',').map((s) => rule(s.trim())).join(',\n');

  const css = `
/* ---------- COLLAPSED MENU ---------- */

/* hide "open sidebar" (and its tooltip wrapper) */
${each(OPEN_SIDEBAR, (s) => `.YHsVn:has(> ${s})`)},
${OPEN_SIDEBAR} {
  display: none !important;
}

/* highlighted "new chat" */
${NEW_CHAT} {
  background: #000 !important;
  color: #fff !important;
  border-radius: 12px !important;
  border: 1px solid rgba(255, 255, 255, 0.25) !important;
  height: 80px !important;
  min-height: 80px !important;
  box-sizing: border-box !important;
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
}
${each(NEW_CHAT, (s) => `${s} svg`)} {
  fill: #fff !important;
  color: #fff !important;
}

/* separator under "new chat" */
${each(NEW_CHAT, (s) => `.YHsVn:has(> ${s})`)} {
  margin-bottom: 12px !important;
  padding-bottom: 12px !important;
  border-bottom: 1px solid rgba(128, 128, 128, 0.45) !important;
  height: auto !important;
  overflow: visible !important;
}

/* ---------- EXPANDED MENU ---------- */

/* stack buttons vertically (display of the container is not touched) */
${MENU} {
  flex-direction: column !important;
  align-items: stretch !important;
}
${ITEM} {
  display: flex !important;
  align-items: center !important;
  gap: 8px;
  width: 100% !important;
  box-sizing: border-box;
}

/* highlighted "new chat" */
${ITEM}:first-child {
  background: #000 !important;
  color: #fff !important;
  border-radius: 12px !important;
  height: 80px !important;
  min-height: 80px !important;
}
${ITEM}:first-child svg,
${ITEM}:first-child .d2ZKhf {
  fill: #fff !important;
  color: #fff !important;
}

/* "search threads": lower line + divider */
${ITEM} + button.L9tyXb {
  position: relative !important;
  margin-top: 22px !important;
}
${ITEM} + button.L9tyXb::before {
  content: "";
  position: absolute;
  top: -11px;
  left: 0;
  right: 0;
  height: 1px;
  background: currentColor;
  opacity: 0.25;
  pointer-events: none;
}
`;

  GM_addStyle(css);
})();
