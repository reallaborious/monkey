// ==UserScript==
// @name         Wiktionary: Expand Conjugations 1.3
// @namespace    local.wiktionary.expand
// @version      1.3
// @description  Scrolls en.wiktionary.org entries to the Serbian (Serbo-Croatian) section, else Japanese, else English, and expands the collapsed conjugation/declension tables of those sections once per table (a table collapsed manually afterwards stays collapsed).
// @author       reallaborious
// @match        https://en.wiktionary.org/wiki/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMzNmMiLz48cmVjdCB4PSIxMiIgeT0iMTIiIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCIgcng9IjQiIGZpbGw9IiNmZmYiLz48cmVjdCB4PSIxMiIgeT0iMTIiIHdpZHRoPSI0MCIgaGVpZ2h0PSI5IiByeD0iNCIgZmlsbD0iI2ZmZiIgZmlsbC1vcGFjaXR5PSIuNiIvPjxwYXRoIGQ9Ik0xMiAyMWg0ME0xMiAzMWg0ME0xMiA0MWg0ME0yNiAyMXYzMU0zOSAyMXYzMSIgc3Ryb2tlPSIjMzZjIiBzdHJva2Utd2lkdGg9IjIuNSIgZmlsbD0ibm9uZSIvPjxwYXRoIGQ9Ik0yMiAxNC41bDUgNCA1LTQiIHN0cm9rZT0iIzM2YyIgc3Ryb2tlLXdpZHRoPSIyLjUiIGZpbGw9Im5vbmUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjwvc3ZnPg==
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const LOG_PREFIX = '[WiktExpand]';
    const POLL_MS = 1000;                 // check every second (tables and their toggles are built late)
    const CLICK_RETRY_COOLDOWN_MS = 1500; // do not re-click the same table more often than this
    const MAX_TRIES = 5;                  // give up on a table after this many clicks that did not expand it
    const MAX_INIT_POLLS = 10;            // stop waiting for language headings after this many polls
    const SKIP_SCROLL_BELOW_PX = 50;      // page already scrolled further (reload, restored position): leave it

    // A collapsed table is expanded when its own title or the nearest sub-heading above it matches
    // (e.g. the "Declension" heading over boxes titled "positive indefinite forms").
    const TABLE_RE = /conjugation|declension|inflection/i;

    // Language sections in scroll priority: the first group present on the page gets the scroll.
    // Conjugation tables are expanded in every section listed here (so in all 3 groups, if present).
    const LANGUAGE_GROUPS = [
        ['Serbo-Croatian', 'Serbian', 'Montenegrin', 'Bosnian', 'Croatian'],
        ['Japanese'],
        ['English'],
    ];
    const HANDLED_LANGUAGES = new Set(LANGUAGE_GROUPS.flat());

    const TOGGLE_SEL = '.NavToggle a, .NavToggle';

    // Two table markups exist on Wiktionary: the new inflection-table wrapper and the old NavFrame box.
    const TABLE_TYPES = [
        {
            sel: '.inflection-table-wrapper.inflection-table-collapsible',
            title: (el) => el.querySelector('.inflection-table-title'),
            isCollapsed: (el) => el.classList.contains('inflection-table-collapsed'),
        },
        {
            sel: '.NavFrame',
            title: (el) => [...el.children].find((c) => c.classList.contains('NavHead')) || null,
            isCollapsed: (el) => {
                const content = [...el.children].find((c) => c.classList.contains('NavContent'));
                return !!content && getComputedStyle(content).display === 'none';
            },
        },
    ];

    // table -> { last: ms of last click, tries: clicks made, done: handled }
    const state = new WeakMap();

    let userActed = false;     // once the user scrolls/clicks/types we never move the page again
    let scrollInit = false;    // the initial scroll decision was made
    let initPolls = 0;
    let target = null;         // heading element to keep at the top while tables expand

    ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach((ev) =>
        window.addEventListener(ev, () => { userActed = true; }, { capture: true, passive: true }));

    // language name -> heading element, for every language section of the entry
    function languageHeadings() {
        const map = new Map();
        document.querySelectorAll('#mw-content-text h2').forEach((h2) => {
            const head = h2.closest('.mw-heading') || h2;
            map.set(head, h2.textContent.trim());
        });
        return map; // head element -> language name
    }

    // text of the nearest h3-h6 heading above the element ('' when there is none)
    function subheadingOf(el, subheads) {
        let found = null;
        for (const h of subheads) {
            if (h.compareDocumentPosition(el) & 4) found = h; // 4 = el follows h
            else break;
        }
        return found ? found.textContent.trim() : '';
    }

    // language section a table belongs to (null when the page has no language sections around it)
    function sectionOf(el, heads) {
        if (!heads.size) return null;
        const container = heads.keys().next().value.parentElement;
        let node = el;
        while (node && node.parentElement !== container) node = node.parentElement;
        while (node && !heads.has(node)) node = node.previousElementSibling;
        return node ? heads.get(node) : null;
    }

    function pickTarget(heads) {
        for (const group of LANGUAGE_GROUPS) {
            for (const [head, name] of heads) {
                if (group.includes(name)) return head;
            }
        }
        return null;
    }

    function align() {
        if (userActed || !target || !target.isConnected) return;
        target.scrollIntoView({ block: 'start' });
    }

    function initScroll(heads) {
        if (scrollInit) return;
        if (!heads.size) {
            if (++initPolls >= MAX_INIT_POLLS) scrollInit = true;
            return;
        }
        scrollInit = true;
        if (location.hash || window.scrollY > SKIP_SCROLL_BELOW_PX) return; // explicit anchor or restored position
        target = pickTarget(heads);
        if (target) {
            console.log(LOG_PREFIX, 'scrolling to:', heads.get(target));
            align();
        }
    }

    function check() {
        const heads = languageHeadings();
        initScroll(heads);
        const subheads = [...document.querySelectorAll('#mw-content-text h3, #mw-content-text h4, #mw-content-text h5, #mw-content-text h6')];

        let expanded = false;
        TABLE_TYPES.forEach((type) => {
            document.querySelectorAll(type.sel).forEach((w) => {
                let st = state.get(w);
                if (!st) {
                    st = { last: 0, tries: 0, done: false };
                    state.set(w, st);
                }
                if (st.done) return;

                const title = type.title(w);
                if (!title || !(TABLE_RE.test(title.textContent) || TABLE_RE.test(subheadingOf(w, subheads)))) {
                    st.done = true; // not a table we handle
                    return;
                }

                const lang = sectionOf(w, heads);
                if (lang !== null && !HANDLED_LANGUAGES.has(lang)) {
                    st.done = true; // table of some other language: leave it alone
                    return;
                }

                if (!type.isCollapsed(w)) {
                    st.done = true; // already open (or opened by the click): never touch it again
                    if (st.tries > 0) expanded = true;
                    return;
                }

                if (st.tries >= MAX_TRIES) {
                    st.done = true;
                    console.warn(LOG_PREFIX, 'gave up on table:', w);
                    return;
                }
                if (Date.now() - st.last < CLICK_RETRY_COOLDOWN_MS) return;

                const toggle = title.querySelector(TOGGLE_SEL);
                if (!toggle) return; // site script has not built the toggle yet

                console.log(LOG_PREFIX, 'expanding:', title.textContent.trim().slice(0, 60));
                toggle.click(); // single native click: the site's handler flips the state
                st.last = Date.now();
                st.tries++;
            });
        });

        // expanded tables above the target push it down: put it back at the top (until the user takes over)
        if (expanded) align();
    }

    setInterval(check, POLL_MS);
    check();
})();
