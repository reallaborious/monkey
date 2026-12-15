// ==UserScript==
// @name         Dict: Expand Morphology 3.1
// @namespace    autoclick.mtab
// @version      3.1
// @description  Continuously checks (every second) whether the mtab toggle needs clicking to expand the declension/conjugation table, working across SPA navigation
// @author       reallaborious
// @match        https://dict.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwMDgzOGYiLz48cGF0aCBkPSJNMzIgMThjLTUtMy0xMi0zLjUtMTgtMnYzMmM2LTEuNSAxMy0xIDE4IDIgNS0zIDEyLTMuNSAxOC0yVjE2Yy02LTEuNS0xMy0xLTE4IDJ6IiBmaWxsPSIjZmZmIi8+PHBhdGggZD0iTTMyIDE4djMyIiBzdHJva2U9IiMwMDgzOGYiIHN0cm9rZS13aWR0aD0iMi41Ii8+PHBhdGggZD0iTTE5IDI0aDlNMTkgMzFoOU0xOSAzOGg5TTM2IDI0aDlNMzYgMzFoOU0zNiAzOGg5IiBzdHJva2U9IiMwMDgzOGYiIHN0cm9rZS13aWR0aD0iMi41IiBzdHJva2UtbGluZWNhcD0icm91bmQiLz48L3N2Zz4K
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const LOG_PREFIX = '[AutoExpandMtab]';
    const POLL_MS = 1000;                 // check every second, forever
    const CLICK_RETRY_COOLDOWN_MS = 1500; // don't re-click the same element more often than this

    const lastClickTime = new WeakMap();

    function findMtab() {
        const entryRest = document.getElementById('entry-rest');
        if (entryRest) {
            const m = entryRest.querySelector('mtab');
            if (m) return m;
        }
        return document.querySelector('mtab');
    }

    // The site itself marks an expanded toggle with data-morf-open — this is
    // the authoritative signal, not the sibling panel's style (which can end
    // up duplicated if clicked more than once while already open).
    function isOpen(mtab) {
        return mtab.hasAttribute('data-morf-open');
    }

    function isClickable(el) {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
        const rect = el.getBoundingClientRect();
        return !(rect.width === 0 && rect.height === 0);
    }

    function fireClick(el) {
        // A single native click — anything more (extra pointerdown/mousedown/click
        // dispatches) fires the site's click handler more than once and mounts
        // the morphology table twice.
        el.click();
    }

    function check() {
        const mtab = findMtab();
        if (!mtab) return;               // no word entry on this page (yet, or ever)
        if (isOpen(mtab)) return;         // already expanded, nothing to do
        if (!isClickable(mtab)) return;   // not ready / not visible yet

        const last = lastClickTime.get(mtab) || 0;
        if (Date.now() - last < CLICK_RETRY_COOLDOWN_MS) return; // just clicked it, give it time

        console.log(LOG_PREFIX, 'clicking mtab toggle:', mtab);
        fireClick(mtab);
        lastClickTime.set(mtab, Date.now());
    }

    setInterval(check, POLL_MS);
    check();
})();