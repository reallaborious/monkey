// ==UserScript==
// @name         Google Meet: Mute Notice 1.0.0
// @namespace    local.googlemeet.mutenotice
// @version      1.0.0
// @description  Hides the "Microphone muted by system" popup without clicking anything. The "!" badge on the mic button stays.
// @author       reallaborious
// @match        https://meet.google.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwMDg5N2IiLz48cmVjdCB4PSIyNSIgeT0iMTEiIHdpZHRoPSIxNCIgaGVpZ2h0PSIyOCIgcng9IjciIGZpbGw9IiNmZmYiLz48cGF0aCBkPSJNMTcgMzBhMTUgMTUgMCAwIDAgMzAgME0zMiA0NXY5IiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PC9zdmc+
// @run-at       document-idle
// @grant        GM_addStyle
// ==/UserScript==

(function () {
    'use strict';

    const TITLE = 'microphone muted by system';
    const ACTION = 'open sound settings';
    const MARK = 'data-vm-hidden-mute-notice';
    const CONTROLS = 'button, a, [role="button"]';

    const norm = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    // Text without spacing and without the "close" icon ligature of the X button.
    const bare = (el) => norm(el.textContent).replace(/close|\s/g, '');

    // A box may be hidden only if its controls belong to the popup: never the mic button.
    const isSafe = (el) =>
        [el, ...el.querySelectorAll(CONTROLS)]
            .filter((c) => c.matches(CONTROLS))
            .every((c) => /close|dismiss|open sound settings/.test(norm(c.getAttribute('aria-label') || c.textContent)));

    function findNotice(title) {
        let box = title;
        while (box && box !== document.body && !norm(box.textContent).includes(ACTION)) box = box.parentElement;
        if (!box || box === document.body || !isSafe(box)) return null;
        // Widen to the outer bubble (X button, pointer arrow) while nothing else comes with it.
        while (box.parentElement !== document.body && isSafe(box.parentElement) &&
               bare(box.parentElement) === bare(box)) box = box.parentElement;
        return box;
    }

    function update() {
        const found = new Set();
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            if (!norm(walker.currentNode.nodeValue).includes(TITLE)) continue;
            const box = findNotice(walker.currentNode.parentElement);
            if (box) found.add(box);
        }
        document.querySelectorAll(`[${MARK}]`).forEach((el) => {
            if (!found.has(el)) el.removeAttribute(MARK);
        });
        found.forEach((el) => el.setAttribute(MARK, ''));
    }

    GM_addStyle(`[${MARK}] { display: none !important; }`);

    // At most one scan per frame: Meet changes its DOM constantly.
    let queued = false;
    new MutationObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            update();
        });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    update();
})();
