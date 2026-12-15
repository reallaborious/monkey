// ==UserScript==
// @name         Claude: Lazy Transcript 1.0
// @namespace    local.claude.lazytranscript
// @version      1.0
// @description  Long conversations on claude.ai: the browser skips layout and paint of off-screen messages (CSS content-visibility, Firefox 125+). Does not remove DOM or JavaScript objects.
// @author       reallaborious
// @match        https://claude.ai/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiNkOTc3NTciLz48Y2lyY2xlIGN4PSIzMiIgY3k9IjM0IiByPSIxNyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjQiLz48cGF0aCBkPSJNMzIgMjR2MTBsNyA1IiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTI3IDEyaDEwIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PC9zdmc+
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // Static CSS only: nothing is removed (the transcript belongs to claude.ai's React app) and nothing is observed
    // while a reply streams. This lowers layout/paint work; memory and garbage/cycle collection stay as they are.
    // The selector must stay one compound selector: any space or line break between its parts means "descendant".
    const ROW = '[data-testid="transcript-row"]' +
        ':not([data-last-message="true"])' +
        ':not([data-perf-row-streaming="true"])';

    // Only the block size gets a placeholder (the width keeps following the column). "auto" makes the browser reuse a
    // row's real height once it has been rendered; PLACEHOLDER is used only before that.
    const PLACEHOLDER = '420px';

    const style = document.createElement('style');
    style.textContent = `
        ${ROW} {
            content-visibility: auto;
            contain-intrinsic-block-size: auto ${PLACEHOLDER};
        }
    `;

    // At document-start <html> normally exists already; if a script manager runs earlier, wait for it (no polling).
    function inject() {
        const root = document.documentElement;
        if (!root) return false;
        root.appendChild(style);
        return true;
    }
    if (!inject()) {
        const mo = new MutationObserver(function () { if (inject()) mo.disconnect(); });
        mo.observe(document, { childList: true });
    }
})();
