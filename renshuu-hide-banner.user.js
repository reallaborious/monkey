// ==UserScript==
// @name         Renshuu: Hide Banner 1.1
// @namespace    local.renshuu.hidebanner
// @version      1.1
// @description  Hides the "Please move the pieces and complete the sentence." banner in quiz exercises and closes the gap it leaves above Submit.
// @author       reallaborious
// @match        https://renshuu.org/*
// @match        https://www.renshuu.org/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMxYjU2NjgiLz48cGF0aCBkPSJNMTQgMjBoMzZNMzIgMTF2MzhNMzIgMzAgMTcgNDdNMzIgMzBsMTUgMTciIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZmZiIgc3Ryb2tlLXdpZHRoPSI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz48L3N2Zz4=
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const MESSAGE = 'please move the pieces and complete the sentence.';
    const MARK = 'data-vm-hidden-banner';

    // Matched by text: the banner is the outermost element that holds this message and nothing else.
    const isBanner = (el) =>
        el.textContent.replace(/\s+/g, ' ').trim().toLowerCase() === MESSAGE &&
        !el.querySelector('button, input, select, textarea, img');

    function findBanners() {
        const found = new Set();
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            if (!/please|sentence/i.test(walker.currentNode.nodeValue)) continue;
            let el = walker.currentNode.parentElement;
            // Climb past inline wrappers until the whole message is covered.
            while (el && el !== document.body && !isBanner(el)) el = el.parentElement;
            // Then take the surrounding box too, as long as it adds no other content.
            while (el && el !== document.body) {
                found.add(el);
                el = el.parentElement && isBanner(el.parentElement) ? el.parentElement : null;
            }
        }
        return found;
    }

    const GAP = 8; // px between the content above and the Submit button
    const CONTROLS = 'button, input, select, textarea, img, svg';
    let moved = null; // { el, value, priority }: the element pulled up and its original inline margin

    const label = (el) => (el.tagName === 'INPUT' ? el.value : el.textContent).trim();
    const isPainted = (cs) => !/^(transparent|rgba\(.*, 0\))$/.test(cs.backgroundColor) || parseFloat(cs.borderTopWidth) > 0;

    // The visible Submit button after the banner, plus the outermost wrapper that holds nothing else.
    function findSubmit(banner) {
        for (const el of document.body.querySelectorAll('*')) {
            if (!(banner.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) || banner.contains(el)) continue;
            if (label(el) !== 'Submit' || [...el.children].some((c) => label(c) === 'Submit')) continue;
            if (!el.getBoundingClientRect().height) continue;
            let button = el;
            while (!button.matches('button, input') && !isPainted(getComputedStyle(button)) &&
                   button.parentElement && label(button.parentElement) === 'Submit') button = button.parentElement;
            let wrapper = button;
            while (wrapper.parentElement && label(wrapper.parentElement) === 'Submit' &&
                   wrapper.parentElement.querySelectorAll(CONTROLS).length === wrapper.querySelectorAll(CONTROLS).length +
                       (wrapper.matches(CONTROLS) ? 1 : 0)) wrapper = wrapper.parentElement;
            return { button, wrapper };
        }
        return null;
    }

    // Bottom edge of the lowest visible thing (text, control, painted box) above the button.
    function contentBottom(button, wrapper) {
        const target = button.getBoundingClientRect();
        let bottom = -Infinity;
        for (const el of document.body.querySelectorAll('*')) {
            if (!(wrapper.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) || el.contains(wrapper)) continue;
            const r = el.getBoundingClientRect();
            // Compare vertical middles so a box we pulled too far still counts as "above".
            if (!r.width || !r.height || r.top + r.height / 2 >= target.top + target.height / 2 ||
                r.right <= target.left || r.left >= target.right) continue;
            const cs = getComputedStyle(el);
            if (cs.visibility === 'hidden') continue;
            const hasText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.nodeValue.trim());
            if (hasText || el.matches(CONTROLS) || isPainted(cs)) bottom = Math.max(bottom, r.bottom);
        }
        return bottom;
    }

    function restoreMargin() {
        if (!moved) return;
        if (moved.value) moved.el.style.setProperty('margin-top', moved.value, moved.priority);
        else moved.el.style.removeProperty('margin-top');
        moved = null;
    }

    // The page keeps spacing around the banner, so pull Submit up while the banner is hidden.
    function closeGap(banners) {
        restoreMargin();
        const banner = [...banners].pop();
        const found = banner && findSubmit(banner);
        if (!found) return;
        const { button, wrapper } = found;
        const bottom = contentBottom(button, wrapper);
        if (bottom === -Infinity || button.getBoundingClientRect().top - bottom <= GAP) return;
        moved = {
            el: wrapper,
            value: wrapper.style.getPropertyValue('margin-top'),
            priority: wrapper.style.getPropertyPriority('margin-top'),
        };
        let margin = parseFloat(getComputedStyle(wrapper).marginTop) || 0;
        // Repeated because collapsing margins can absorb part of the first correction.
        for (let i = 0; i < 3; i++) {
            const excess = button.getBoundingClientRect().top - bottom - GAP;
            if (Math.abs(excess) < 1) break;
            margin -= excess;
            wrapper.style.setProperty('margin-top', `${margin}px`, 'important');
        }
    }

    function update() {
        if (!document.body) return;
        const banners = findBanners();
        // Un-hide boxes that now show something else (e.g. answer feedback).
        document.querySelectorAll(`[${MARK}]`).forEach((el) => {
            if (!banners.has(el)) el.removeAttribute(MARK);
        });
        banners.forEach((el) => el.setAttribute(MARK, ''));
        closeGap(banners);
    }

    const style = document.createElement('style');
    style.textContent = `[${MARK}] { display: none !important; }`;
    (document.head || document.documentElement).appendChild(style);

    // MutationObserver callbacks run before the next paint, so the banner does not flash.
    const observer = new MutationObserver(refresh);
    function refresh() {
        update();
        observer.takeRecords(); // drop the records caused by our own style changes
    }
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
    for (const type of ['resize', 'load', 'transitionend', 'animationend']) window.addEventListener(type, refresh, true);
    refresh();
})();
