// ==UserScript==
// @name         Reverso: Language Buttons 1.1
// @namespace    local.reverso.langbuttons
// @version      1.1
// @description  Replaces the source/target language drop-downs with one-click buttons for Japanese, Russian, English and Hungarian.
// @author       reallaborious
// @match        https://context.reverso.net/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwYjVmYTUiLz48cGF0aCBkPSJNMTQgMjBoMjZhNiA2IDAgMCAxIDYgNnY4YTYgNiAwIDAgMS02IDZIMjhsLTkgOHYtOGgtNWE2IDYgMCAwIDEtNi02di04YTYgNiAwIDAgMSA2LTZ6IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyIC0yKSIgZmlsbD0iI2ZmZiIvPjxwYXRoIGQ9Ik0zOCAzOGgxMmE0IDQgMCAwIDEgNCA0djZhNCA0IDAgMCAxLTQgNGgtMXY2bC03LTZoLTRhNCA0IDAgMCAxLTQtNHYtNmE0IDQgMCAwIDEgNC00eiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoLTIgLTgpIiBmaWxsPSIjZmZmIiBmaWxsLW9wYWNpdHk9Ii42Ii8+PC9zdmc+
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const LANGS = [
        { code: 'ja', label: 'JA', title: '日本語' },
        { code: 'ru', label: 'RU', title: 'Русский' },
        { code: 'en', label: 'EN', title: 'English' },
        { code: 'hu', label: 'HU', title: 'Magyar' },
    ];

    const ROOT_ID = 'rl-lang-buttons-style';

    const style = document.createElement('style');
    style.id = ROOT_ID;
    style.textContent = `
        /* Original drop-downs stay in the DOM (hidden) so the site's own handlers still do the switching. */
        #pair-selector.rl-has-buttons > #src-selector,
        #pair-selector.rl-has-buttons > #trg-selector { display: none !important; }
        #pair-selector.rl-has-buttons { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; }
        .rl-lang-group { display: inline-flex; gap: 3px; flex-wrap: nowrap; }
        .rl-lang-btn {
            font: inherit; font-size: 12px; font-weight: 600; line-height: 1; padding: 5px 7px; min-width: 28px; border-radius: 5px;
            border: 1px solid rgba(128, 128, 128, .5); background: transparent; color: inherit; cursor: pointer;
        }
        .rl-lang-btn:hover { background: rgba(11, 95, 165, .12); }
        .rl-lang-btn.rl-active { background: #0b5fa5; border-color: #0b5fa5; color: #fff; cursor: default; }
    `;
    (document.head || document.documentElement).appendChild(style);

    function current(side) {
        const front = document.querySelector('#' + side + '-selector .option.front');
        return front ? front.getAttribute('data-value') : null;
    }

    function pick(side, code) {
        const other = side === 'src' ? 'trg' : 'src';
        if (current(side) === code) return;
        // Chosen language is already on the other side -> swap instead of selecting it (option is disabled there).
        if (current(other) === code) {
            const swap = document.querySelector('#pair-selector .swap-content');
            if (swap) swap.click();
            return;
        }
        const opt = document.querySelector('#' + side + '-selector .drop-down .option[data-value="' + code + '"]');
        if (opt) opt.click();
    }

    function makeGroup(side) {
        const group = document.createElement('div');
        group.className = 'rl-lang-group';
        group.setAttribute('data-rl-side', side);
        LANGS.forEach(function (lang) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'rl-lang-btn';
            btn.textContent = lang.label;
            btn.title = lang.title;
            btn.setAttribute('data-code', lang.code);
            btn.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                pick(side, lang.code);
            });
            group.appendChild(btn);
        });
        return group;
    }

    function refresh() {
        document.querySelectorAll('.rl-lang-group').forEach(function (group) {
            const active = current(group.getAttribute('data-rl-side'));
            group.querySelectorAll('.rl-lang-btn').forEach(function (btn) {
                btn.classList.toggle('rl-active', btn.getAttribute('data-code') === active);
            });
        });
    }

    function inject() {
        const pair = document.getElementById('pair-selector');
        if (!pair || !pair.querySelector('#src-selector') || !pair.querySelector('#trg-selector')) return;
        if (!pair.querySelector('.rl-lang-group')) {
            const swap = pair.querySelector('.swap-content');
            pair.insertBefore(makeGroup('src'), swap || pair.querySelector('#trg-selector'));
            const trg = makeGroup('trg');
            if (swap && swap.nextSibling) pair.insertBefore(trg, swap.nextSibling);
            else pair.appendChild(trg);
            pair.classList.add('rl-has-buttons');
        }
        refresh();
    }

    // The search area is re-rendered on navigation, so re-inject when it disappears and keep the active state in sync.
    let scheduled = false;
    function schedule() {
        if (scheduled) return;
        scheduled = true;
        setTimeout(function () { scheduled = false; inject(); }, 50);
    }

    inject();
    new MutationObserver(schedule).observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-value'],
    });
})();
