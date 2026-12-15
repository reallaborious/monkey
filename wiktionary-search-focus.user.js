// ==UserScript==
// @name         Wiktionary: Search Focus 1.1
// @namespace    local.wiktionary.search
// @version      1.1
// @description  Keeps the en.wiktionary.org search field focused and pinned at the top of the page: typing anywhere goes into it, the header stays visible while scrolling.
// @author       reallaborious
// @match        https://en.wiktionary.org/wiki/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMzNmMiLz48cmVjdCB4PSIxMiIgeT0iMTIiIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCIgcng9IjQiIGZpbGw9IiNmZmYiLz48cmVjdCB4PSIxMiIgeT0iMTIiIHdpZHRoPSI0MCIgaGVpZ2h0PSI5IiByeD0iNCIgZmlsbD0iI2ZmZiIgZmlsbC1vcGFjaXR5PSIuNiIvPjxwYXRoIGQ9Ik0xMiAyMWg0ME0xMiAzMWg0ME0xMiA0MWg0ME0yNiAyMXYzMU0zOSAyMXYzMSIgc3Ryb2tlPSIjMzZjIiBzdHJva2Utd2lkdGg9IjIuNSIgZmlsbD0ibm9uZSIvPjxwYXRoIGQ9Ik0yMiAxNC41bDUgNCA1LTQiIHN0cm9rZT0iIzM2YyIgc3Ryb2tlLXdpZHRoPSIyLjUiIGZpbGw9Im5vbmUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjwvc3ZnPg==
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const LOG_PREFIX = '[WiktSearch]';
    const INPUT_ID = 'searchInput';
    const RETRY_MS = 500;      // initial focus is retried: the page may still be building the header
    const MAX_RETRIES = 10;
    const HEADER_SEL = '.vector-header-container:not(.vector-sticky-header-container)';

    // Pin the main Vector 2022 header (contains the search field) to the top; the built-in
    // sticky header would only show a search icon, so it is hidden.
    const header = document.querySelector(HEADER_SEL);
    if (header) {
        const style = document.createElement('style');
        style.textContent = `
            :root { --wsf-header-h: 0px; }
            ${HEADER_SEL} {
                position: fixed; top: 0; left: 0; right: 0; z-index: 1000;
                background: var(--background-color-base, #fff);
                border-bottom: 1px solid var(--border-color-subtle, #c8ccd1);
            }
            .vector-sticky-header-container { display: none !important; }
            body { padding-top: var(--wsf-header-h); }
            html { scroll-padding-top: var(--wsf-header-h); }
        `;
        document.head.appendChild(style);
        const setHeight = () =>
            document.documentElement.style.setProperty('--wsf-header-h', header.getBoundingClientRect().height + 'px');
        setHeight();
        if (window.ResizeObserver) new ResizeObserver(setHeight).observe(header);
        else window.addEventListener('resize', setHeight);
    }

    const getInput = () => document.getElementById(INPUT_ID);

    // text-entry elements that must keep their own focus (checkboxes, buttons etc. do not count)
    function isTextEntry(el) {
        if (!el) return false;
        if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
        if (el.tagName !== 'INPUT') return false;
        return !/^(checkbox|radio|button|submit|reset|image|file|range|color)$/i.test(el.type);
    }

    function focusSearch() {
        const input = getInput();
        if (!input || document.activeElement === input || input.offsetParent === null) return;
        input.focus({ preventScroll: true });
        const end = input.value.length;
        input.setSelectionRange(end, end);
    }

    let userActed = false;     // stops the initial focus retries once the user interacts
    let mouseDown = false;     // never steal focus in the middle of a drag selection

    // typing anywhere: move focus to the search field; the browser then delivers the key to it
    document.addEventListener('keydown', (e) => {
        userActed = true;
        if (e.ctrlKey || e.metaKey) return;
        if (e.altKey && !e.getModifierState('AltGraph')) return; // accesskeys (Alt+Shift+F ...)
        const printable = e.key.length === 1 || e.key === 'Process'; // 'Process' = IME input
        if (!printable || isTextEntry(document.activeElement)) return;
        focusSearch();
    }, true);

    // nothing focused after a click/blur (and no text selected): give the focus back to the search field
    function refocusIfIdle() {
        if (mouseDown || !document.hasFocus()) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return; // keep the selection copyable
        focusSearch();
    }

    document.addEventListener('mousedown', () => { userActed = true; mouseDown = true; }, true);
    document.addEventListener('mouseup', () => { mouseDown = false; setTimeout(refocusIfIdle, 0); }, true);
    document.addEventListener('focusout', () => setTimeout(refocusIfIdle, 0), true);
    window.addEventListener('focus', () => setTimeout(refocusIfIdle, 0));
    window.addEventListener('pageshow', () => setTimeout(focusSearch, 0));

    // initial focus (retried briefly until the field exists and is visible)
    let tries = 0;
    (function init() {
        focusSearch();
        const input = getInput();
        if (input && document.activeElement === input) return;
        if (!userActed && ++tries < MAX_RETRIES) setTimeout(init, RETRY_MS);
        else if (tries >= MAX_RETRIES) console.warn(LOG_PREFIX, 'search field not found or not visible');
    })();
})();
